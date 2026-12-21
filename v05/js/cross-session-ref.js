/* 彗心 v05 · 跨会话 / 跨团队引用辅助（零后端 http.js 依赖）
   纯前端从 MH.model.sessions 与 MH.spaces 解析会话（s_...）和团队（sp_...），
   支持粘贴自动识别、@ref: 快捷检索选择、可移除胶囊渲染与提交前缀拼装。 */
(function () {
  const MH = window.MH || (window.MH = {});
  const MAX_CROSS_REFS = 6;
  const UNSAFE_IDS = new Set(['__proto__', 'constructor', 'prototype']);

  function fallbackEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function esc(s) {
    return typeof MH.esc === 'function' ? MH.esc(s) : fallbackEsc(s);
  }

  function icon(name, cls) {
    return typeof MH.icon === 'function' ? MH.icon(name, cls) : '';
  }

  function validId(value) {
    return typeof value === 'string'
      && /^[A-Za-z0-9_-]{2,160}$/.test(value)
      && !UNSAFE_IDS.has(value);
  }

  function allSessions() {
    const M = MH.model;
    if (!M) return [];
    if (Array.isArray(M.sessions)) return M.sessions;
    if (M.sessions && typeof M.sessions === 'object') return Object.values(M.sessions);
    return [];
  }

  function allSpaces() {
    if (MH.spaces && typeof MH.spaces.list === 'function') {
      const list = MH.spaces.list();
      if (Array.isArray(list)) return list;
    }
    const M = MH.model;
    if (M) {
      if (Array.isArray(M.spaces)) return M.spaces;
      if (M.spaces && typeof M.spaces === 'object') return Object.values(M.spaces);
    }
    return [];
  }

  function projectLabelOf(projectPath) {
    if (!projectPath || typeof projectPath !== 'string') return '';
    if (MH.model && typeof MH.model.projectLabel === 'function') {
      const lbl = MH.model.projectLabel(projectPath);
      if (lbl) return lbl;
    }
    const parts = projectPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : projectPath;
  }

  function engineLabelOf(engine) {
    if (!engine) return '';
    if (typeof MH.engineName === 'function') return MH.engineName(engine);
    return String(engine);
  }

  function shortIdDisplay(id) {
    const s = String(id || '');
    if (s.length <= 18) return s;
    return s.slice(0, 12) + '…' + s.slice(-4);
  }

  function cleanTitle(raw, fallback) {
    const t = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!t) return fallback;
    return t.length > 80 ? t.slice(0, 79) + '…' : t;
  }

  function resolveTarget(rawId, kindHint) {
    const id = String(rawId || '').trim();
    if (!validId(id)) return null;
    const spaces = allSpaces();
    const sessions = allSessions();

    if (kindHint === 'team' || id.startsWith('sp_')) {
      const sp = spaces.find((x) => x && x.id === id);
      if (sp) {
        const members = Array.isArray(sp.members) ? sp.members.filter(Boolean) : [];
        const folder = sp.primaryFolder || (Array.isArray(sp.folders) && sp.folders[0]) || '';
        return {
          id: sp.id,
          kind: 'team',
          title: cleanTitle(sp.name, '未命名团队'),
          projectLabel: projectLabelOf(folder),
          memberCount: members.length,
          subtitle: [members.length ? members.length + ' 位成员' : '', projectLabelOf(folder)].filter(Boolean).join(' · '),
          resolved: true,
        };
      }
      if (kindHint === 'team' || id.startsWith('sp_')) {
        return {
          id,
          kind: 'team',
          title: '团队 ' + shortIdDisplay(id),
          projectLabel: '',
          memberCount: 0,
          subtitle: '团队 ID',
          resolved: false,
        };
      }
    }

    const sess = (MH.model && typeof MH.model.session === 'function' && MH.model.session(id))
      || sessions.find((x) => x && x.id === id)
      || null;
    if (sess && !sess.deletedAt && !sess.trashedAt && !sess.purgedAt) {
      const proj = projectLabelOf(sess.project);
      const eng = engineLabelOf(sess.engine);
      return {
        id: sess.id,
        kind: 'session',
        title: cleanTitle(sess.title, '未命名会话'),
        projectLabel: proj,
        engine: sess.engine || '',
        subtitle: [eng, proj].filter(Boolean).join(' · '),
        resolved: true,
      };
    }

    // Fallback check against spaces when kindHint was not explicit
    const spFallback = spaces.find((x) => x && x.id === id);
    if (spFallback) {
      const members = Array.isArray(spFallback.members) ? spFallback.members.filter(Boolean) : [];
      const folder = spFallback.primaryFolder || (Array.isArray(spFallback.folders) && spFallback.folders[0]) || '';
      return {
        id: spFallback.id,
        kind: 'team',
        title: cleanTitle(spFallback.name, '未命名团队'),
        projectLabel: projectLabelOf(folder),
        memberCount: members.length,
        subtitle: [members.length ? members.length + ' 位成员' : '', projectLabelOf(folder)].filter(Boolean).join(' · '),
        resolved: true,
      };
    }

    return {
      id,
      kind: id.startsWith('sp_') ? 'team' : 'session',
      title: (id.startsWith('sp_') ? '团队 ' : '会话 ') + shortIdDisplay(id),
      projectLabel: '',
      engine: '',
      subtitle: id.startsWith('sp_') ? '团队 ID' : '会话 ID',
      resolved: false,
    };
  }

  function extractRefsFromText(rawText, options) {
    const text = String(rawText || '');
    if (!text.trim()) return [];
    const opts = options || {};
    const excludeId = opts.excludeSessionId ? String(opts.excludeSessionId) : '';
    const found = [];
    const seen = new Set();

    const knownIds = new Set();
    allSessions().forEach((s) => {
      if (s && validId(s.id) && !s.deletedAt && !s.trashedAt && !s.purgedAt) knownIds.add(s.id);
    });
    allSpaces().forEach((sp) => {
      if (sp && validId(sp.id)) knownIds.add(sp.id);
    });

    function push(id, kindHint) {
      if (!validId(id) || seen.has(id) || (excludeId && id === excludeId) || found.length >= MAX_CROSS_REFS) return;
      seen.add(id);
      const item = resolveTarget(id, kindHint);
      if (item) found.push(item);
    }

    let match;
    // 1. Local URLs or hash routes: http://127.0.0.1:PORT/#/task/<id> or #/task/<id>
    const taskUrlRe = /(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?)?#\/task\/([A-Za-z0-9_-]{2,160})/gi;
    while ((match = taskUrlRe.exec(text)) !== null) push(match[1], 'session');

    // 2. Team space URLs or hash routes: #/spaces/<id> or #/space/<id>
    const spaceUrlRe = /(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?\/?)?#\/spaces?\/([A-Za-z0-9_-]{2,160})/gi;
    while ((match = spaceUrlRe.exec(text)) !== null) push(match[1], 'team');

    // 3. Explicit @ref:<id>
    const explicitRefRe = /[@＠]ref[:：]([A-Za-z0-9_-]{2,160})/gi;
    while ((match = explicitRefRe.exec(text)) !== null) {
      const id = match[1];
      if (id.startsWith('sp_') || id.startsWith('s_') || knownIds.has(id)) {
        push(id, id.startsWith('sp_') ? 'team' : undefined);
      }
    }

    // 4. Bare Huixin session/space IDs (canonical generated pattern OR known IDs in store)
    const bareRe = /(?:^|[^A-Za-z0-9_])((?:sp|s)_[A-Za-z0-9_-]{2,120})(?=$|[^A-Za-z0-9_-])/g;
    const canonicalIdRe = /^(?:s|sp)_[a-z0-9]{4,16}_[a-f0-9]{4,16}$/i;
    while ((match = bareRe.exec(text)) !== null) {
      const id = match[1];
      if (canonicalIdRe.test(id) || knownIds.has(id)) {
        push(id, id.startsWith('sp_') ? 'team' : 'session');
      }
    }

    return found;
  }

  function listCandidates(options) {
    const opts = options || {};
    const currentSessionId = opts.currentSessionId ? String(opts.currentSessionId) : '';
    const q = String(opts.query || '').trim().toLowerCase();
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, 40) : 16;

    const teams = [];
    allSpaces().forEach((sp) => {
      if (!sp || !validId(sp.id) || !sp.name) return;
      const members = Array.isArray(sp.members) ? sp.members.filter(Boolean) : [];
      const memberNames = members.map((m) => m.name || '').filter(Boolean);
      const folder = sp.primaryFolder || (Array.isArray(sp.folders) && sp.folders[0]) || '';
      const projLabel = projectLabelOf(folder);
      if (q) {
        const hay = [sp.id, sp.name, projLabel, ...memberNames].join(' ').toLowerCase();
        if (!hay.includes(q)) return;
      }
      teams.push({
        id: sp.id,
        kind: 'team',
        title: cleanTitle(sp.name, '未命名团队'),
        projectLabel: projLabel,
        memberCount: members.length,
        subtitle: [members.length ? members.length + ' 位成员' : '团队空间', projLabel, shortIdDisplay(sp.id)].filter(Boolean).join(' · '),
        updatedAt: sp.updatedAt || sp.createdAt || '',
        resolved: true,
      });
    });

    const sessions = [];
    allSessions().forEach((s) => {
      if (!s || !validId(s.id) || s.id === currentSessionId) return;
      if (s.deletedAt || s.trashedAt || s.purgedAt || s.hidden || s.archived) return;
      if (s.parentSessionId || (s.groupLane && s.groupLane.parentSessionId)) return;
      const projLabel = projectLabelOf(s.project);
      const eng = engineLabelOf(s.engine);
      const title = cleanTitle(s.title, '未命名会话');
      if (q) {
        const hay = [s.id, title, projLabel, eng, s.engine || '', s.project || ''].join(' ').toLowerCase();
        if (!hay.includes(q)) return;
      }
      sessions.push({
        id: s.id,
        kind: 'session',
        title,
        projectLabel: projLabel,
        engine: s.engine || '',
        subtitle: [eng, projLabel, shortIdDisplay(s.id)].filter(Boolean).join(' · '),
        updatedAt: s.lastActivityAt || s.updatedAt || s.createdAt || '',
        resolved: true,
      });
    });

    teams.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.id.localeCompare(b.id));
    sessions.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')) || a.id.localeCompare(b.id));

    return {
      teams: teams.slice(0, Math.min(limit, 8)),
      sessions: sessions.slice(0, limit),
    };
  }

  function formatSubmissionPrefix(refs) {
    if (!Array.isArray(refs) || !refs.length) return '';
    const lines = [];
    const seen = new Set();
    for (const raw of refs) {
      if (!raw || !validId(raw.id) || seen.has(raw.id)) continue;
      seen.add(raw.id);
      const resolved = resolveTarget(raw.id, raw.kind) || raw;
      const kindLabel = resolved.kind === 'team' ? '团队' : '会话';
      const title = cleanTitle(resolved.title || raw.title, resolved.kind === 'team' ? '未命名团队' : '未命名会话');
      lines.push('[跨会话引用 · 可调用 huixin_session_read 查看] ' + kindLabel + '「' + title + '」(ID: ' + resolved.id + ')');
    }
    return lines.join('\n');
  }

  function applySubmissionPrefix(text, refs) {
    const body = String(text == null ? '' : text);
    if (!Array.isArray(refs) || !refs.length) return body;
    const pending = refs.filter((r) => {
      if (!r || !validId(r.id)) return false;
      const marker = '(ID: ' + r.id + ')';
      return !(body.includes('[跨会话引用') && body.includes(marker));
    });
    const prefix = formatSubmissionPrefix(pending);
    if (!prefix) return body;
    return body ? prefix + '\n\n' + body : prefix;
  }

  const PREFIX_LINE_RE = /^\[跨会话引用[^\]]*\]\s*(会话|团队)「([^」]{1,120})」\(ID:\s*([A-Za-z0-9_-]{2,160})\)\s*$/;

  function splitPrefix(rawText) {
    const text = String(rawText == null ? '' : rawText);
    if (!text.startsWith('[跨会话引用')) return { refs: [], body: text };
    const lines = text.split(/\r?\n/);
    const refs = [];
    const seen = new Set();
    let idx = 0;
    while (idx < lines.length) {
      const m = PREFIX_LINE_RE.exec(lines[idx].trim());
      if (!m) break;
      const kind = m[1] === '团队' ? 'team' : 'session';
      const title = cleanTitle(m[2], kind === 'team' ? '未命名团队' : '未命名会话');
      const id = m[3];
      if (validId(id) && !seen.has(id)) {
        seen.add(id);
        refs.push({ id, kind, title });
      }
      idx += 1;
    }
    if (!refs.length) return { refs: [], body: text };
    while (idx < lines.length && !lines[idx].trim()) idx += 1;
    return { refs, body: lines.slice(idx).join('\n') };
  }

  function renderMessageChipsHtml(refs) {
    if (!Array.isArray(refs) || !refs.length) return '';
    return '<div class="um-xref-list" role="list" aria-label="已附带的跨会话引用">' +
      refs.map((raw) => {
        if (!raw || !validId(raw.id)) return '';
        const resolved = resolveTarget(raw.id, raw.kind) || raw;
        const isTeam = resolved.kind === 'team';
        const tag = isTeam ? '团队' : '会话';
        const title = cleanTitle(raw.title || resolved.title, isTeam ? '未命名团队' : '未命名会话');
        const shortId = shortIdDisplay(raw.id);
        const tip = '跨会话引用 · ' + tag + '「' + title + '」(' + raw.id + ')';
        return '<span class="um-xref-chip ' + (isTeam ? 'is-kind-team' : 'is-kind-session') + '" role="listitem" data-um-xref="' + esc(raw.id) + '" title="' + esc(tip) + '">' +
          '<span class="um-xref-ic" aria-hidden="true">' + icon(isTeam ? 'users' : 'link', 'ic-xs') + '</span>' +
          '<span class="um-xref-tag">' + tag + '</span>' +
          '<span class="um-xref-title">' + esc(title) + '</span>' +
          '<code class="um-xref-id">' + esc(shortId) + '</code>' +
        '</span>';
      }).join('') +
    '</div>';
  }

  function renderPillHtml(ref, options) {
    if (!ref || !validId(ref.id)) return '';
    const opts = options || {};
    const resolved = resolveTarget(ref.id, ref.kind) || ref;
    const isTeam = resolved.kind === 'team';
    const tag = isTeam ? '团队' : '会话';
    const title = cleanTitle(resolved.title || ref.title, isTeam ? '未命名团队' : '未命名会话');
    const shortId = shortIdDisplay(resolved.id);
    const tip = '跨会话引用 · ' + tag + '「' + title + '」(' + resolved.id + ') · 发送后 AI 可调用 huixin_session_read 读取上下文';
    return '<span class="cmp-file is-cross-ref ' + (isTeam ? 'is-kind-team' : 'is-kind-session') + '" data-cross-ref="' + esc(resolved.id) + '" title="' + esc(tip) + '">' +
      '<span class="cmp-xref-ic" aria-hidden="true">' + icon(isTeam ? 'users' : 'link', 'ic-sm') + '</span>' +
      '<span class="cmp-file-tag cmp-xref-tag">' + tag + '</span>' +
      '<span class="cmp-file-name cmp-xref-title">' + esc(title) + '</span>' +
      '<code class="cmp-xref-id">' + esc(shortId) + '</code>' +
      '<button type="button" class="cmp-file-x cmp-xref-x" data-cmp="un-cross-ref" data-id="' + esc(resolved.id) + '"' + (opts.sending ? ' disabled' : '') + ' aria-label="移除引用 ' + esc(title) + '">' + icon('x') + '</button>' +
    '</span>';
  }

  function buildMenuItems(options) {
    const opts = options || {};
    const attached = new Set(Array.isArray(opts.attachedIds) ? opts.attachedIds : []);
    const { teams, sessions } = listCandidates(opts);
    const items = [];
    if (teams.length) {
      items.push({ type: 'label', title: '团队空间' });
      teams.forEach((t) => {
        items.push({
          id: 'cross-ref:' + t.id,
          title: t.title,
          desc: t.subtitle,
          icon: icon('users'),
          checked: attached.has(t.id),
          ref: t,
        });
      });
    }
    if (sessions.length) {
      if (items.length) items.push({ type: 'sep' });
      items.push({ type: 'label', title: '其他会话' });
      sessions.forEach((s) => {
        items.push({
          id: 'cross-ref:' + s.id,
          title: s.title,
          desc: s.subtitle,
          icon: icon('link'),
          checked: attached.has(s.id),
          ref: s,
        });
      });
    }
    if (!items.length) {
      const q = String(opts.query || '').trim();
      items.push({
        type: 'html',
        html: '<div class="menu-empty">' + esc(q ? '没有匹配「' + q + '」的会话或团队，也可直接粘贴 s_... / sp_... ID' : '暂无可引用的其他会话或团队') + '</div>',
      });
    }
    return items;
  }

  MH.crossSessionRef = {
    MAX_CROSS_REFS,
    extractRefsFromText,
    resolveTarget,
    listCandidates,
    formatSubmissionPrefix,
    applySubmissionPrefix,
    splitPrefix,
    renderMessageChipsHtml,
    renderPillHtml,
    buildMenuItems,
    shortIdDisplay,
  };
})();
