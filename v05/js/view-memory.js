(function workspace() {
  'use strict';
  const MH = window.MH, esc = MH.esc, api = MH.api;
  const endpoints = { vault: '/api/memory/vaults', facts: '/api/memory/facts', prompts: '/api/system-prompts' };
  const SECTION_ORDER = ['vault', 'facts', 'prompts'];
  const LAYER_ORDER = ['L0', 'L1', 'L2', 'L3'];
  const sections = {
    vault: { label: '知识库与双链', icon: 'library', desc: 'Obsidian 双向链接笔记与本地 Vault 目录' },
    facts: { label: '主动记忆', icon: 'sparkles', desc: 'TencentDB L0 → L3 跨智能体分层记忆与审核' },
    prompts: { label: '系统提示词', icon: 'file-text', desc: '基于本地 Markdown 档案的跨引擎注入配置' }
  };
  const scopes = {
    off: { label: '停用', short: '未启用', tone: 'muted', hint: '已保存但不注入任何对话' },
    global: { label: '全局', short: '全局', tone: 'ok', hint: '自动注入至全部已登记智能体' },
    engine: { label: '指定引擎', short: '指定引擎', tone: 'accent', hint: '仅在所选智能体对话中生效' },
    project: { label: '指定项目', short: '指定项目', tone: 'violet', hint: '仅在所选工作区项目中生效' }
  };
  const layers = {
    L0: { title: '原始对话证据', short: '对话来源', desc: '自动提炼所关联的原始跨引擎会话消息溯源，点击可直接跳回原对话上下文。' },
    L1: { title: '原子事实与习惯', short: '原子事实', desc: '从对话流中自动捕获的原子级偏好、项目约定与习惯，审核采用后同步演进至 L2 与 L3。' },
    L2: { title: '项目场景摘要', short: '项目场景', desc: '按工作区项目自动聚合的已生效事实摘要，切换至对应项目时自动召回。' },
    L3: { title: '全局用户画像', short: '用户画像', desc: '由已审核通过的全局 L1 事实自动沉淀而成的跨引擎长期用户画像。' }
  };
  const vaultModes = { local: '本机默认', mount: '外部挂载', import: '导入副本' };
  const ENGINE_LABELS = {
    claude: 'Claude', codex: 'Codex', pi: 'Pi', gemini: 'Gemini',
    grok: 'Grok', kimi: 'Kimi', kimi2: 'Kimi', opencode: 'OpenCode',
    qwen: 'Qwen', copilot: 'Copilot', cursor: 'Cursor', dsh: 'DeepSeek'
  };
  const drafts = new Map();
  let page;

  const ic = (name, cls = '') => (MH.icon ? MH.icon(name, cls) : '');
  const pendingCountOf = facts => (facts?.layers?.L1 || []).filter(r => r && r.pending).length;
  function syncPendingBadge(s) {
    if (!s?.facts) return;
    const count = pendingCountOf(s.facts);
    if (MH.model) MH.model.memoryPendingCount = count;
    if (typeof MH.emit === 'function') MH.emit('memory:pending', count);
  }
  const engineName = id => (MH.engineName ? MH.engineName(id) : '') || ENGINE_LABELS[id] || id;
  const engineTile = (id, size = 18) => (MH.tile ? MH.tile(id, size) : `<span class="mem-eng-fallback">${esc(String(id || '?').slice(0, 2).toUpperCase())}</span>`);
  const isReducedMotion = () => !!(MH.motion && MH.motion.reduced ? MH.motion.reduced() : false);
  const btn = (action, title, value = '', cls = '', iconName = '') =>
    `<button type="button" class="mem-button ${cls}" data-mem="${action}" data-value="${esc(value)}">${iconName ? ic(iconName, 'mem-btn-ic') : ''}<span>${esc(title)}</span></button>`;
  const options = (rows, value) => rows.map(([key, title]) => `<option value="${esc(key)}"${value === key ? ' selected' : ''}>${esc(title)}</option>`).join('');
  const noteUrl = (suffix, params) => endpoints.vault + suffix + '?' + new URLSearchParams(params);
  const draftKey = (s, name) => JSON.stringify([s.tab, s.tab === 'vault' ? s.vaultId : '', name]);
  const projectRows = () => (MH.model?.projects || []).filter(p => !p.archived && !p.trashedAt && !p.purgedAt).map(p => [p.id, p.label || p.path]);
  const projectPathRows = () => (MH.model?.projects || []).filter(p => !p.archived && !p.trashedAt && !p.purgedAt && p.path).map(p => [p.path, p.label ? `${p.label} (${p.path})` : p.path]);

  function emptyState(iconName, title, desc, ctaHtml = '') {
    return `<div class="mh-empty mem-empty-card"><div class="mh-empty-ic" aria-hidden="true">${ic(iconName)}</div><div class="mh-empty-title mem-empty-title">${esc(title)}</div>${desc ? `<p class="mh-empty-desc mem-empty-desc">${esc(desc)}</p>` : ''}${ctaHtml ? `<div class="mh-empty-actions mem-empty-cta">${ctaHtml}</div>` : ''}</div>`;
  }

  function estimateTokens(text) {
    const str = String(text || '').trim();
    if (!str) return 0;
    const cjk = (str.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    const rest = str.length - cjk;
    return Math.max(1, Math.round(cjk * 1.15 + rest / 3.8));
  }

  function docStatsText(content) {
    const str = String(content || '');
    const chars = str.length;
    const lines = str ? str.split(/\r?\n/).length : 0;
    const tokens = estimateTokens(str);
    return `${lines} 行 · ${chars} 字符 · ~${tokens} tokens`;
  }

  function formatTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return String(iso);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function splitScopePath(raw) {
    const text = String(raw || '').trim();
    if (!text) return { label: '全局', full: '全局范围', isGlobal: true };
    const clean = text.replace(/\\/g, '/').replace(/\/+$/, '');
    const parts = clean.split('/').filter(Boolean);
    return { label: parts.at(-1) || text, full: text, isGlobal: false };
  }

  function countTreeNotes(rows) {
    let total = 0;
    for (const row of rows || []) {
      if (row.type === 'folder') total += countTreeNotes(row.children);
      else total++;
    }
    return total;
  }

  function flattenTreePaths(rows, out = []) {
    for (const row of rows || []) {
      if (row.type === 'folder') flattenTreePaths(row.children, out);
      else if (row.path) out.push(row.path);
    }
    return out;
  }

  function resolveWikilink(rawTarget, currentPath, allPaths) {
    let target = String(rawTarget || '').trim().split('#')[0].trim();
    if (!target) return null;
    if (!/\.md$/i.test(target)) target += '.md';
    const lower = target.toLowerCase();
    const exact = allPaths.find(p => p.toLowerCase() === lower);
    if (exact) return exact;
    if (currentPath && currentPath.includes('/') && !target.includes('/')) {
      const dir = currentPath.slice(0, currentPath.lastIndexOf('/') + 1);
      const near = allPaths.find(p => p.toLowerCase() === (dir + target).toLowerCase());
      if (near) return near;
    }
    if (!target.includes('/')) {
      const matches = allPaths.filter(p => (p.split('/').pop() || '').toLowerCase() === lower);
      if (matches.length === 1) return matches[0];
    }
    return null;
  }

  function extractWikilinks(text, currentPath, allPaths) {
    const seen = new Set();
    const list = [];
    let fence = '';
    for (const line of String(text || '').split(/\r?\n/)) {
      const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (m) {
        if (!fence) fence = m[1];
        else if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = '';
        continue;
      }
      if (fence) continue;
      const stripped = line.replace(/`[^`]*`/g, '');
      for (const match of stripped.matchAll(/(?<!\\)\[\[([^\[\]\n|]+)(?:\|([^\[\]\n]*))?\]\]/g)) {
        const target = match[1].trim();
        const alias = (match[2] || '').trim();
        if (!target || seen.has(target.toLowerCase())) continue;
        seen.add(target.toLowerCase());
        list.push({ target, label: alias || target, resolved: resolveWikilink(target, currentPath, allPaths) });
      }
    }
    return list;
  }

  function renderInlineMarkdown(line, currentPath, allPaths) {
    let html = esc(line);
    html = html.replace(/`([^`]+)`/g, '<code class="mem-md-code">$1</code>');
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
    html = html.replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]*))?\]\]/g, (_, rawTarget, rawAlias) => {
      const target = rawTarget.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim();
      const label = (rawAlias || rawTarget).trim();
      const resolved = resolveWikilink(target, currentPath, allPaths);
      if (resolved) {
        return `<button type="button" class="mem-wikilink-chip is-inline" data-mem="open-wikilink" data-value="${esc(resolved)}" title="打开 ${esc(resolved)}">[[${label}]]</button>`;
      }
      return `<span class="mem-wikilink-chip is-inline is-missing" title="未在当前知识库找到对应笔记">[[${label}]]</span>`;
    });
    return html;
  }

  function renderMarkdownPreview(content, currentPath, allPaths) {
    const lines = String(content || '').split(/\r?\n/);
    const out = [];
    let inFence = false, fenceBuf = [], listBuf = [], listOrdered = false;
    const flushList = () => {
      if (!listBuf.length) return;
      const tag = listOrdered ? 'ol' : 'ul';
      out.push(`<${tag} class="mem-md-list">${listBuf.map(item => `<li>${renderInlineMarkdown(item, currentPath, allPaths)}</li>`).join('')}</${tag}>`);
      listBuf = [];
    };
    for (const line of lines) {
      if (/^ {0,3}(`{3,}|~{3,})/.test(line)) {
        flushList();
        if (!inFence) { inFence = true; fenceBuf = []; }
        else { out.push(`<pre class="mem-md-pre"><code>${esc(fenceBuf.join('\n'))}</code></pre>`); inFence = false; fenceBuf = []; }
        continue;
      }
      if (inFence) { fenceBuf.push(line); continue; }
      const h = /^(#{1,3})\s+(.+)$/.exec(line);
      if (h) {
        flushList();
        const lvl = h[1].length;
        out.push(`<div class="mem-md-h${lvl}">${renderInlineMarkdown(h[2], currentPath, allPaths)}</div>`);
        continue;
      }
      const bq = /^>\s?(.*)$/.exec(line);
      if (bq) {
        flushList();
        out.push(`<blockquote class="mem-md-quote">${renderInlineMarkdown(bq[1], currentPath, allPaths)}</blockquote>`);
        continue;
      }
      const ul = /^\s*[-*+]\s+(.+)$/.exec(line);
      if (ul) {
        if (listBuf.length && listOrdered) flushList();
        listOrdered = false; listBuf.push(ul[1]);
        continue;
      }
      const ol = /^\s*\d+\.\s+(.+)$/.exec(line);
      if (ol) {
        if (listBuf.length && !listOrdered) flushList();
        listOrdered = true; listBuf.push(ol[1]);
        continue;
      }
      flushList();
      if (!line.trim()) continue;
      out.push(`<p class="mem-md-p">${renderInlineMarkdown(line, currentPath, allPaths)}</p>`);
    }
    flushList();
    if (inFence && fenceBuf.length) out.push(`<pre class="mem-md-pre"><code>${esc(fenceBuf.join('\n'))}</code></pre>`);
    return out.length ? out.join('') : '<p class="mem-empty">文档正文为空，切换回「编辑」即可开始书写 Markdown。</p>';
  }

  function wikilinkBarHtml(content, currentPath, allPaths) {
    const links = extractWikilinks(content, currentPath, allPaths);
    if (!links.length) return '';
    return `<div class="mem-wikilink-bar" aria-label="文档内双向链接">` +
      `<span class="mem-wikilink-label">${ic('link', 'ic-xs')}<span>文内双链</span></span>` +
      `<div class="mem-wikilink-chips">${links.map(lk => lk.resolved
        ? `<button type="button" class="mem-wikilink-chip" data-mem="open-wikilink" data-value="${esc(lk.resolved)}" title="跳转至 ${esc(lk.resolved)}">[[${esc(lk.label)}]]</button>`
        : `<span class="mem-wikilink-chip is-missing" title="未找到对应笔记">[[${esc(lk.label)}]]</span>`).join('')}</div></div>`;
  }

  function scopeBadgeMeta(item) {
    const meta = scopes[item?.scope] || scopes.off;
    let label = meta.short;
    if (item?.scope === 'engine' && item.engine) label = engineName(item.engine);
    else if (item?.scope === 'project' && item.projectId) {
      const proj = projectRows().find(([id]) => id === item.projectId);
      label = proj ? proj[1] : '指定项目';
    }
    return { tone: meta.tone, label, hint: meta.hint };
  }

  function profileControls(s, doc) {
    const targets = doc.scope === 'project' ? projectRows() : s.mapping.map(m => [m.engine, engineName(m.engine)]);
    const key = doc.scope === 'project' ? 'projectId' : 'engine';
    const scopeMeta = scopes[doc.scope] || scopes.off;
    const scopeOptions = Object.entries(scopes).map(([k, v]) => [k, v.label]);
    return `<div class="mem-options mem-scope-bar" data-scope="${esc(doc.scope || 'off')}">` +
      `<div class="mem-scope-pills" role="group" aria-label="快速切换应用范围">` +
        Object.entries(scopes).map(([k, v]) =>
          `<button type="button" class="mem-scope-pill${doc.scope === k ? ' is-active' : ''}" data-tone="${v.tone}" data-mem="set-scope" data-value="${esc(k)}" aria-pressed="${doc.scope === k}">` +
          `<span class="mem-scope-dot" data-tone="${v.tone}" aria-hidden="true"></span><span>${esc(v.label)}</span></button>`
        ).join('') +
      `</div>` +
      `<div class="mem-scope-selects">` +
        `<label class="mem-select-chip"><span>应用范围</span><select data-field="scope">${options(scopeOptions, doc.scope)}</select></label>` +
        (['engine', 'project'].includes(doc.scope)
          ? `<label class="mem-select-chip"><span>${doc.scope === 'engine' ? '引擎' : '项目'}</span><select data-field="${key}">${options([['', '请选择'], ...targets], doc[key])}</select></label>`
          : '') +
      `</div>` +
      `<div class="mem-scope-hint"><span class="mem-scope-dot" data-tone="${scopeMeta.tone}" aria-hidden="true"></span><span>${esc(scopeMeta.hint)}</span></div>` +
    `</div>`;
  }

  function mappingMatrix(s) {
    const doc = s.doc;
    const rows = s.mapping || [];
    const activeCount = !doc || doc.scope === 'off' ? 0
      : doc.scope === 'engine' ? rows.filter(m => m.engine === doc.engine).length
      : rows.length;
    return `<details class="mem-map" open>` +
      `<summary class="mem-map-head">` +
        `<span class="mem-map-title">${ic('layers', 'ic-sm')}<span>跨引擎注入映射</span></span>` +
        `<span class="mem-map-meta tnum">${rows.length} 个引擎${doc && doc.scope !== 'off' ? ` · 当前档案覆盖 ${activeCount} 个` : ''}</span>` +
      `</summary>` +
      `<div class="mem-map-grid">` +
        (rows.length ? rows.map(m => {
          const isMatch = doc && (doc.scope === 'global' || doc.scope === 'project' || (doc.scope === 'engine' && doc.engine === m.engine));
          const isProjectOnly = doc && doc.scope === 'project';
          const statusLabel = !doc ? '就绪' : !isMatch ? '未注入' : isProjectOnly ? '按项目注入' : '已注入';
          const statusTone = !doc ? 'muted' : !isMatch ? 'muted' : isProjectOnly ? 'violet' : 'ok';
          const roleLabel = m.role === 'system' ? 'System' : m.role === 'user' ? 'User Context' : m.role;
          return `<div class="mem-map-card${isMatch ? ' is-active' : ''}" data-tone="${statusTone}">` +
            `<div class="mem-map-card-top">` +
              `<span class="mem-map-eng">${engineTile(m.engine, 20)}<strong>${esc(engineName(m.engine))}</strong></span>` +
              `<span class="mem-map-state" data-tone="${statusTone}"><span class="mem-scope-dot" data-tone="${statusTone}" aria-hidden="true"></span>${esc(statusLabel)}</span>` +
            `</div>` +
            `<div class="mem-map-card-foot">` +
              `<code title="${esc(m.field)}">${esc(m.field)}</code>` +
              `<small class="mem-role-pill" title="注入角色：${esc(m.role)}">${esc(roleLabel)}</small>` +
            `</div>` +
          `</div>`;
        }).join('') : `<p class="mem-empty">暂未检测到已登记的引擎映射</p>`) +
      `</div>` +
    `</details>`;
  }

  function filterTreeRows(rows, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return rows || [];
    const out = [];
    for (const row of rows || []) {
      const nameHit = String(row.name || '').toLowerCase().includes(q) || String(row.path || '').toLowerCase().includes(q);
      if (row.type === 'folder') {
        if (nameHit) out.push(row);
        else {
          const children = filterTreeRows(row.children || [], q);
          if (children.length) out.push({ ...row, children });
        }
      } else if (nameHit) {
        out.push(row);
      }
    }
    return out;
  }

  function treeRows(rows, s, parent = '', forceExpand = false) {
    const limit = forceExpand ? Math.max(200, s.treeLimits.get(parent) || 60) : (s.treeLimits.get(parent) || 60);
    const list = rows.slice(0, limit).map(row => {
      if (row.type !== 'folder') {
        const hasDraft = drafts.get(draftKey(s, row.path))?.dirty;
        const selected = s.name === row.path;
        return `<button type="button" class="mem-button mem-file${selected ? ' selected' : ''}" data-mem="open" data-value="${esc(row.path)}" title="${esc(row.path)}">` +
          `<span class="mem-file-ic" aria-hidden="true">${ic('file-text', 'ic-xs')}</span>` +
          `<span class="mem-file-name">${esc(row.name)}</span>` +
          (hasDraft ? `<span class="mem-dirty-dot" title="有未保存更改" aria-hidden="true"></span>` : '') +
        `</button>`;
      }
      const expanded = forceExpand || s.folders.has(row.path);
      const count = countTreeNotes(row.children || []);
      return `<div class="mem-folder${expanded ? ' is-open' : ''}" data-folder-path="${esc(row.path)}">` +
        `<button type="button" class="mem-button mem-file mem-folder-btn" data-mem="folder" data-value="${esc(row.path)}" aria-expanded="${expanded}">` +
          `<span class="mem-chev" aria-hidden="true">${ic('chevron-right', 'ic-xs')}</span>` +
          `<span class="mem-folder-ic" aria-hidden="true">${ic(expanded ? 'folder-open' : 'folder', 'ic-xs')}</span>` +
          `<span class="mem-file-name">${esc(row.name)}</span>` +
          `<span class="mem-file-count tnum">${count}</span>` +
        `</button>` +
        (expanded ? `<div class="mem-branch">${treeRows(row.children || [], s, row.path, forceExpand)}</div>` : '') +
      `</div>`;
    });
    if (rows.length > limit) list.push(btn('more-tree', `再显示 60 项（剩余 ${rows.length - limit}）`, parent, 'mem-more-btn'));
    return list.join('');
  }

  function renderSidebarFiles(s) {
    const vault = s.tab === 'vault';
    const q = String(s.treeFilter || '').trim().toLowerCase();
    if (vault) {
      const total = countTreeNotes(s.tree);
      const filteredTree = q ? filterTreeRows(s.tree, q) : s.tree;
      const shown = q ? countTreeNotes(filteredTree) : total;
      const html = treeRows(filteredTree, s, '', Boolean(q)) ||
        `<p class="mem-empty mem-tree-empty">${q ? '没有匹配的笔记标题' : '暂无文件，点击上方「新建」创建'}</p>`;
      return { html, countText: q ? `${shown}/${total}` : String(total) };
    }
    const total = s.items.length;
    const matched = q ? s.items.filter(item => String(item.name || '').toLowerCase().includes(q)) : s.items;
    const html = matched.map(item => {
      const badge = scopeBadgeMeta(item);
      const hasDraft = drafts.get(draftKey(s, item.name))?.dirty;
      const selected = item.name === s.name;
      return `<button type="button" class="mem-button mem-file mem-prompt-item${selected ? ' selected' : ''}" data-mem="open" data-value="${esc(item.name)}" title="${esc(item.name)} · ${esc(badge.hint)}">` +
        `<span class="mem-file-ic" aria-hidden="true">${ic('file-text', 'ic-xs')}</span>` +
        `<span class="mem-file-name">${esc(item.name)}</span>` +
        (hasDraft ? `<span class="mem-dirty-dot" title="有未保存更改" aria-hidden="true"></span>` : '') +
        `<span class="mem-scope-badge" data-tone="${badge.tone}"><span class="mem-scope-dot" data-tone="${badge.tone}" aria-hidden="true"></span><span>${esc(badge.label)}</span></span>` +
      `</button>`;
    }).join('') || `<p class="mem-empty mem-tree-empty">${q ? '没有匹配的提示词档案' : '暂无文件，点击上方「新建」创建'}</p>`;
    return { html, countText: q ? `${matched.length}/${total}` : String(total) };
  }

  function updateTreeList(s) {
    const treeEl = s.host.querySelector('.mem-tree');
    const countEl = s.host.querySelector('[data-mem-tree-count]');
    const clearBtn = s.host.querySelector('[data-mem="clear-tree-filter"]');
    const { html, countText } = renderSidebarFiles(s);
    if (treeEl) treeEl.innerHTML = html;
    if (countEl) countEl.textContent = countText;
    if (clearBtn) clearBtn.hidden = !String(s.treeFilter || '').trim();
  }

  function editView(s) {
    const d = s.doc, isPrompt = s.tab === 'prompts';
    if (!d) {
      return emptyState(
        isPrompt ? 'file-text' : 'library',
        isPrompt ? '选择或新建一份 Markdown 提示词档案' : '选择左侧笔记，或新建一份 Markdown 笔记',
        isPrompt
          ? '每份档案对应 ~/.mh-local-app/system-prompts/ 中的真实 Markdown 文件，可按全局、指定引擎或指定项目精准注入。'
          : '支持标准 Obsidian [[双向链接]] 语法、反向引用索引与本地交互式知识图谱。',
        `<button type="button" class="mem-button primary" data-mem="new-cta">${ic('plus', 'mem-btn-ic')}<span>${isPrompt ? '新建提示词档案' : '新建 Markdown 笔记'}</span></button>`
      );
    }
    const allPaths = isPrompt ? [] : flattenTreePaths(s.tree);
    const dirPart = !isPrompt && s.name.includes('/') ? s.name.slice(0, s.name.lastIndexOf('/') + 1) : '';
    const baseName = dirPart ? s.name.slice(dirPart.length) : s.name;
    const isPreview = !isPrompt && s.previewMode;
    const shortcut = MH.modKey ? `${MH.modKey} + S` : 'Ctrl + S';

    return `<div class="mem-editor-head">` +
        `<div class="mem-editor-title">` +
          `<span class="mem-editor-ic" aria-hidden="true">${ic('file-text', 'ic-sm')}</span>` +
          `<div class="mem-editor-crumb">` +
            (dirPart ? `<span class="mem-crumb-dir">${esc(dirPart)}</span>` : isPrompt ? `<span class="mem-crumb-dir">system-prompts /</span>` : '') +
            `<h3 title="${esc(s.name)}">${esc(baseName || s.name)}</h3>` +
          `</div>` +
        `</div>` +
        `<div class="mem-editor-status">` +
          `<span class="mem-dirty${d.dirty ? ' is-dirty' : d.revision ? ' is-synced' : ''}" aria-live="polite">` +
            (d.dirty ? '有未保存的更改' : d.revision ? '已同步磁盘' : '') +
          `</span>` +
          (!isPrompt ? `<div class="mem-submode" role="group" aria-label="编辑与预览切换" data-glide="pill" data-glide-key="mem-submode">` +
            `<button type="button" class="mem-submode-btn${!isPreview ? ' is-active' : ''}" data-mem="preview-off" aria-pressed="${!isPreview}">编辑</button>` +
            `<button type="button" class="mem-submode-btn${isPreview ? ' is-active' : ''}" data-mem="preview-on" aria-pressed="${isPreview}">预览</button>` +
          `</div>` : '') +
        `</div>` +
      `</div>` +
      (isPrompt ? profileControls(s, d) : '') +
      (isPreview
        ? `<div class="mem-preview-surface">${renderMarkdownPreview(d.content, s.name, allPaths)}</div>`
        : `<div class="mem-editor-surface">` +
            `<textarea data-field="content" class="mem-text" aria-label="Markdown 正文" spellcheck="false" placeholder="${isPrompt ? '输入 Markdown 系统提示词（支持角色设定、写作规范与输出约束）…' : '输入 Markdown 笔记，使用 [[笔记名]] 建立双向链接…'}">${esc(d.content)}</textarea>` +
            (!isPrompt ? `<div class="mem-wikilink-slot">${wikilinkBarHtml(d.content, s.name, allPaths)}</div>` : '') +
          `</div>`) +
      `<div class="mem-editor-foot">` +
        `<span class="mem-stat-meta tnum">${esc(docStatsText(d.content))}</span>` +
        `<div class="mem-editor-actions">` +
          (isPrompt && d.revision
            ? `<button type="button" class="mem-button danger mem-btn-sm mem-del-prompt-btn" data-mem="delete-prompt" data-value="${esc(s.name)}">${ic('trash', 'mem-btn-ic')}<span>删除档案</span></button>`
            : '') +
          `<span class="mem-kbd-hint" aria-hidden="true">${esc(shortcut)} 保存</span>` +
          `<button type="button" class="mem-button primary mem-save-btn${d.dirty ? ' is-dirty' : ''}" data-mem="save" data-value="">${ic('check', 'mem-btn-ic')}<span>保存</span></button>` +
        `</div>` +
      `</div>` +
      (d.conflict
        ? `<section class="mem-conflict" role="alert">` +
            `<div class="mem-conflict-head">${ic('alert-triangle', 'ic-sm')}<div><strong>磁盘版本已更新</strong><p>文件在外部发生变更，你的当前草稿已安全保留，请核对后选择处理方式。</p></div></div>` +
            `<details class="mem-conflict-diff"><summary>查看当前磁盘版本</summary><pre>${esc(d.conflict.content)}</pre></details>` +
            `<div class="mem-conflict-actions">` +
              btn('rebase', '已比较，继续编辑我的草稿', '', 'primary') +
              btn('disk', '采用磁盘版本', '', 'subtle') +
            `</div>` +
          `</section>`
        : '') +
      (!isPrompt && d.revision
        ? `<section class="mem-links">` +
            `<div class="mem-links-head">` +
              `<div class="mem-links-title">${ic('link', 'ic-sm')}<h4>双向链接</h4>` +
                (s.links ? `<span class="mem-links-count tnum">${s.links.links.length} 出链 · ${s.links.backlinks.length} 反链</span>` : '') +
              `</div>` +
              btn('links', s.links ? '刷新引用' : '读取引用', '', 'subtle mem-btn-sm', 'refresh') +
            `</div>` +
            (s.links
              ? `<div class="mem-links-grid">` +
                  ['links', 'backlinks'].map(k => {
                    const list = s.links[k] || [];
                    const title = k === 'links' ? '此页引用' : '反向引用';
                    return `<div class="mem-links-col">` +
                      `<div class="mem-links-col-head"><small>${title}</small><span class="mem-pill-count tnum">${list.length}</span></div>` +
                      `<div class="mem-links-pills">` +
                        (list.length
                          ? list.map(id => `<button type="button" class="mem-button mem-link-pill" data-mem="open" data-value="${esc(id)}" title="打开 ${esc(id)}">${ic('file-text', 'ic-xs')}<span>${esc(id)}</span></button>`).join('')
                          : `<span class="mem-links-none">无</span>`) +
                      `</div>` +
                    `</div>`;
                  }).join('') +
                `</div>`
              : `<p class="mem-links-hint">点击右侧「读取引用」按需扫描当前知识库的出链与反向引用关系。</p>`) +
          `</section>`
        : '');
  }

  function graphView(s) {
    const g = s.graph;
    if (!g?.nodes.length) {
      return emptyState('layers', '此知识库尚无可绘制的笔记', '新建至少一篇 Markdown 笔记并使用 [[笔记名]] 建立链接，即可生成交互式知识图谱。',
        `<button type="button" class="mem-button primary" data-mem="new-cta">${ic('plus', 'mem-btn-ic')}<span>新建笔记</span></button>`);
    }
    const focus = g.nodes.find(n => n.id === s.focus) || g.nodes[0];
    const neighbors = new Set();
    for (const edge of g.edges) {
      if (edge.source === focus.id) neighbors.add(edge.target);
      if (edge.target === focus.id) neighbors.add(edge.source);
    }
    neighbors.delete(focus.id);
    const adjacent = g.nodes.filter(n => neighbors.has(n.id)).slice(0, 16);
    const nodes = [focus, ...adjacent];
    const W = 680, H = 400;
    const cx = W / 2, cy = H / 2;
    const posMap = new Map();
    const points = nodes.map((n, i) => {
      if (!i) { posMap.set(n.id, [cx, cy]); return [cx, cy]; }
      const angle = (2 * Math.PI * (i - 1)) / adjacent.length - Math.PI / 2;
      const stagger = adjacent.length > 8 && i % 2 === 0 ? 1.09 : 0.96;
      const rx = 228 * stagger, ry = 144 * stagger;
      const pt = [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
      posMap.set(n.id, pt);
      return pt;
    });

    const displayedIds = new Set(nodes.map(n => n.id));
    const edgePairMap = new Map();
    for (const e of g.edges) {
      if (!displayedIds.has(e.source) || !displayedIds.has(e.target) || e.source === e.target) continue;
      const key = [e.source, e.target].sort().join('\0');
      if (!edgePairMap.has(key)) edgePairMap.set(key, { source: e.source, target: e.target, bi: false });
      else edgePairMap.get(key).bi = true;
    }
    const edges = [...edgePairMap.values()];

    const edgePaths = edges.map((e, idx) => {
      const [x1, y1] = posMap.get(e.source);
      const [x2, y2] = posMap.get(e.target);
      const isHub = e.source === focus.id || e.target === focus.id;
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      const dx = x2 - x1, dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const bend = isHub ? 10 : 14;
      const nx = -dy / len, ny = dx / len;
      const qx = mx + nx * bend, qy = my + ny * bend;
      return `<path class="mem-graph-edge${isHub ? ' is-hub' : ' is-chord'}" data-source="${esc(e.source)}" data-target="${esc(e.target)}" style="--ei:${idx}" d="M${x1.toFixed(1)},${y1.toFixed(1)} Q${qx.toFixed(1)},${qy.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}"/>`;
    }).join('');

    const nodeGroups = nodes.map((n, i) => {
      const [x, y] = points[i];
      const isFocus = i === 0;
      const isCurrentDoc = s.name === n.id;
      const label = n.label.length > 15 ? n.label.slice(0, 14) + '…' : n.label;
      return `<g class="mem-graph-node${isFocus ? ' is-focus' : ''}${isCurrentDoc ? ' is-current' : ''}" role="button" tabindex="0" aria-label="打开 ${esc(n.id)}" data-mem="open" data-value="${esc(n.id)}" data-node-id="${esc(n.id)}" transform="translate(${x.toFixed(1)},${y.toFixed(1)})">` +
        `<title>${esc(n.id)}</title>` +
        `<g class="mem-node-inner" style="--ni:${i}">` +
          (isFocus ? `<circle class="mem-node-halo" r="22"/>` : `<circle class="mem-node-halo is-sub" r="15"/>`) +
          `<circle class="mem-node-ring" r="${isFocus ? 12.5 : 8.5}"/>` +
          `<circle class="mem-node-core" r="${isFocus ? 5 : 3.5}"/>` +
          `<text class="mem-node-label" y="${isFocus ? 28 : 22}" text-anchor="middle">${esc(label)}</text>` +
        `</g>` +
      `</g>`;
    }).join('');

    return `<div class="mem-graph-toolbar">` +
        `<label class="mem-select-chip"><span>中心笔记</span><select data-field="focus">${options(g.nodes.map(n => [n.id, n.id]), focus.id)}</select></label>` +
        `<div class="mem-graph-stats tnum">` +
          `<span class="mem-stat-pill">${g.nodes.length} 篇笔记</span>` +
          `<span class="mem-stat-pill">${g.edges.length} 条链接</span>` +
          `<span class="mem-stat-pill is-accent">当前显示 ${adjacent.length} / ${neighbors.size} 关联</span>` +
        `</div>` +
      `</div>` +
      `<div class="mem-graph-canvas">` +
        `<div class="mem-graph-legend">` +
          `<span>悬停或聚焦节点高亮关联链路，点击或按回车打开对应笔记</span>` +
          `<span class="mem-graph-keys"><i class="mem-key-dot is-focus"></i>中心节点 <i class="mem-key-dot is-neighbor"></i>关联笔记</span>` +
        `</div>` +
        `<svg class="mem-graph" viewBox="0 0 ${W} ${H}" aria-label="当前笔记的一跳关联图">` +
          `<g class="mem-graph-edges">${edgePaths}</g>` +
          `<g class="mem-graph-nodes">${nodeGroups}</g>` +
        `</svg>` +
      `</div>` +
      (g.unresolved.length
        ? `<details class="mem-unresolved"><summary>${ic('alert-circle', 'ic-xs')}<span>${g.unresolved.length} 条未解析引用</span></summary>` +
            `<div class="mem-unresolved-list">${g.unresolved.slice(0, 40).map(e =>
              `<div class="mem-unresolved-row">${btn('open', e.source, e.source, 'mem-link-pill')}<span class="mem-unresolved-arrow" aria-hidden="true">→</span><code class="mem-unresolved-target">[[${esc(e.target)}]]</code></div>`
            ).join('')}</div></details>`
        : '');
  }

  function documents(s, stageCls) {
    const vault = s.tab === 'vault';
    const currentVault = vault ? s.vaults.find(v => v.id === s.vaultId) : null;
    const totalCount = vault ? countTreeNotes(s.tree) : s.items.length;

    const vaultOptions = s.vaults.length
      ? options(s.vaults.map(v => [v.id, v.name]), s.vaultId)
      : '<option value="" disabled selected>暂无已挂载知识库</option>';
    const sidebarHead = vault
      ? `<div class="mem-vault-box">` +
          `<div class="mem-vault-head">` +
            `<label class="mem-vault-label"><span>知识库</span><select data-field="vaultId"${s.vaults.length ? '' : ' disabled'}>${vaultOptions}</select></label>` +
            (currentVault ? `<span class="mem-vault-mode">${esc(vaultModes[currentVault.mode] || currentVault.mode)}</span>` : '') +
          `</div>` +
          `<div class="mem-vault-actions">` +
            `<button type="button" class="mem-button subtle mem-mount-btn" data-mem="register" data-value="">${ic('folder-plus', 'mem-btn-ic')}<span>挂载 / 导入…</span></button>` +
            (s.vaultId !== 'local'
              ? `<button type="button" class="mem-button danger mem-btn-sm mem-remove-vault-btn" data-mem="remove-vault" data-value="${esc(s.vaultId)}" title="从知识库列表移除当前 Vault">${ic('trash', 'mem-btn-ic')}<span>移除此库</span></button>`
              : '') +
          `</div>` +
        `</div>`
      : `<div class="mem-prompts-head">` +
          `<div class="mem-prompts-head-row"><h3>风格档案</h3><span class="mem-pill-count tnum">${s.items.length}</span></div>` +
          `<small class="mem-path-chip mono">~/.mh-local-app/system-prompts/</small>` +
        `</div>`;

    const sidebarFiles = renderSidebarFiles(s);

    const unsaved = [];
    for (const [key, doc] of drafts) {
      const [tab, id, name] = JSON.parse(key);
      if (doc.dirty && tab === s.tab && id === (vault ? s.vaultId : '')) {
        unsaved.push(
          `<button type="button" class="mem-button mem-file mem-draft-item${s.name === name ? ' selected' : ''}" data-mem="open-draft" data-value="${esc(name)}" title="${esc(name)}">` +
            `<span class="mem-dirty-dot" aria-hidden="true"></span>` +
            `<span class="mem-file-name">${esc(name)}</span>` +
          `</button>`
        );
      }
    }

    return `<div class="mem-grid${stageCls}">` +
      `<aside class="mem-sidebar">` +
        sidebarHead +
        `<div class="mem-tree-head">` +
          `<div class="mem-tree-title"><h4>${vault ? 'Markdown 文件' : 'Markdown 档案'}</h4><span class="mem-pill-count tnum" data-mem-tree-count>${esc(sidebarFiles.countText)}</span></div>` +
          `<button type="button" class="mem-button subtle mem-btn-sm" data-mem="new" data-value="">${ic('plus', 'mem-btn-ic')}<span>新建</span></button>` +
        `</div>` +
        `<div class="mem-tree-search">` +
          `<span class="mem-tree-search-ic" aria-hidden="true">${ic('search', 'ic-xs')}</span>` +
          `<input type="search" class="mem-tree-filter" data-field="treeFilter" value="${esc(s.treeFilter || '')}" placeholder="${vault ? '快速筛选笔记标题…' : '筛选提示词档案…'}" aria-label="${vault ? '快速筛选笔记标题' : '筛选提示词档案'}" autocomplete="off" spellcheck="false">` +
          `<button type="button" class="mem-tree-search-clear" data-mem="clear-tree-filter" aria-label="清除筛选"${String(s.treeFilter || '').trim() ? '' : ' hidden'}>${ic('x', 'ic-xs')}</button>` +
        `</div>` +
        `<div class="mem-tree">${sidebarFiles.html}</div>` +
        (unsaved.length
          ? `<div class="mem-drafts-sec"><div class="mem-tree-title"><h4>未保存草稿</h4><span class="mem-pill-count is-warn tnum">${unsaved.length}</span></div><div class="mem-drafts-list">${unsaved.join('')}</div></div>`
          : '') +
      `</aside>` +
      `<article class="mem-stage">` +
        (vault
          ? `<div class="mem-line mem-mode" role="tablist" aria-label="知识库视图模式" data-glide="pill" data-glide-key="mem-mode">` +
              `<button type="button" class="mem-button mem-mode-btn${!s.graphMode ? ' selected' : ''}" data-mem="editor" data-value="" aria-selected="${!s.graphMode}">${ic('file-text', 'ic-xs')}<span>笔记</span></button>` +
              `<button type="button" class="mem-button mem-mode-btn${s.graphMode ? ' selected' : ''}" data-mem="graph" data-value="" aria-selected="${s.graphMode}">${ic('layers', 'ic-xs')}<span>知识图谱</span></button>` +
            `</div>`
          : '') +
        `<div class="mem-stage-body" data-mem-stage-body>` +
          (vault && s.graphMode ? graphView(s) : editView(s)) +
          (!vault ? mappingMatrix(s) : '') +
        `</div>` +
      `</article>` +
    `</div>`;
  }

  function factsView(s, stageCls) {
    if (!s.facts) {
      return `<div class="mem-facts-wrap${stageCls}">${emptyState('sparkles', '正在读取分层记忆…', '正在加载 L0 对话来源、L1 原子事实、L2 项目摘要与 L3 用户画像。')}</div>`;
    }
    const counts = {
      L0: s.facts.layers.L0.length,
      L1: s.facts.layers.L1.length,
      L2: s.facts.layers.L2.length,
      L3: s.facts.layers.L3.length
    };
    const pendingCount = s.facts.layers.L1.filter(r => r.pending).length;
    const approvedCount = counts.L1 - pendingCount;
    const rows = s.layer === 'L1'
      ? [...(s.facts.layers.L1 || []).filter(r => r.pending), ...(s.facts.layers.L1 || []).filter(r => !r.pending)]
      : (s.facts.layers[s.layer] || []);
    const layerInfo = layers[s.layer] || layers.L1;

    const pipeline = Object.entries(layers).map(([id, meta], idx) => {
      const selected = id === s.layer;
      return (idx > 0 ? `<span class="mem-layer-arrow" aria-hidden="true">${ic('arrow-right', 'ic-xs')}</span>` : '') +
        `<button type="button" class="mem-button mem-layer-pill${selected ? ' selected' : ''}" data-mem="layer" data-value="${id}" aria-pressed="${selected}">` +
          `<div class="mem-layer-pill-top">` +
            `<span class="mem-layer-code">${id}</span>` +
            `<span class="mem-layer-count tnum">${counts[id]}</span>` +
          `</div>` +
          `<div class="mem-layer-name">${esc(meta.title)}</div>` +
          (id === 'L1' && pendingCount
            ? `<span class="mem-layer-pending tnum">${pendingCount} 条待审核</span>`
            : `<span class="mem-layer-sub">${esc(meta.short)}</span>`) +
        `</button>`;
    }).join('');

    let content = '';
    if (s.layer === 'L0') {
      content = rows.slice(0, s.factLimit).map(r => {
        const proj = splitScopePath(r.project);
        return `<section class="mem-l0-card">` +
          `<div class="mem-l0-main">` +
            `<span class="mem-source-chip">${engineTile(r.engine, 18)}<strong>${esc(engineName(r.engine))}</strong></span>` +
            `<span class="mem-scope-pill-tag" title="${esc(proj.full)}">${ic(proj.isGlobal ? 'globe' : 'folder', 'ic-xs')}<span>${esc(proj.label)}</span></span>` +
            `<small class="mem-time tnum">${esc(formatTime(r.createdAt))}</small>` +
          `</div>` +
          `<a class="mem-l0-link" href="#/task/${encodeURIComponent(r.sessionId)}"><span>查看来源对话</span>${ic('arrow-up-right', 'ic-xs')}</a>` +
        `</section>`;
      }).join('');
    } else if (s.layer === 'L2') {
      content = `<div class="mem-l2-grid">` + rows.slice(0, s.factLimit).map(r => {
        const proj = splitScopePath(r.project);
        return `<section class="mem-l2-card">` +
          `<div class="mem-l2-head">` +
            `<div class="mem-l2-title">${ic('folder', 'ic-sm')}<div class="mem-l2-names"><h4 title="${esc(r.project)}">${esc(proj.label)}</h4><small class="mono">${esc(r.project)}</small></div></div>` +
            `<span class="mem-pill-count tnum">${r.items.length} 条</span>` +
          `</div>` +
          `<div class="mem-kv-list">${r.items.map(i => `<div class="mem-kv-row"><span class="mem-kv-k">${esc(i.key)}</span><span class="mem-kv-v">${esc(i.value)}</span></div>`).join('')}</div>` +
        `</section>`;
      }).join('') + `</div>`;
    } else if (s.layer === 'L3') {
      content = `<div class="mem-l3-grid">` + rows.slice(0, s.factLimit).map(r =>
        `<section class="mem-l3-card"><span class="mem-l3-k">${esc(r.key)}</span><p class="mem-l3-v">${esc(r.value)}</p></section>`
      ).join('') + `</div>`;
    } else {
      content = `<div class="mem-fact-list">` + rows.slice(0, s.factLimit).map(r => {
        const scopeInfo = splitScopePath(r.scope);
        const src = (r.pending || r.approved)?.source;
        const srcTime = src?.createdAt ? formatTime(src.createdAt) : '';
        const sourceBadge = src?.kind === 'manual'
          ? `<span class="mem-meta-pill">${ic('pencil', 'ic-xs')}<span>手动录入</span>${srcTime ? `<span class="tnum">${esc(srcTime)}</span>` : ''}</span>`
          : src?.kind === 'agent'
            ? `<span class="mem-meta-pill">${src.engine ? engineTile(src.engine, 16) : ic('sparkles', 'ic-xs')}<span>${src.engine ? esc(engineName(src.engine)) + ' · huixin_memory' : 'AI 提炼'}</span>${srcTime ? `<span class="mem-meta-sep">·</span><span class="tnum">${esc(srcTime)}</span>` : ''}</span>`
            : src?.engine
              ? `<span class="mem-meta-pill">${engineTile(src.engine, 16)}<span>${esc(engineName(src.engine))}</span>${srcTime ? `<span class="mem-meta-sep">·</span><span class="tnum">${esc(srcTime)}</span>` : ''}</span>`
              : '';
        const sessionLink = src?.sessionId
          ? `<a class="mem-fact-trace" href="#/task/${encodeURIComponent(src.sessionId)}" title="查看提炼来源对话">${ic('arrow-up-right', 'ic-xs')}<span>来源对话</span></a>`
          : '';
        const compareBody = r.pending && r.approved
          ? `<div class="mem-diff-compare">` +
              `<div class="mem-diff-box is-old"><span class="mem-diff-tag">当前生效</span><p>${esc(r.approved.value)}</p></div>` +
              `<span class="mem-diff-arrow" aria-hidden="true">${ic('arrow-right', 'ic-xs')}</span>` +
              `<div class="mem-diff-box is-new"><span class="mem-diff-tag">待审核新值</span><p>${esc(r.value)}</p></div>` +
            `</div>`
          : `<p class="mem-fact-val">${esc(r.value)}</p>`;

        return `<section class="mem-fact${r.pending ? ' is-pending' : ' is-approved'}" data-fact-id="${esc(r.id)}">` +
          `<div class="mem-fact-head">` +
            `<div class="mem-fact-ident">` +
              `<strong>${esc(r.key)}</strong>` +
              `<span class="mem-status-badge ${r.pending ? 'is-pending' : 'is-approved'}">` +
                `<span class="mem-scope-dot" data-tone="${r.pending ? 'warn' : 'ok'}" aria-hidden="true"></span>` +
                `<span>${r.pending ? '待审核' : '已生效'}</span>` +
              `</span>` +
              `<span class="mem-scope-pill-tag" title="${esc(scopeInfo.full)}">${ic(scopeInfo.isGlobal ? 'globe' : 'folder', 'ic-xs')}<span>${esc(scopeInfo.label)}</span></span>` +
            `</div>` +
            `<div class="mem-fact-meta">${sourceBadge}${sessionLink}</div>` +
          `</div>` +
          compareBody +
          `<div class="mem-fact-actions">` +
            (r.pending
              ? btn('approve', '采用', r.id, 'primary mem-btn-sm', 'check') + btn('reject', '忽略', r.id, 'subtle mem-btn-sm', 'x')
              : '') +
            btn('edit', '编辑', r.id, 'subtle mem-btn-sm', 'pencil') +
            btn('delete', '删除', r.id, 'danger mem-btn-sm', 'trash') +
          `</div>` +
        `</section>`;
      }).join('') + `</div>`;
    }

    const emptyCopy = {
      L0: ['暂无原始对话溯源', '当 Agent 在已完成对话中自动捕获到用户偏好或项目事实时，来源会话将记录于此。'],
      L1: ['此层暂无原子记忆', '在任意智能体对话中表达你的习惯、偏好或「记住：…」项目约定，系统将自动提炼并呈现在此审核。'],
      L2: ['暂无项目场景摘要', '采用带有项目范围的 L1 原子记忆后，对应工作区的项目摘要将自动聚合于此。'],
      L3: ['暂无全局用户画像', '审核采用全局 L1 事实后，你的长期偏好与工作习惯将自动沉淀为跨引擎 L3 用户画像。']
    }[s.layer];

    const emptyCta = (s.layer === 'L0' || s.layer === 'L1')
      ? `<button type="button" class="mem-button primary" data-mem="scan-history" data-value="">${ic('history', 'mem-btn-ic')}<span>扫描历史对话</span></button>` +
        `<button type="button" class="mem-button subtle" data-mem="create-fact" data-value="">${ic('plus', 'mem-btn-ic')}<span>新增记忆</span></button>`
      : '';

    const recallStatusHtml = approvedCount > 0
      ? `<div class="mem-recall-status is-active"><span class="mem-scope-dot" data-tone="ok" aria-hidden="true"></span><span>已生效 ${approvedCount} 条 · 自动注入全智能体</span></div>`
      : `<div class="mem-recall-status is-idle"><span class="mem-scope-dot" data-tone="muted" aria-hidden="true"></span><span>支持单聊与群聊自动提炼，也可点击「扫描历史对话」或在对话中让 AI 调用 huixin_memory 记住约定</span></div>`;

    return `<div class="mem-facts-wrap${stageCls}">` +
      `<div class="mem-line mem-layers" role="tablist" aria-label="分层记忆架构 L0 到 L3" data-glide="off">${pipeline}</div>` +
      `<article class="mem-facts">` +
        `<div class="mem-layer-banner">` +
          `<div class="mem-layer-banner-main"><h3>${esc(s.layer)} · ${esc(layerInfo.title)}</h3><p>${esc(layerInfo.desc)}</p>${recallStatusHtml}</div>` +
          `<div class="mem-layer-banner-right mem-layer-actions">` +
            (s.layer === 'L1'
              ? `<div class="mem-layer-kpis tnum"><span class="mem-kpi is-warn"><strong>${pendingCount}</strong> 待审核</span><span class="mem-kpi is-ok"><strong>${approvedCount}</strong> 已生效</span></div>` +
                `<button type="button" class="mem-button subtle mem-btn-sm" data-mem="scan-history" data-value="">${ic('history', 'mem-btn-ic')}<span>扫描历史对话</span></button>` +
                (pendingCount > 0
                  ? `<button type="button" class="mem-button subtle mem-btn-sm is-approve-all" data-mem="approve-all" data-value="">${ic('check', 'mem-btn-ic')}<span>全部通过</span></button>`
                  : '')
              : `<span class="mem-pill-count tnum">共 ${rows.length} 项</span>`) +
            `<button type="button" class="mem-button primary mem-btn-sm" data-mem="create-fact" data-value=""><span>+ 新增记忆</span></button>` +
          `</div>` +
        `</div>` +
        (s.facts.error ? `<div class="mem-error is-inline" role="alert">${ic('alert-circle', 'ic-sm')}<span>${esc(s.facts.error)}</span></div>` : '') +
        (rows.length ? content : emptyState('sparkles', emptyCopy[0], emptyCopy[1], emptyCta)) +
        (rows.length > s.factLimit ? `<div class="mem-more-wrap">${btn('more-facts', `显示更多（剩余 ${rows.length - s.factLimit} 条）`, '', 'subtle')}</div>` : '') +
      `</article>` +
    `</div>`;
  }

  function mountShell(s) {
    const navItems = Object.entries(sections).map(([id, meta]) =>
      `<button type="button" class="mem-button mem-nav-btn${s.tab === id ? ' active' : ''}" data-mem="section" data-value="${id}" aria-pressed="${s.tab === id}">` +
        `${ic(meta.icon, 'ic-xs')}<span>${esc(meta.label)}</span>` +
        (id === 'facts' ? `<span class="mem-nav-badge tnum" hidden></span>` : '') +
      `</button>`
    ).join('');

    s.host.innerHTML = `<section class="mem-page">` +
      `<header class="mem-header">` +
        `<div class="mem-header-main">` +
          `<div class="mem-header-title">` +
            `<span class="mem-header-badge" aria-hidden="true">${ic('library', 'ic-sm')}</span>` +
            `<div><h1>记忆与知识库</h1><p class="mem-subtitle">${esc(sections[s.tab]?.desc || '')}</p></div>` +
          `</div>` +
        `</div>` +
        `<div class="mem-header-actions">` +
          `<div class="mem-load" role="status" aria-live="polite"></div>` +
          `<button type="button" class="mem-button subtle mem-refresh-btn" data-mem="refresh" data-value="">${ic('refresh', 'mem-btn-ic')}<span>刷新</span></button>` +
        `</div>` +
      `</header>` +
      `<fieldset>` +
        `<nav class="mem-nav" aria-label="记忆工作区" data-glide="pill" data-glide-key="mem-nav">${navItems}</nav>` +
        `<div class="mem-error-slot"></div>` +
        `<div class="mem-body"></div>` +
      `</fieldset>` +
    `</section>`;

    s.els = {
      page: s.host.querySelector('.mem-page'),
      subtitle: s.host.querySelector('.mem-subtitle'),
      load: s.host.querySelector('.mem-load'),
      refreshBtn: s.host.querySelector('.mem-refresh-btn'),
      fieldset: s.host.querySelector('fieldset'),
      nav: s.host.querySelector('.mem-nav'),
      errorSlot: s.host.querySelector('.mem-error-slot'),
      body: s.host.querySelector('.mem-body')
    };
  }

  function paint(s) {
    if (s !== page) return;
    if (!s.els || !s.els.page?.isConnected) mountShell(s);
    const { subtitle, load, refreshBtn, fieldset, nav, errorSlot, body } = s.els;

    subtitle.textContent = sections[s.tab]?.desc || '';
    fieldset.disabled = !!s.busy;
    refreshBtn.classList.toggle('is-spinning', !!s.busy);
    load.classList.toggle('is-busy', !!s.busy);
    const loadHtml = s.busy ? '<span class="spinner spinner-sm" aria-hidden="true"></span><span>处理中…</span>' : '';
    if (s.lastLoadHtml !== loadHtml) {
      load.innerHTML = loadHtml;
      s.lastLoadHtml = loadHtml;
    }

    const pendingFacts = s.facts?.layers?.L1?.filter(f => f.pending).length || 0;
    for (const navBtn of nav.querySelectorAll('.mem-nav-btn')) {
      const active = navBtn.dataset.value === s.tab;
      navBtn.classList.toggle('active', active);
      navBtn.setAttribute('aria-pressed', String(active));
      if (navBtn.dataset.value === 'facts') {
        const badge = navBtn.querySelector('.mem-nav-badge');
        if (badge) {
          badge.hidden = !pendingFacts;
          badge.textContent = pendingFacts ? String(pendingFacts) : '';
        }
      }
    }

    if (MH.motion && typeof MH.motion.syncGliders === 'function') {
      MH.motion.syncGliders(nav, !s.navGlided ? { instant: true } : undefined);
      s.navGlided = true;
    }

    const errorHtml = s.error
      ? `<div class="mem-error" role="alert">` +
          `<div class="mem-error-main">${ic('alert-circle', 'ic-sm')}<span>${esc(s.error)}</span></div>` +
          `<div class="mem-error-actions">` +
            `<button type="button" class="mem-button subtle mem-btn-xs" data-mem="refresh-retry">重试</button>` +
            `<button type="button" class="mem-button mem-btn-icon" data-mem="dismiss-error" aria-label="关闭错误提示">${ic('x', 'ic-xs')}</button>` +
          `</div>` +
        `</div>`
      : '';
    if (s.lastErrorHtml !== errorHtml) {
      errorSlot.innerHTML = errorHtml;
      s.lastErrorHtml = errorHtml;
    }

    if (s.busy && s.mountedBody) return;

    const prevTree = body.querySelector('.mem-tree');
    const treeTop = prevTree ? prevTree.scrollTop : 0;
    const tabChanged = s.lastTab && s.lastTab !== s.tab;
    s.lastTab = s.tab;
    const animKey = `${s.tab}:${s.tab === 'vault' ? (s.graphMode ? 'graph' : 'edit') : s.tab === 'facts' ? s.layer : 'prompts'}`;
    const shouldEnter = s.mountedBody && s.lastAnimKey && s.lastAnimKey !== animKey;
    s.lastAnimKey = animKey;
    const hasSwapPane = Boolean(MH.motion && typeof MH.motion.swapPane === 'function');
    const stageCls = shouldEnter && !(hasSwapPane && s.swapReq) ? ' mem-stage-enter' : '';

    body.innerHTML = s.tab === 'facts' ? factsView(s, stageCls) : documents(s, stageCls);
    s.mountedBody = true;

    if (MH.motion && typeof MH.motion.syncGliders === 'function') {
      MH.motion.syncGliders(body, !s.bodyGlided ? { instant: true } : undefined);
      s.bodyGlided = true;
    }
    if (s.swapReq && hasSwapPane) {
      const { target, dir } = s.swapReq;
      s.swapReq = null;
      const el = target === 'facts' ? body.querySelector('.mem-facts')
        : target === 'stage' ? body.querySelector('[data-mem-stage-body]')
        : target === 'editor' ? body.querySelector('.mem-preview-surface, .mem-editor-surface')
        : body;
      if (el) MH.motion.swapPane(el, dir || 0);
    } else if (!s.busy) {
      s.swapReq = null;
    }

    if (tabChanged && s.els.page) s.els.page.scrollTop = 0;
    const nextTree = body.querySelector('.mem-tree');
    if (nextTree && !shouldEnter && treeTop) nextTree.scrollTop = treeTop;
  }

  async function run(s, fn) {
    if (page !== s || s.busy) return;
    s.busy = true; s.error = ''; paint(s);
    try { await fn(); }
    catch (error) { s.error = error.message || '操作失败'; }
    finally {
      s.busy = false;
      paint(s);
      if (page === s && s.pendingMemoryReload) {
        s.pendingMemoryReload = false;
        void reloadFactsQuietly(s);
      }
    }
  }

  async function reloadFactsQuietly(s) {
    if (page !== s) return;
    if (s.busy) { s.pendingMemoryReload = true; return; }
    try {
      const data = await api.get(endpoints.facts);
      if (page !== s || !data?.layers) return;
      s.facts = data;
      syncPendingBadge(s);
      if (s.tab === 'facts') {
        paint(s);
      } else if (s.els?.nav) {
        const pendingFacts = pendingCountOf(s.facts);
        const badge = s.els.nav.querySelector('.mem-nav-btn[data-value="facts"] .mem-nav-badge');
        if (badge) {
          badge.hidden = !pendingFacts;
          badge.textContent = pendingFacts ? String(pendingFacts) : '';
        }
      }
    } catch (_) {}
  }

  function openDoc(s, name, doc) {
    s.name = name; s.doc = doc; s.links = null; s.graphMode = false; s.previewMode = false;
    if (s.tab === 'vault') {
      const parts = name.split('/');
      for (let i = 1; i < parts.length; i++) s.folders.add(parts.slice(0, i).join('/'));
    }
  }

  const readDoc = async (s, name) => s.tab === 'prompts'
    ? (await api.get(endpoints.prompts + '?' + new URLSearchParams({ name }))).item
    : (await api.get(noteUrl('/note', { vaultId: s.vaultId, path: name }))).note;

  async function selectDoc(s, name) {
    const prior = drafts.get(draftKey(s, name));
    openDoc(s, name, prior || await readDoc(s, name));
  }

  async function refresh(s) {
    if (s.tab === 'facts') {
      s.facts = await api.get(endpoints.facts);
      syncPendingBadge(s);
      return;
    }
    if (s.tab === 'prompts') {
      const r = await api.get(endpoints.prompts); s.items = r.items; s.mapping = r.mapping;
    } else {
      s.vaults = (await api.get(endpoints.vault)).vaults;
      s.tree = (await api.get(noteUrl('/tree', { vaultId: s.vaultId }))).tree;
      if (s.graphMode) s.graph = await api.get(noteUrl('/graph', { vaultId: s.vaultId }));
    }
    if (s.name && !s.doc?.dirty) s.doc = await readDoc(s, s.name);
  }

  function editDraft(s, key, value) {
    if (!s.doc) return;
    s.doc[key] = value; s.doc.dirty = true;
    drafts.set(draftKey(s, s.name), s.doc);
    const label = s.host.querySelector('.mem-dirty');
    if (label) {
      label.textContent = '有未保存的更改';
      label.classList.add('is-dirty');
      label.classList.remove('is-synced');
    }
    const saveBtn = s.host.querySelector('.mem-save-btn');
    if (saveBtn) saveBtn.classList.add('is-dirty');
    if (key === 'content') {
      const stat = s.host.querySelector('.mem-stat-meta');
      if (stat) stat.textContent = docStatsText(value);
      if (s.tab === 'vault') {
        const slot = s.host.querySelector('.mem-wikilink-slot');
        if (slot) slot.innerHTML = wikilinkBarHtml(value, s.name, flattenTreePaths(s.tree));
      }
    }
  }

  async function animateFactExit(s, id) {
    if (isReducedMotion()) return;
    const selectorId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\"');
    const card = s.host.querySelector(`.mem-fact[data-fact-id="${selectorId}"]`);
    if (!card || !card.isConnected) return;
    const rect = card.getBoundingClientRect();
    card.style.height = rect.height + 'px';
    card.classList.add('is-leaving');
    void card.offsetHeight;
    card.style.height = '0px';
    await new Promise(resolve => setTimeout(resolve, 175));
  }

  function dismissErrorBanner(s) {
    const banner = s.host.querySelector('.mem-error');
    if (!banner || isReducedMotion()) { s.error = ''; s.lastErrorHtml = ''; paint(s); return; }
    banner.classList.add('is-leaving');
    setTimeout(() => {
      if (page !== s) return;
      s.error = '';
      s.lastErrorHtml = '';
      if (s.els?.errorSlot) s.els.errorSlot.innerHTML = '';
      else banner.remove();
    }, 150);
  }

  function notify(text, icon = 'check-circle') {
    if (MH.toast) MH.toast(text, { icon, duration: 2400 });
  }

  function ask(s, { title, body, ok, onOpen }, accept) {
    document.querySelectorAll('.mem-dialog.is-leaving').forEach(node => node.remove());
    s.closeDialog = MH.modal({
      title,
      body: body + '<p class="mem-form-error" data-form-error role="alert"></p>',
      className: 'mem-dialog',
      foot: `<button class="btn btn-secondary" data-close>取消</button><button class="btn btn-primary" data-accept>${esc(ok)}</button>`,
      onClose() { s.closeDialog = null; },
      onMount(el, close) {
        if (onOpen) onOpen(el);
        const acceptButton = el.querySelector('[data-accept]');
        const browse = el.querySelector('[data-browse-vault]');
        if (browse) browse.onclick = async () => {
          browse.disabled = true;
          try {
            const selected = await MH.model.browseFolder();
            if (selected?.error) throw new Error(selected.error.message || String(selected.error));
            const targetInput = el.querySelector('[name=path], [name=project]');
            if (selected?.path && el.isConnected && targetInput) targetInput.value = selected.path;
          } catch (error) {
            if (el.isConnected) el.querySelector('[data-form-error]').textContent = error.message;
          } finally { browse.disabled = false; }
        };
        acceptButton.onclick = async () => {
          if (page !== s || s.busy) return;
          const form = el.querySelector('form');
          if (form && !form.reportValidity()) return;
          const fields = Object.fromEntries(new FormData(form));
          s.busy = true; s.error = ''; acceptButton.disabled = true;
          try {
            await accept(fields);
            if (el.isConnected) {
              const errEl = el.querySelector('[data-form-error]');
              if (errEl) errEl.textContent = '';
              close();
            }
          } catch (error) {
            if (el.isConnected) el.querySelector('[data-form-error]').textContent = error.message || '操作失败';
            else s.error = error.message || '操作失败';
          } finally {
            acceptButton.disabled = false; s.busy = false; paint(s);
          }
        };
        const form = el.querySelector('form');
        form.onsubmit = e => { e.preventDefault(); el.querySelector('[data-accept]').click(); };
      }
    });
  }

  async function save(s) {
    const d = s.doc, isPrompt = s.tab === 'prompts', key = draftKey(s, s.name);
    if (!d) return;
    const body = { content: d.content, expectedRevision: d.revision };
    const url = isPrompt ? endpoints.prompts : endpoints.vault + '/note';
    if (isPrompt) {
      Object.assign(body, { name: s.name, scope: d.scope });
      if (d.scope === 'engine') body.engine = d.engine;
      if (d.scope === 'project') body.projectId = d.projectId;
    } else Object.assign(body, { vaultId: s.vaultId, path: s.name });
    let saved;
    try { saved = await api.post(url, body); }
    catch (e) {
      if (e.status === 409) {
        try { d.conflict = await readDoc(s, s.name); }
        catch (readError) { throw new Error(e.message + '。读取磁盘版本失败：' + readError.message); }
      }
      throw e;
    }
    drafts.delete(key);
    openDoc(s, s.name, saved.item || saved.note);
    await refresh(s);
    notify(`已保存 ${s.name}`);
  }

  function highlightGraph(svg, nodeId) {
    if (!svg) return;
    const nodes = svg.querySelectorAll('.mem-graph-node');
    const edges = svg.querySelectorAll('.mem-graph-edge');
    if (!nodeId) {
      svg.classList.remove('is-focusing');
      nodes.forEach(n => n.classList.remove('is-hi', 'is-connected', 'is-dim'));
      edges.forEach(e => e.classList.remove('is-hi', 'is-dim'));
      return;
    }
    const connected = new Set([nodeId]);
    edges.forEach(e => {
      if (e.dataset.source === nodeId || e.dataset.target === nodeId) {
        e.classList.add('is-hi');
        e.classList.remove('is-dim');
        connected.add(e.dataset.source);
        connected.add(e.dataset.target);
      } else {
        e.classList.add('is-dim');
        e.classList.remove('is-hi');
      }
    });
    svg.classList.add('is-focusing');
    nodes.forEach(n => {
      const id = n.dataset.nodeId;
      n.classList.toggle('is-hi', id === nodeId);
      n.classList.toggle('is-connected', id !== nodeId && connected.has(id));
      n.classList.toggle('is-dim', !connected.has(id));
    });
  }

  function handle(s, action, value) {
    if (action === 'dismiss-error') { dismissErrorBanner(s); return; }
    if (s.busy) return;
    if (action === 'set-scope') {
      if (!s.doc || s.doc.scope === value) return;
      editDraft(s, 'scope', value);
      paint(s);
      return;
    }
    if (action === 'preview-on' || action === 'preview-off') {
      const next = action === 'preview-on';
      if (s.previewMode === next) return;
      const subBar = s.host.querySelector('.mem-submode');
      if (subBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(subBar);
      s.previewMode = next;
      s.swapReq = { target: 'editor', dir: next ? 1 : -1 };
      paint(s);
      return;
    }
    if (action === 'new' || action === 'new-cta') {
      const pathLabel = s.tab === 'vault' ? '相对路径，例如 项目/进展.md' : '文件名，例如 写作风格.md';
      ask(s, {
        title: '新建 Markdown 文件',
        ok: '开始编辑',
        body: `<form><label>${esc(pathLabel)}<input name="name" required pattern=".+\\.md" autofocus></label></form>`
      }, async fields => {
        const name = fields.name.trim(), existing = drafts.get(draftKey(s, name));
        const doc = existing || { content: '', scope: 'off', revision: null, dirty: true };
        openDoc(s, name, doc);
        drafts.set(draftKey(s, name), doc);
      });
      return;
    }
    if (action === 'register') {
      const browse = MH.model?.browseFolder ? '<button type="button" class="btn btn-secondary" data-browse-vault>浏览目录…</button>' : '';
      ask(s, {
        title: '添加本地知识库',
        ok: '添加',
        body: '<form><label>Vault 目录<input name="path" required placeholder="本地绝对路径"></label>' + browse + '<label>接入方式<select name="mode"><option value="mount">挂载 · 编辑原目录</option><option value="import">导入 · 创建 Markdown 副本</option></select></label></form>'
      }, async data => {
        const { vault } = await api.post(endpoints.vault, data);
        setVault(s, vault.id);
        await refresh(s);
        notify(`已接入知识库 ${vault.name}`);
      });
      return;
    }
    if (action === 'remove-vault') {
      if (s.vaultId === 'local') return;
      const targetVault = s.vaults.find(v => v.id === s.vaultId);
      const vaultLabel = targetVault?.name || s.vaultId;
      const desc = targetVault?.mode === 'mount'
        ? `${vaultLabel} · 仅取消挂载此目录，不会删除原目录中的任何文件`
        : `${vaultLabel} · 将从当前知识库列表中移除`;
      const removeId = s.vaultId;
      MH.confirm({
        title: '移除此知识库？',
        desc,
        danger: true,
        ok: '移除',
        onOk: () => run(s, async () => {
          await api.post(endpoints.vault + '/remove', { vaultId: removeId });
          for (const key of [...drafts.keys()]) {
            const [tab, id] = JSON.parse(key);
            if (tab === 'vault' && id === removeId) drafts.delete(key);
          }
          setVault(s, 'local');
          await refresh(s);
          notify(`已移除知识库 ${vaultLabel}`);
        })
      });
      return;
    }
    if (action === 'delete-prompt') {
      if (s.tab !== 'prompts' || !s.doc?.revision || !s.name) return;
      const promptName = s.name;
      const expectedRevision = s.doc.revision;
      MH.confirm({
        title: '删除提示词档案？',
        desc: `${promptName} · 将从 ~/.mh-local-app/system-prompts/ 中永久删除此 Markdown 档案`,
        danger: true,
        ok: '删除档案',
        onOk: () => run(s, async () => {
          await api.del(endpoints.prompts, { name: promptName, expectedRevision });
          drafts.delete(draftKey(s, promptName));
          s.name = '';
          s.doc = null;
          await refresh(s);
          notify(`已删除档案 ${promptName}`);
        })
      });
      return;
    }
    if (action === 'create-fact') {
      const projects = projectPathRows();
      const browse = !projects.length && MH.model?.browseFolder
        ? '<button type="button" class="btn btn-secondary" data-browse-vault>浏览目录…</button>'
        : '';
      const projectField = projects.length
        ? `<label>所属项目<select name="project" disabled>${options([['', '请选择已登记项目'], ...projects], '')}</select></label>`
        : `<label>项目路径<input name="project" placeholder="本地项目绝对路径" disabled></label>${browse}`;
      ask(s, {
        title: '新增主动记忆',
        ok: '保存记忆',
        body: `<form>` +
          `<label>记忆键名<input name="key" maxlength="48" required placeholder="例如：回复语言、编辑器、包管理器" autofocus></label>` +
          `<label>记忆内容<input name="value" maxlength="180" required placeholder="例如：简体中文、Neovim、pnpm"></label>` +
          `<label>作用域<select name="scope"><option value="global" selected>全局 · 全部引擎通用</option><option value="project">指定项目</option></select></label>` +
          `<div class="mem-dialog-project" data-fact-project hidden>${projectField}</div>` +
        `</form>`,
        onOpen(el) {
          const scopeSel = el.querySelector('select[name="scope"]');
          const projWrap = el.querySelector('[data-fact-project]');
          const projInput = projWrap?.querySelector('[name="project"]');
          const syncProject = (animate) => {
            const isProject = scopeSel?.value === 'project';
            if (projWrap) {
              if (projWrap._mhSlideAnim) { try { projWrap._mhSlideAnim.cancel(); } catch (_) {} projWrap._mhSlideAnim = null; }
              const canAnim = animate && !isReducedMotion() && typeof projWrap.animate === 'function' && typeof projWrap.getBoundingClientRect === 'function';
              if (isProject) {
                const wasHidden = !!projWrap.hidden;
                projWrap.hidden = false;
                if (canAnim && wasHidden) {
                  const endH = projWrap.getBoundingClientRect().height;
                  if (endH >= 2) {
                    projWrap.style.overflow = 'hidden';
                    const a = projWrap.animate([{ height: '0px', opacity: 0, transform: 'translateY(-4px)' }, { height: endH + 'px', opacity: 1, transform: 'none' }], { duration: 215, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
                    projWrap._mhSlideAnim = a;
                    const done = () => { if (projWrap._mhSlideAnim !== a) return; projWrap._mhSlideAnim = null; projWrap.style.overflow = ''; };
                    a.onfinish = done; a.oncancel = done;
                  }
                }
              } else if (!projWrap.hidden) {
                if (!canAnim) { projWrap.hidden = true; }
                else {
                  const startH = projWrap.getBoundingClientRect().height;
                  if (startH < 2) { projWrap.hidden = true; }
                  else {
                    projWrap.style.overflow = 'hidden';
                    const a = projWrap.animate([{ height: startH + 'px', opacity: 1, transform: 'none' }, { height: '0px', opacity: 0, transform: 'translateY(-4px)' }], { duration: 170, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' });
                    projWrap._mhSlideAnim = a;
                    a.onfinish = () => { if (projWrap._mhSlideAnim !== a) return; projWrap._mhSlideAnim = null; projWrap.style.overflow = ''; projWrap.hidden = true; };
                    a.oncancel = () => { if (projWrap._mhSlideAnim !== a) return; projWrap._mhSlideAnim = null; projWrap.style.overflow = ''; };
                  }
                }
              }
            }
            if (projInput) {
              projInput.disabled = !isProject;
              projInput.required = isProject;
            }
          };
          scopeSel?.addEventListener('change', () => syncProject(true));
          syncProject(false);
        }
      }, async fields => {
        const payload = { key: fields.key.trim(), value: fields.value.trim(), scope: fields.scope };
        if (fields.scope === 'project') payload.project = (fields.project || '').trim();
        await api.post(endpoints.facts + '/create', payload);
        s.layer = 'L1';
        await refresh(s);
        notify('已新增记忆，待审核采用');
      });
      return;
    }
    if (['approve', 'edit', 'delete', 'reject'].includes(action)) {
      let row = s.facts.layers.L1.find(f => f.id === value);
      if (!row) return;
      const submit = async fields => {
        const willRemove = action === 'delete' || (action === 'reject' && !row.approved);
        try { await api.post(endpoints.facts + '/' + action, { id: row.id, expectedRevision: row.revision, ...fields }); }
        catch (error) {
          if (error.status !== 409) throw error;
          await refresh(s);
          const latest = s.facts.layers.L1.find(f => f.id === value);
          if (!latest) throw new Error('这条记忆已删除');
          row = latest;
          throw new Error('这条记忆已更新。当前值为「' + latest.value + '」，请核对后重试。');
        }
        if (willRemove) await animateFactExit(s, row.id);
        await refresh(s);
        const toastMsg = { approve: '已采用并同步至分层记忆', reject: '已忽略该待审变更', edit: '记忆内容已更新', delete: '已删除该条记忆' }[action];
        if (toastMsg) notify(toastMsg);
      };
      if (action === 'edit') {
        ask(s, {
          title: '编辑记忆',
          ok: '保存',
          body: `<form><label>${esc(row.key)}<input name="value" value="${esc(row.value)}" maxlength="180" required></label></form>`
        }, submit);
      } else if (action === 'delete') {
        MH.confirm({
          title: '删除这条记忆？',
          desc: row.key + ' · ' + row.value,
          danger: true,
          ok: '删除',
          onOk: () => run(s, () => submit({}))
        });
      } else run(s, () => submit({}));
      return;
    }
    if (action === 'clear-tree-filter') {
      s.treeFilter = '';
      const inp = s.host.querySelector('[data-field="treeFilter"]');
      if (inp) { inp.value = ''; inp.focus(); }
      updateTreeList(s);
      return;
    }
    if (action === 'folder') {
      const selPath = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value;
      const folderEl = s.host.querySelector(`.mem-folder[data-folder-path="${selPath}"]`);
      if (s.folders.has(value)) {
        const branch = folderEl && folderEl.querySelector(':scope > .mem-branch');
        if (!isReducedMotion() && folderEl && branch && typeof branch.animate === 'function' && typeof branch.getBoundingClientRect === 'function') {
          if (folderEl.classList.contains('is-collapsing')) {
            if (branch._mhFoldAnim) { try { branch._mhFoldAnim.cancel(); } catch (_) {} branch._mhFoldAnim = null; }
            folderEl.classList.remove('is-collapsing');
            const btnEl = folderEl.querySelector(':scope > .mem-folder-btn');
            if (btnEl) btnEl.setAttribute('aria-expanded', 'true');
            const endH = branch.getBoundingClientRect().height;
            branch.style.overflow = 'hidden';
            const a = branch.animate([{ height: '0px', opacity: 0, transform: 'translateY(-4px)' }, { height: endH + 'px', opacity: 1, transform: 'none' }], { duration: 215, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
            branch._mhFoldAnim = a;
            const done = () => { if (branch._mhFoldAnim !== a) return; branch._mhFoldAnim = null; branch.style.overflow = ''; };
            a.onfinish = done; a.oncancel = done;
            return;
          }
          if (branch._mhFoldAnim) { try { branch._mhFoldAnim.cancel(); } catch (_) {} branch._mhFoldAnim = null; }
          const startH = branch.getBoundingClientRect().height;
          const btnEl = folderEl.querySelector(':scope > .mem-folder-btn');
          if (btnEl) btnEl.setAttribute('aria-expanded', 'false');
          folderEl.classList.add('is-collapsing');
          if (startH < 2) { s.folders.delete(value); paint(s); return; }
          const cs = getComputedStyle(branch);
          branch.style.overflow = 'hidden';
          const a = branch.animate(
            [
              { height: startH + 'px', opacity: 1, transform: 'none', marginTop: cs.marginTop, marginBottom: cs.marginBottom },
              { height: '0px', opacity: 0, transform: 'translateY(-4px)', marginTop: '0px', marginBottom: '0px' }
            ],
            { duration: 185, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' }
          );
          branch._mhFoldAnim = a;
          a.onfinish = () => {
            if (branch._mhFoldAnim !== a) return;
            branch._mhFoldAnim = null;
            branch.style.overflow = '';
            s.folders.delete(value);
            paint(s);
          };
          a.oncancel = () => {
            if (branch._mhFoldAnim !== a) return;
            branch._mhFoldAnim = null;
            branch.style.overflow = '';
            folderEl.classList.remove('is-collapsing');
          };
          return;
        }
        s.folders.delete(value);
        paint(s);
        return;
      }
      s.folders.add(value);
      paint(s);
      if (!isReducedMotion()) {
        const nextFolder = s.host.querySelector(`.mem-folder[data-folder-path="${selPath}"]`);
        const nextBranch = nextFolder && nextFolder.querySelector(':scope > .mem-branch');
        const nextChev = nextFolder && nextFolder.querySelector(':scope > .mem-folder-btn .mem-chev');
        if (nextChev && typeof nextChev.animate === 'function') {
          nextChev.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(90deg)' }], { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
        }
        if (nextBranch && typeof nextBranch.animate === 'function' && typeof nextBranch.getBoundingClientRect === 'function') {
          const endH = nextBranch.getBoundingClientRect().height;
          if (endH >= 2) {
            const cs = getComputedStyle(nextBranch);
            nextBranch.style.overflow = 'hidden';
            const a = nextBranch.animate(
              [
                { height: '0px', opacity: 0, transform: 'translateY(-4px)', marginTop: '0px', marginBottom: '0px' },
                { height: endH + 'px', opacity: 1, transform: 'none', marginTop: cs.marginTop, marginBottom: cs.marginBottom }
              ],
              { duration: 225, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
            );
            nextBranch._mhFoldAnim = a;
            const done = () => { if (nextBranch._mhFoldAnim !== a) return; nextBranch._mhFoldAnim = null; nextBranch.style.overflow = ''; };
            a.onfinish = done; a.oncancel = done;
          }
        }
      }
      return;
    }
    run(s, async () => {
      switch (action) {
        case 'section': {
          const prevIdx = SECTION_ORDER.indexOf(s.tab);
          const nextIdx = SECTION_ORDER.indexOf(value);
          const navBar = s.els && s.els.nav;
          if (navBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(navBar);
          if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) s.swapReq = { target: 'body', dir: nextIdx > prevIdx ? 1 : -1 };
          s.tab = value; s.name = ''; s.doc = null; s.links = null; s.graphMode = false; s.previewMode = false; s.treeFilter = '';
          paint(s);
          await refresh(s);
          break;
        }
        case 'refresh':
        case 'refresh-retry': await refresh(s); break;
        case 'vaultId': setVault(s, value); await refresh(s); break;
        case 'open':
        case 'open-draft':
        case 'open-wikilink': await selectDoc(s, value); break;
        case 'save': await save(s); break;
        case 'disk':
          drafts.delete(draftKey(s, s.name)); openDoc(s, s.name, s.doc.conflict); notify('已恢复为磁盘最新版本'); break;
        case 'rebase':
          s.doc.revision = s.doc.conflict.revision; delete s.doc.conflict; break;
        case 'more-tree': s.treeLimits.set(value, (s.treeLimits.get(value) || 60) + 60); break;
        case 'graph': {
          const modeBar = s.host.querySelector('.mem-mode');
          if (modeBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(modeBar);
          if (!s.graphMode) s.swapReq = { target: 'stage', dir: 1 };
          s.graph = await api.get(noteUrl('/graph', { vaultId: s.vaultId })); s.focus = s.name || ''; s.graphMode = true;
          break;
        }
        case 'editor': {
          const modeBar = s.host.querySelector('.mem-mode');
          if (modeBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(modeBar);
          if (s.graphMode) s.swapReq = { target: 'stage', dir: -1 };
          s.graphMode = false;
          break;
        }
        case 'focus': s.focus = value; break;
        case 'links': s.links = await api.get(noteUrl('/backlinks', { vaultId: s.vaultId, path: s.name })); break;
        case 'layer': {
          const prevIdx = LAYER_ORDER.indexOf(s.layer);
          const nextIdx = LAYER_ORDER.indexOf(value);
          const layersBar = s.host.querySelector('.mem-layers');
          if (layersBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(layersBar);
          if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) s.swapReq = { target: 'facts', dir: nextIdx > prevIdx ? 1 : -1 };
          s.layer = value; s.factLimit = 50;
          break;
        }
        case 'more-facts': s.factLimit += 50; break;
        case 'scan-history': {
          const res = await api.post(endpoints.facts + '/scan', {});
          if (res && res.layers) {
            s.facts = { revision: res.revision, layers: res.layers, error: res.error || null };
          } else {
            s.facts = await api.get(endpoints.facts);
          }
          syncPendingBadge(s);
          const scanned = Number(res?.scannedSessions ?? 0);
          const added = Number(res?.addedCount ?? 0);
          if (added > 0) {
            notify(`已扫描 ${scanned} 个对话，新增 ${added} 条待审核记忆`);
          } else {
            notify(`已扫描 ${scanned} 个对话，暂未发现新的偏好或约定，可在对话中说「记住：…」或直接点击「+ 新增记忆」`, 'info');
          }
          break;
        }
        case 'approve-all': {
          const res = await api.post(endpoints.facts + '/approve-all', {});
          if (res && res.layers) {
            s.facts = { revision: res.revision, layers: res.layers, error: res.error || null };
          } else {
            s.facts = await api.get(endpoints.facts);
          }
          syncPendingBadge(s);
          const approved = Number(res?.approvedCount ?? 0);
          notify(`已通过 ${approved} 条记忆，现已自动生效于全部智能体`);
          break;
        }
      }
    });
  }

  function setVault(s, id) {
    s.vaultId = id; s.tree = []; s.graph = null; s.graphMode = false; s.previewMode = false; s.name = ''; s.doc = null;
    s.links = null; s.focus = ''; s.treeFilter = ''; s.folders.clear(); s.treeLimits.clear();
  }

  MH.views.memory = {
    title: () => '记忆与知识库',
    render: () => '<div class="mem-host"></div>',
    mount(host, params) {
      const s = page = {
        host,
        tab: Object.hasOwn(sections, params?.id) ? params.id : 'vault',
        vaultId: 'local', vaults: [], tree: [], folders: new Set(), treeLimits: new Map(),
        treeFilter: '', mapping: [], items: [], name: '', doc: null, links: null,
        layer: 'L1', factLimit: 50, graphMode: false, previewMode: false,
        busy: false, error: '', lastAnimKey: '', lastTab: '', mountedBody: false, navGlided: false, bodyGlided: false, swapReq: null, lastLoadHtml: '', lastErrorHtml: '', els: null
      };
      s.click = event => {
        const b = event.target.closest('[data-mem]');
        if (b) handle(s, b.dataset.mem, b.dataset.value);
      };
      s.key = event => {
        const g = event.target.closest && event.target.closest('g[data-mem]');
        if (g && ['Enter', ' '].includes(event.key)) {
          event.preventDefault();
          handle(s, 'open', g.dataset.value);
          return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && s.doc && !s.busy) {
          event.preventDefault();
          handle(s, 'save', '');
        }
      };
      s.change = event => {
        const { field } = event.target.dataset, value = event.target.value;
        if (['vaultId', 'focus'].includes(field)) handle(s, field, value);
        else if (['scope', 'engine', 'projectId'].includes(field)) { editDraft(s, field, value); paint(s); }
      };
      s.input = event => {
        if (event.target.dataset.field === 'content') editDraft(s, 'content', event.target.value);
        else if (event.target.dataset.field === 'treeFilter') {
          s.treeFilter = event.target.value;
          updateTreeList(s);
        }
      };
      s.over = event => {
        const node = event.target.closest && event.target.closest('.mem-graph-node');
        if (!node) return;
        const svg = node.closest('.mem-graph');
        if (svg) highlightGraph(svg, node.dataset.nodeId);
      };
      s.out = event => {
        const node = event.target.closest && event.target.closest('.mem-graph-node');
        if (!node) return;
        if (event.relatedTarget && node.contains(event.relatedTarget)) return;
        const nextNode = event.relatedTarget?.closest && event.relatedTarget.closest('.mem-graph-node');
        const svg = node.closest('.mem-graph');
        if (svg && !nextNode) highlightGraph(svg, '');
      };
      s.focusin = event => {
        const node = event.target.closest && event.target.closest('.mem-graph-node');
        if (!node) return;
        const svg = node.closest('.mem-graph');
        if (svg) highlightGraph(svg, node.dataset.nodeId);
      };
      s.focusout = event => {
        const node = event.target.closest && event.target.closest('.mem-graph-node');
        if (!node) return;
        const nextNode = event.relatedTarget?.closest && event.relatedTarget.closest('.mem-graph-node');
        const svg = node.closest('.mem-graph');
        if (svg && !nextNode) highlightGraph(svg, '');
      };
      const bindings = [
        ['click', s.click], ['keydown', s.key], ['change', s.change], ['input', s.input],
        ['mouseover', s.over], ['mouseout', s.out], ['focusin', s.focusin], ['focusout', s.focusout]
      ];
      for (const [type, fn] of bindings) host.addEventListener(type, fn);
      s.offMemory = typeof MH.on === 'function' ? MH.on('memory', () => {
        if (page !== s) return;
        void reloadFactsQuietly(s);
      }) : null;
      if (typeof ResizeObserver === 'function') {
        let lastW = 0;
        s.ro = new ResizeObserver(() => {
          if (page !== s || !s.els?.body?.isConnected) return;
          const w = Math.round(host.clientWidth || 0);
          if (!w || w === lastW) return;
          lastW = w;
          if (MH.motion && typeof MH.motion.syncGliders === 'function') {
            MH.motion.syncGliders(s.els.body, { instant: true });
            if (s.els.nav) MH.motion.syncGliders(s.els.nav, { instant: true });
          }
        });
        s.ro.observe(host);
      }
      run(s, () => refresh(s));
    },
    unmount() {
      if (!page) return;
      const s = page;
      s.closeDialog?.();
      if (typeof s.offMemory === 'function') { s.offMemory(); s.offMemory = null; }
      if (s.ro) { s.ro.disconnect(); s.ro = null; }
      const bindings = [
        ['click', s.click], ['keydown', s.key], ['change', s.change], ['input', s.input],
        ['mouseover', s.over], ['mouseout', s.out], ['focusin', s.focusin], ['focusout', s.focusout]
      ];
      for (const [type, fn] of bindings) s.host.removeEventListener(type, fn);
      page = null;
    }
  };
})();
