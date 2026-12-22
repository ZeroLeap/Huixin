/* 彗心 v05 · 任务线程里的消息渲染：用户消息、接力分隔、团队步骤头、智能体回复（思考 / 计划 / 过程 / 审批 / 正文 / 变更 / 错误）。
   只生成 HTML 字符串；展开状态记在 ui 表里，由线程视图在重绘时传入。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const messageUi = new Map();
  function uiFor(sessionId) {
    if (!sessionId) return {};
    if (!messageUi.has(sessionId)) messageUi.set(sessionId, {});
    return messageUi.get(sessionId);
  }

  /* ---------- 基础 ---------- */
  const MD_KNOWN_OPT_KEYS = new Set(['proposalScope', 'fileScope', 'mentionSpace', 'cls', 'breaks', 'paths', 'proposals']);
  const fileScopeKeyCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function fileScopeCacheKey(fs) {
    if (!fs || typeof fs !== 'object') return '';
    const paths = Array.isArray(fs.paths) ? fs.paths : [];
    const proj = fs.project || '';
    const comp = fs.complete === false ? '0' : '1';
    if (fileScopeKeyCache) {
      const hit = fileScopeKeyCache.get(fs);
      if (hit && hit.proj === proj && hit.comp === comp && hit.len === paths.length
        && (paths.length === 0 || (hit.first === paths[0] && hit.last === paths[paths.length - 1]))) {
        return hit.sig;
      }
    }
    const sig = proj + '\x01' + comp + '\x01' + paths.join('\x02');
    if (fileScopeKeyCache) {
      fileScopeKeyCache.set(fs, { proj, comp, len: paths.length, first: paths[0], last: paths[paths.length - 1], sig });
    }
    return sig;
  }
  function mentionSpaceCacheKey(space) {
    if (!space || typeof space !== 'object') return '';
    let out = (space.id || '') + ':' + (space.color || '');
    const members = space.members;
    if (Array.isArray(members)) {
      for (let i = 0; i < members.length; i++) {
        const x = members[i];
        if (x) out += ',' + (x.id || '') + ':' + (x.name || '') + ':' + (x.color || '');
      }
    }
    return out;
  }
  function mdOptsCacheKey(opts) {
    if (!opts) return '';
    const keys = Object.keys(opts);
    for (let i = 0; i < keys.length; i++) {
      if (!MD_KNOWN_OPT_KEYS.has(keys[i])) return null;
    }
    const uiMode = (M && M.settings && M.settings.intelligentUiMode) || 'auto';
    return (opts.cls || '') + '\x01' +
      (opts.breaks === false ? '0' : '1') + '\x01' +
      (opts.paths === false ? '0' : '1') + '\x01' +
      (opts.proposals === false ? '0' : '1') + '\x01' +
      (opts.proposalScope || '') + '\x01' +
      uiMode + '\x01' +
      fileScopeCacheKey(opts.fileScope) + '\x01' +
      mentionSpaceCacheKey(opts.mentionSpace);
  }
  const mdHtmlCache = new Map();
  const MD_HTML_CACHE_MAX = 24;
  function md(text, opts) {
    const raw = text || '';
    const mdApi = MH.md;
    if (!mdApi || typeof mdApi.render !== 'function') return '<div class="md">' + MH.rich(raw) + '</div>';
    const renderFn = mdApi.render;
    if (typeof text === 'string' && text.length >= 96 && text.indexOf('mh-team') < 0) {
      const oKey = mdOptsCacheKey(opts);
      if (oKey !== null) {
        const entry = mdHtmlCache.get(text);
        if (entry && entry.renderFn === renderFn) {
          if (entry.oKey === oKey) {
            mdHtmlCache.delete(text);
            mdHtmlCache.set(text, entry);
            return entry.html;
          }
          if (entry.alt && entry.alt.oKey === oKey) {
            mdHtmlCache.delete(text);
            mdHtmlCache.set(text, entry);
            return entry.alt.html;
          }
        }
        const html = renderFn.call(mdApi, raw, opts);
        const next = (entry && entry.renderFn === renderFn)
          ? { renderFn, oKey, html, alt: { oKey: entry.oKey, html: entry.html } }
          : { renderFn, oKey, html, alt: null };
        mdHtmlCache.delete(text);
        mdHtmlCache.set(text, next);
        if (mdHtmlCache.size > MD_HTML_CACHE_MAX) mdHtmlCache.delete(mdHtmlCache.keys().next().value);
        return html;
      }
    }
    return renderFn.call(mdApi, raw, opts);
  }
  const isRun = (st) => st === 'running' || st === 'in_progress' || st === 'pending' || st === 'inProgress';
  const isFail = (st) => st === 'failed' || st === 'error' || st === 'declined' || st === 'rejected';
  function modelLabel(engine, id, sourceId) {
    if (!id) return '';
    const m = M.modelInfo(engine, id, sourceId);
    return (m && (m.name || m.model)) || id;
  }
  function taskOf(m) { return m && m.taskId ? M.task(m.taskId) : null; }
  // A group lane reserves its parent message before the scheduler starts the task.
  // Task and session SSE snapshots can arrive in either order.
  function replyStatus(m, session, task) {
    if (m.status !== 'streaming' && m.status !== 'stopping') return m.status;
    const state = task && task.status;
    if (state === 'cancelled' || state === 'stopped') return 'interrupted';
    if (ENDED.has(state) || state === 'paused') return state;
    if (m.finishedAt || task?.finishedAt) return 'unconfirmed';
    const group = session && session.groupChat;
    if (!state && (session?.busy === false || (group?.roundId && m.groupTurn?.roundId
      && (group.roundId !== m.groupTurn.roundId || group.status && group.status !== 'active')))) return 'unconfirmed';
    if (m.laneSessionId && m.laneMessageId === null) return state === 'queued' ? 'queued' : 'awaiting-lane';
    return state === 'stopping' ? 'stopping' : m.status;
  }
  function replyText(m) {
    const ex = m.execution || {};
    const value = Object.prototype.hasOwnProperty.call(ex, 'finalText') ? ex.finalText
      : Object.prototype.hasOwnProperty.call(ex, 'partialText') ? ex.partialText
        : Object.prototype.hasOwnProperty.call(m, 'finalText') ? m.finalText : m.text;
    return typeof value === 'string' ? value : '';
  }
  function durationOf(m) {
    if (m.status === 'queued' || m.status === 'awaiting-lane' || m.status === 'unconfirmed') return null;
    const t = taskOf(m);
    // Legacy unlinked rows used their insertion time as startedAt; a task that
    // ended in the queue has no measured execution duration.
    const unlinked = m.laneSessionId && m.laneMessageId === null;
    const startIso = unlinked
      ? (t ? t.startedAt : m.startedAt !== m.createdAt && m.startedAt)
      : (t && t.startedAt) || m.startedAt || m.createdAt;
    if (!startIso) return null;
    const startMs = new Date(startIso).getTime();
    if (!isFinite(startMs)) return null;
    const endIso = (t && t.finishedAt) || m.finishedAt;
    const endMs = endIso ? new Date(endIso).getTime() : (m.status === 'streaming' || m.status === 'stopping' ? Date.now() : null);
    return endMs != null && isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
  }
  function normalizeWinPath(value) {
    let s = String(value || '').replace(/^file:\/\//i, '').replace(/\\/g, '/');
    if (/^\/[a-z]:\//i.test(s)) s = s.slice(1);
    return s;
  }
  function relPath(p, session) {
    const root = session && session.project ? normalizeWinPath(session.project).replace(/\/+$/, '') : '';
    let s = normalizeWinPath(p);
    // A common string prefix is not a directory boundary (project vs project2).
    if (root && s.toLowerCase().startsWith(root.toLowerCase() + '/')) s = s.slice(root.length + 1);
    return s;
  }
  const messageProject = m => m.project || m.nativeRun && m.nativeRun.project || null;
  // Filename labels may reuse only this message's structured, confirmed paths.
  // This is UI evidence, not file authorization; the owner-bound reader still
  // enforces its own project, symlink and private-file checks.
  const fileScopeMsgCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function messageFileScope(message, session) {
    const m = message || {}, s = session || {};
    const ex = m.execution || {};
    const list = Array.isArray(ex.items) && ex.items.length ? ex.items : Array.isArray(m.tools) ? m.tools : [];
    const source = messageProject(m) || '';
    const nr = m.nativeRun || null;
    if (fileScopeMsgCache && list.length > 0) {
      const cached = fileScopeMsgCache.get(list);
      if (cached && cached.sid === s.id && cached.sProject === s.project && cached.source === source
        && cached.ownerSid === m.ownerSessionId && cached.taskId === m.taskId
        && cached.nrProject === (nr && nr.project) && cached.nrOwner === (nr && nr.ownerSessionId)
        && cached.len === list.length) {
        let same = true;
        const cap = Math.min(list.length, 1024);
        for (let i = 0; i < cap; i++) {
          const it = list[i];
          if (it !== cached.refs[i] || (it && (it.status !== cached.statuses[i] || it.error !== cached.errors[i]
            || it.project !== cached.projects[i] || it.ownerSessionId !== cached.owners[i]
            || it.cwd !== cached.cwds[i] || !!it.isDirectory !== cached.dirs[i]
            || (it.files ? it.files.length : 0) !== cached.fLens[i]
            || (it.diffs ? it.diffs.length : 0) !== cached.dLens[i]
            || (it.reads ? it.reads.length : 0) !== cached.rLens[i]
            || (it.locations ? it.locations.length : 0) !== cached.lLens[i]))) {
            same = false;
            break;
          }
        }
        if (same) return cached.scope;
      }
    }
    const projectPath = value => {
      if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return '';
      let p = value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1').replace(/\/+$/, '');
      if (/^[a-z]:$/i.test(p)) p += '/';
      if (!p && value.startsWith('/')) p = '/';
      return /^(?:[a-z]:\/|\/)/i.test(p) && !p.split('/').some(part => part === '.' || part === '..') ? p : '';
    };
    const project = projectPath(source), ownerProject = projectPath(s.project);
    const scope = { project, paths: [], complete: true };
    const windows = /^[a-z]:\/|^\/\//i.test(project);
    const key = value => windows ? value.toLowerCase() : value;
    if (!project || !s.id || !ownerProject || key(project) !== key(ownerProject)
      || m.ownerSessionId && m.ownerSessionId !== s.id
      || m.nativeRun && m.nativeRun.ownerSessionId && m.nativeRun.ownerSessionId !== s.id
      || m.project && m.nativeRun && m.nativeRun.project && key(projectPath(m.nativeRun.project)) !== key(project)) {
      scope.complete = false; return scope;
    }
    const privatePart = part => /^(?:\.git|\.svn|\.hg|\.mh-local-app|\.artifacts|\.codex|\.claude|\.grok|\.kimi|\.ssh|\.aws|\.azure|\.kube|\.gnupg|\.config|\.npm)$/i.test(part)
      || /^\.env(?:\.|$)/i.test(part) || /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|\.pypirc|auth\.(?:json|toml)|credentials?(?:\.[^.]+)?|secrets?(?:\.[^.]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(part)
      || /\.(?:pem|key|p12|pfx|keystore)$/i.test(part);
    if (privatePart(project.split('/').pop() || '')) { scope.complete = false; return scope; }
    const pathInProject = value => {
      if (typeof value !== 'string' || !value || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) return '';
      let p = value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1');
      if (/^(?:[a-z]:\/|\/)/i.test(p)) {
        const prefix = project === '/' ? '/' : project.replace(/\/+$/, '') + '/';
        if (!key(p).startsWith(key(prefix))) return '';
        p = project === '/' ? p.slice(1) : relPath(p, { project });
      }
      if (!p || /[:]/.test(p) || p.startsWith('/')) return '';
      const parts = p.split('/').filter(part => part && part !== '.');
      if (!parts.length || parts.some(part => part === '..' || /[. ]$/.test(part) || privatePart(part))) return '';
      return parts.join('/');
    };
    const successful = value => ['completed', 'done', 'success', 'succeeded', 'applied'].includes(String(value || '').toLowerCase());
    const seen = new Set(); let records = 0, stopped = false;
    if (list.length > 1024) scope.complete = false;
    const conflicts = value => !!(value.ownerSessionId && value.ownerSessionId !== s.id
      || m.taskId && value.taskId && value.taskId !== m.taskId || value.project && key(projectPath(value.project)) !== key(project));
    const directory = value => value.isDirectory === true || ['directory', 'dir'].includes(value.type) || ['directory', 'dir'].includes(value.kind);
    const add = (raw, requireStatus, item) => {
      if (++records > 4096) { scope.complete = false; stopped = true; return; }
      if (raw && conflicts(raw)) { scope.complete = false; return; }
      if (!raw || raw.error || raw.isError || requireStatus && !successful(raw.status)
        || raw.status != null && !successful(raw.status) || raw.changeState && raw.changeState !== 'confirmed' || directory(raw)) return;
      const value = typeof raw === 'string' ? raw : raw.path;
      if (typeof value === 'string' && !/^(?:[a-z]:[\\/]|[\\/])/i.test(value) && item.cwd && key(projectPath(item.cwd)) !== key(project)) {
        scope.complete = false; return;
      }
      const p = pathInProject(value);
      if (!p || seen.has(key(p))) return;
      if (seen.size >= 512) { scope.complete = false; stopped = true; return; }
      seen.add(key(p)); scope.paths.push(p);
    };
    const cap = Math.min(list.length, 1024);
    for (let idx = 0; idx < cap; idx++) {
      const item = list[idx];
      if (!item) continue;
      if (conflicts(item)) { scope.complete = false; continue; }
      if (directory(item) || [item.name, item.tool, item.type, item.kind].includes('mh_list_directory')) continue;
      const batch = !!item.readBatch || item.name === 'mh_read_files' || item.type === 'mh_read_files' || item.tool === 'mh_read_files';
      if (batch) {
        const reads = Array.isArray(item.reads) ? item.reads : [];
        if (Number.isSafeInteger(item.readBatch && item.readBatch.requested) && item.readBatch.requested > reads.length) scope.complete = false;
        for (const read of reads) { add(read, true, item); if (stopped) break; }
      } else if (successful(item.status) && !item.error && !item.isError) {
        for (const field of ['locations', 'reads', 'files', 'diffs']) {
          if (item[field] != null && !Array.isArray(item[field])) { scope.complete = false; continue; }
          for (const raw of item[field] || []) { add(raw, false, item); if (stopped) break; }
          if (stopped) break;
        }
      }
      if (stopped) break;
    }
    if (fileScopeMsgCache && list.length > 0) {
      const refs = new Array(cap), statuses = new Array(cap), errors = new Array(cap);
      const projects = new Array(cap), owners = new Array(cap), cwds = new Array(cap), dirs = new Array(cap);
      const fLens = new Int32Array(cap), dLens = new Int32Array(cap), rLens = new Int32Array(cap), lLens = new Int32Array(cap);
      for (let i = 0; i < cap; i++) {
        const it = list[i];
        refs[i] = it;
        if (it) {
          statuses[i] = it.status; errors[i] = it.error;
          projects[i] = it.project; owners[i] = it.ownerSessionId; cwds[i] = it.cwd; dirs[i] = !!it.isDirectory;
          fLens[i] = it.files ? it.files.length : 0;
          dLens[i] = it.diffs ? it.diffs.length : 0;
          rLens[i] = it.reads ? it.reads.length : 0;
          lLens[i] = it.locations ? it.locations.length : 0;
        }
      }
      fileScopeMsgCache.set(list, {
        sid: s.id, sProject: s.project, source, ownerSid: m.ownerSessionId, taskId: m.taskId,
        nrProject: nr && nr.project, nrOwner: nr && nr.ownerSessionId,
        len: list.length, refs, statuses, errors, projects, owners, cwds, dirs, fLens, dLens, rLens, lLens, scope
      });
    }
    return scope;
  }
  /** 状态符号块（icons.js 没加载时退回空，纯内存测试里也能渲染） */
  const sym = (kind, size, iconName) => (MH.sym ? MH.sym(kind, size, iconName) : '');

  /* ---------- 过渡：整块重绘时让正在进行的过渡接着播完，不从头重播，也不在打开任务时给旧消息补播 ----------
     消息块有任何变化都会整块重绘（view-thread.js 的 patch），所以「状态刚变」记在这里：track(key, 值) 记下每条回复的阶段、
     每个展开块的开合、每个计划步骤和过程条目的状态。值真的变了才盖时间戳，之后 SETTLE 毫秒内的重绘都带上 --t（负的已过去毫秒数），
     CSS 拿它做 animation-delay，动画在新元素上从断点接着播。第一次见到的状态（打开任务、翻历史）没有「上一次」，不播过渡。 */
  const SETTLE = 700;
  const seen = new Map();
  function track(key, value) {
    const r = seen.get(key);
    if (!r) {
      seen.set(key, { v: value, at: -Infinity, from: undefined });
      if (seen.size > 4000) seen.delete(seen.keys().next().value);
      return { ms: Infinity, from: undefined };
    }
    if (r.v !== value) { r.from = r.v; r.v = value; r.at = Date.now(); }
    return { ms: Date.now() - r.at, from: r.from };
  }
  const tVar = (ms) => '--t:-' + Math.max(0, Math.round(ms)) + 'ms';
  /** 循环动画（转圈、流光、光环、光标）对齐到同一个时钟：流式输出时这条回复每来一段字就整块重绘，
      不对齐的话转圈和流光每次都从头开始，看起来一抽一抽的。thread.css 用这几个变量做 animation-delay。
      周期和 tokens.css 的 --dur-spin / --dur-sheen / --dur-halo 一致，改那边的值时这里一起改 */
  const CLOCK = { spin: 900, sheen: 2400, halo: 1800, caret: 1100 };
  function clockVars() {
    const now = Date.now();
    return Object.keys(CLOCK).map((k) => '--sync-' + k + ':-' + (now % CLOCK[k]) + 'ms').join(';');
  }
  const tStyle = (ms) => ' style="' + tVar(ms) + '"';

  /** 回复现在处在哪个阶段：wait 还没有任何可见内容；live 有内容在输出；stop 正在停止；end 已结束 */
  function phaseOf(m, visible) {
    if (m.status === 'stopping') return 'stop';
    if (m.status === 'streaming') return visible ? 'live' : 'wait';
    return 'end';
  }
  const LIVE_LABEL = { stop: '正在停止' };
  /** 从这一轮开始到现在的毫秒数（等待计时和延迟淡入用；拿不到开始时间按 0） */
  function sinceStart(m, t) {
    const t0 = toDate(m.startedAt || (t && t.startedAt) || m.createdAt);
    const ms = t0 ? Date.now() - t0.getTime() : 0;
    return ms > 0 && ms < 864e5 ? ms : 0;
  }
  /** 空内容不显示等待标签或倒计时；停止时保留真实的「正在停止」。
      阶段切换时旧的一层淡出、新的一层淡入，两层叠在同一格里（交叉淡入，不跳）。
      不画状态条、不在正文里放占位（2026-10-25 安静启动约定）；秒数是纯 CSS 计数，不靠定时器重绘。 */
  function liveHtml(m, t, ph) {
    const swapping = ph.ms < SETTLE && ph.from != null;
    const layer = (k, cls) => '<span class="am-live-layer' + cls + '"><span class="am-live-text shimmer">' + LIVE_LABEL[k] + '</span></span>';
    let html = '';
    if (swapping && LIVE_LABEL[ph.from] && ph.from !== ph.now) html += layer(ph.from, ' is-out');
    if (LIVE_LABEL[ph.now]) html += layer(ph.now, swapping && LIVE_LABEL[ph.from] ? ' is-in' : '');
    if (!html) return '';
    const first = !(swapping && LIVE_LABEL[ph.from]);
    return '<span class="am-live' + (first ? ' is-first' : '') + (ph.now === 'stop' ? ' is-stop' : '') + '"' + (LIVE_LABEL[ph.now] ? ' role="status"' : ' aria-hidden="true"') +
      ' style="' + tVar(swapping ? ph.ms : 0) + ';--e:-' + Math.round(ph.now === 'wait' ? sinceStart(m, t) : 2000) + 'ms">' + html + '</span>';
  }
  /** 展开块（思考、计划、过程、单个过程条目）：开合时内容用 grid-template-rows 在 0fr 和 1fr 之间过渡；
      收起（包括回复结束后自动收起）时内容先留着收拢，下一次重绘再拿掉。inner 是函数，一直收着的块不生成内容 */
  const FOLD_MS = 460;
  const THOUGHT_TAIL_MAX_CHARS = 480;
  const THOUGHT_TAIL_MAX_LINES = 6;
  const TOOL_TAIL_LIMIT = 5;

  function sliceThoughtTail(raw) {
    const text = String(raw || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return { trimmed: false, text: '', omittedLines: 0, omittedChars: 0 };
    const lines = text.split('\n');
    const nonEmptyCount = lines.filter((l) => l.trim()).length;
    if (text.length <= THOUGHT_TAIL_MAX_CHARS && nonEmptyCount <= THOUGHT_TAIL_MAX_LINES && lines.length <= THOUGHT_TAIL_MAX_LINES + 2) {
      return { trimmed: false, text, omittedLines: 0, omittedChars: 0 };
    }
    const kept = [];
    let chars = 0;
    let nonEmptyKept = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      const isBlank = !line.trim();
      if (!isBlank && nonEmptyKept >= THOUGHT_TAIL_MAX_LINES) break;
      if (nonEmptyKept >= 2 && chars + line.length + 1 > THOUGHT_TAIL_MAX_CHARS) break;
      kept.unshift(line);
      chars += line.length + 1;
      if (!isBlank) nonEmptyKept++;
    }
    while (kept.length && !kept[0].trim()) kept.shift();
    let tail = kept.join('\n').trim();
    if (!tail) tail = text.slice(-THOUGHT_TAIL_MAX_CHARS);
    if (tail.length > THOUGHT_TAIL_MAX_CHARS + 160) {
      let cut = tail.slice(-THOUGHT_TAIL_MAX_CHARS);
      const sp = cut.search(/[\s，。；、,.;]/);
      if (sp > 0 && sp < 80) cut = cut.slice(sp + 1);
      tail = '… ' + cut.trimStart();
    }
    const fenceCount = (tail.match(/(^|\n)[ \t]*```/g) || []).length;
    if (fenceCount % 2 === 1) tail = '```\n' + tail;
    const omittedChars = Math.max(0, text.length - tail.length);
    const omittedLines = Math.max(0, nonEmptyCount - tail.split('\n').filter((l) => l.trim()).length);
    if (omittedChars < 40 && omittedLines < 2) {
      return { trimmed: false, text, omittedLines: 0, omittedChars: 0 };
    }
    return { trimmed: true, text: tail, omittedLines, omittedChars };
  }

  function thoughtBodyHtml(text, key, ui, opts) {
    const o = opts || {};
    const tail = sliceThoughtTail(text);
    const fullKey = key + ':full';
    const expanded = !!ui[fullKey];
    const noticeHtml = o.noticeHtml || '';
    if (!tail.trimmed) {
      return '<div class="am-thought-body">' + noticeHtml + md(text, { proposalScope: o.proposalScope, fileScope: o.fileScope }) + '</div>';
    }
    const omittedHint = tail.omittedLines >= 2
      ? '已自动收起较早思考（略去约 ' + tail.omittedLines + ' 行），仅显示最新部分'
      : '已自动收起较早思考（略去约 ' + tail.omittedChars + ' 字），仅显示最新部分';
    if (!expanded) {
      return '<div class="am-thought-body is-tail">' + noticeHtml +
        '<button class="am-tail-toggle" type="button" data-action="th-toggle" data-key="' + esc(fullKey) + '" aria-expanded="false">' +
        '<span class="am-tail-note">' + esc(omittedHint) + '</span>' +
        '<span class="am-tail-act">展开完整思考' + MH.icon('chevron-down', 'am-tail-ic') + '</span></button>' +
        '<div class="am-thought-tail">' + md(tail.text, { proposalScope: o.proposalScope, fileScope: o.fileScope }) + '</div></div>';
    }
    const toggleBtn = (cls) => '<button class="am-tail-toggle is-expanded' + (cls ? ' ' + cls : '') + '" type="button" data-action="th-toggle" data-key="' + esc(fullKey) + '" aria-expanded="true">' +
      '<span class="am-tail-note">已展开完整思考过程</span>' +
      '<span class="am-tail-act">只看最新部分' + MH.icon('chevron-up', 'am-tail-ic') + '</span></button>';
    return '<div class="am-thought-body is-expanded">' + noticeHtml +
      toggleBtn('') +
      md(text, { proposalScope: o.proposalScope, fileScope: o.fileScope }) +
      (String(text || '').length > 900 ? toggleBtn('is-bottom') : '') + '</div>';
  }

  function processListHtml(entries, key, mid, ui, renderEntry, getItem) {
    const list = Array.isArray(entries) ? entries : [];
    if (list.length <= TOOL_TAIL_LIMIT) {
      return '<div class="pr-list-wrap am-timeline">' + list.map(renderEntry).join('') + '</div>';
    }
    const allKey = key + ':all';
    const expanded = !!ui[allKey];
    if (expanded) {
      const topBar = '<button class="am-tail-toggle pr-tail-toggle is-expanded" type="button" data-action="th-toggle" data-key="' + esc(allKey) + '" aria-expanded="true">' +
        '<span class="am-tail-note">已展开全部 ' + list.length + ' 项调用</span>' +
        '<span class="am-tail-act">只看最新 ' + TOOL_TAIL_LIMIT + ' 项' + MH.icon('chevron-up', 'am-tail-ic') + '</span></button>';
      const bottomBar = list.length >= 10
        ? '<button class="am-tail-toggle pr-tail-toggle is-expanded is-bottom" type="button" data-action="th-toggle" data-key="' + esc(allKey) + '" aria-expanded="true">' +
          '<span class="am-tail-note">共 ' + list.length + ' 项调用</span>' +
          '<span class="am-tail-act">收起较早调用' + MH.icon('chevron-up', 'am-tail-ic') + '</span></button>'
        : '';
      return '<div class="pr-list-wrap is-expanded am-timeline">' + topBar + list.map(renderEntry).join('') + bottomBar + '</div>';
    }
    const tailStart = Math.max(0, list.length - TOOL_TAIL_LIMIT);
    const shown = [];
    for (let idx = 0; idx < list.length; idx++) {
      const entry = list[idx];
      const item = getItem(entry);
      const itemKey = item && item.id != null ? (mid + ':it:' + item.id) : '';
      const keep = idx >= tailStart || (item && isRun(item.status)) || (itemKey && !!ui[itemKey]);
      if (keep) shown.push(entry);
    }
    const hiddenCount = list.length - shown.length;
    if (hiddenCount <= 0) {
      return '<div class="pr-list-wrap am-timeline">' + list.map(renderEntry).join('') + '</div>';
    }
    const bar = '<button class="am-tail-toggle pr-tail-toggle" type="button" data-action="th-toggle" data-key="' + esc(allKey) + '" aria-expanded="false">' +
      '<span class="am-tail-note">已自动收起较早的 ' + hiddenCount + ' 项调用，仅显示最新 ' + shown.length + ' 项</span>' +
      '<span class="am-tail-act">展开全部 ' + list.length + ' 项' + MH.icon('chevron-down', 'am-tail-ic') + '</span></button>';
    return '<div class="pr-list-wrap is-tail am-timeline">' + bar + shown.map(renderEntry).join('') + '</div>';
  }

  function foldBody(key, open, inner, cls) {
    const c = track(key + ':open', open);
    const moving = c.ms < FOLD_MS && c.from != null;
    let body = '';
    if (open) body = moving ? '<div class="am-fold-body is-opening"' + tStyle(c.ms) + '><div class="am-fold-inner">' + inner() + '</div></div>' : inner();
    else if (moving) body = '<div class="am-fold-body is-closing" aria-hidden="true" inert' + tStyle(c.ms) + '><div class="am-fold-inner">' + inner() + '</div></div>';
    return { body, moving, cls: moving ? (open ? ' is-unfolding' : ' is-folding') : '' };
  }
  const STEP_STATE = { completed: '已完成', running: '进行中', queued: '排队中', failed: '失败', paused: '已暂停', skipped: '已跳过', pending: '等待中', cancelled: '已取消', interrupted: '已中断' };

  /* ---------- 时间：默认不显示，悬停或聚焦一条消息时出现在它的操作行里 ---------- */
  const pad2 = (n) => String(n).padStart(2, '0');
  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function toDate(iso) { if (!iso) return null; const d = new Date(iso); return isFinite(d.getTime()) ? d : null; }
  const isoDatePartsCache = new Map();
  function datePartsOf(iso) {
    if (!iso) return null;
    if (typeof iso === 'string') {
      const hit = isoDatePartsCache.get(iso);
      if (hit !== undefined) return hit;
      const d = toDate(iso);
      const parts = d ? { y: d.getFullYear(), m: d.getMonth() + 1, day: d.getDate(), dow: d.getDay(), key: d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate() } : null;
      if (isoDatePartsCache.size >= 512) isoDatePartsCache.delete(isoDatePartsCache.keys().next().value);
      isoDatePartsCache.set(iso, parts);
      return parts;
    }
    const d = toDate(iso);
    return d ? { y: d.getFullYear(), m: d.getMonth() + 1, day: d.getDate(), dow: d.getDay(), key: d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate() } : null;
  }
  let dayBoundsAt = 0, todayKeyStr = '', yestKeyStr = '', todayYear = 0;
  function refreshDayBounds() {
    const nowMs = Date.now();
    if (nowMs < dayBoundsAt && todayKeyStr) return;
    const now = new Date(nowMs);
    todayYear = now.getFullYear();
    todayKeyStr = todayYear + '-' + (now.getMonth() + 1) + '-' + now.getDate();
    const yest = new Date(nowMs - 864e5);
    yestKeyStr = yest.getFullYear() + '-' + (yest.getMonth() + 1) + '-' + yest.getDate();
    dayBoundsAt = nowMs + 30000;
  }
  /** 本地日期键（跨天分隔用） */
  function dayKey(iso) { const p = datePartsOf(iso); return p ? p.key : ''; }
  /** 今天、昨天、10月12日（不是今年的带年份；withWeek 时带星期） */
  function dayLabel(iso, withWeek) {
    const p = datePartsOf(iso);
    if (!p) return '';
    refreshDayBounds();
    if (p.key === todayKeyStr) return '今天';
    if (p.key === yestKeyStr) return '昨天';
    return (p.y !== todayYear ? p.y + '年' : '') + p.m + '月' + p.day + '日' + (withWeek ? ' ' + WEEK[p.dow] : '');
  }
  /** 「今天 08:10」 */
  function whenLabel(iso) { const d = toDate(iso); return d ? dayLabel(iso) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) : ''; }
  const clock = (iso) => { const d = toDate(iso); return d ? pad2(d.getHours()) + ':' + pad2(d.getMinutes()) : ''; };
  /** 回复的时间：结束的写完成时间（提示里有开始和结束），进行中的写开始时间 */
  function replyWhen(m, t) {
    const start = m.startedAt || (t && t.startedAt) || m.createdAt;
    const end = m.finishedAt || (t && t.finishedAt);
    const at = end || start;
    if (!at) return '';
    const tip = start && end ? '开始 ' + whenLabel(start) + ' · 完成 ' + clock(end) : whenLabel(at);
    return '<span class="am-when" data-tip="' + esc(tip) + '">' + esc(whenLabel(at)) + '</span>';
  }

  /** 一段回复的结论摘要（并行小组的成员卡片用）：取第一段正文；第一段只是引出列表或表格（以冒号结尾）时取最后一段 */
  function summaryOf(text) {
    const paras = String(text || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
      .filter((p) => !/^(#{1,6}\s|```|\||[-*]\s*$|>)/.test(p) && !/^\s*[-*+]\s|^\s*\d+\.\s/.test(p));
    const clean = (p) => p.replace(/\n+/g, ' ').replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
    if (!paras.length) return clean(String(text || '').split('\n').find((l) => l.trim() && !/^#{1,6}\s/.test(l)) || '');
    const first = clean(paras[0]);
    return /[：:]$/.test(first) && paras.length > 1 ? clean(paras[paras.length - 1]) : first;
  }

  /* ---------- 过程条目 ---------- */
  function isInternalSwarmMetaPath(p) {
    const norm = String(p || '').replace(/\\/g, '/').toLowerCase();
    return norm.includes('/.gemini/antigravity') && /\/\.system_generated\/swarm\/(?:plan|members|swarm)\.json$/.test(norm);
  }
  function filesOf(it) {
    const list = [];
    (it.files || []).forEach((f) => { if (!isInternalSwarmMetaPath(f && (f.movePath || f.path))) list.push({ path: f.path, diff: f.diff, kind: f.kind, movePath: f.movePath }); });
    (it.diffs || []).forEach((d) => { if (!isInternalSwarmMetaPath(d && d.path) && !list.some((x) => x.path === d.path)) list.push({ path: d.path, oldText: d.oldText, newText: d.newText }); });
    if (!list.length && (it.type === 'write' || it.kind === 'write' || it.title === 'mh_write_file')) {
      const m = /^Wrote\s+(.+)$/i.exec(String(it.output || it.detail || '').trim());
      if (m && m[1] && !isInternalSwarmMetaPath(m[1].trim())) list.push({ path: m[1].trim(), kind: 'update', diff: '' });
    }
    return list;
  }
  /** One file fact collection shared by the reply card and the existing panel.
   * A successful tool can confirm a write without supplying a patch. A start or
   * failure only records an attempt. Complete snapshots override tool intent. */
  function fileFacts(message, session, options) {
    const m = message || {}, currentSession = session || {}, project = messageProject(m), s = project ? { ...currentSession, project } : currentSession, opts = options || {}, ex = m.execution || {};
    const task = taskOf(m), capture = m.artifactCapture || (task && task.artifactCapture);
    const complete = opts.snapshotComplete === true || !!(capture && capture.basis === 'turn-workspace-snapshot' && capture.baselineStatus === 'complete' && capture.truncated !== true);
    const files = new Map(), attempts = new Map(), key = p => String(p).replace(/\\/g, '/').toLowerCase();
    const make = (raw, confirmation, note) => {
      const p = relPath(raw.movePath || raw.path || raw.relPath || '', s);
      if (!p) return null;
      let parsed = [];
      try { parsed = parseOne({ ...raw, path: p }, s); } catch (_) { /* A path without a usable patch is still a file fact. */ }
      const patch = parsed[0] || {};
      const status = raw.status || (/add|create/.test(raw.kind || '') ? 'added' : /delete|remove/.test(raw.kind || '') ? 'deleted' : raw.movePath ? 'renamed' : 'modified');
      return { ...raw, ...patch, path: p, status, confirmation, ownerSessionId: s.id || null, project: s.project || null,
        source: raw.source || (raw.artifactId || raw.art ? 'artifact' : 'workspace'), revision: raw.revision || (raw.artifactId || raw.art && raw.art.id) || s.rev || null,
        artifactId: raw.artifactId || raw.art && raw.art.id || null, adds: raw.adds != null ? raw.adds : patch.adds || 0, dels: raw.dels != null ? raw.dels : patch.dels || 0,
        hunks: raw.hunks || patch.hunks || [], note: note || raw.note || (!parsed.length ? '已确认文件改动，未提供可显示的差异' : '') };
    };
    const list = (ex.items && ex.items.length ? ex.items : legacyItems(m)) || [];
    list.forEach(it => {
      const status = String(it.status || '').toLowerCase();
      const success = ['completed', 'done', 'success', 'succeeded', 'applied'].includes(status) && !it.error;
      const failed = ['failed', 'error', 'rejected', 'declined', 'cancelled', 'interrupted'].includes(status) || !!it.error;
      filesOf(it).forEach(raw => {
        const confirmation = success ? 'confirmed' : failed || isRun(it.status) ? 'attempted' : 'unknown';
        const f = make(raw, confirmation, success ? '' : failed ? '写入尝试失败，未确认文件改动' : isRun(it.status) ? '写入仍在执行，尚未确认改动' : '执行结果不明，文件改动待确认');
        if (!f) return;
        (success ? files : attempts).set(key(f.path), f);
      });
    });
    if (!files.size && ex.turnDiff && m.status === 'completed') {
      parseFiles([{ path: '', diff: ex.turnDiff }], s).forEach(raw => { const f = make(raw, 'confirmed', ''); if (f) files.set(key(f.path), f); });
    }
    if (Array.isArray(opts.snapshotFiles)) {
      const prior = [...files.values()]; files.clear();
      opts.snapshotFiles.forEach(raw => { const f = make({ ...raw, source: 'artifact' }, 'confirmed', raw.note || ''); if (f) files.set(key(f.path), f); });
      if (complete) prior.forEach(f => { if (!files.has(key(f.path))) attempts.set(key(f.path), { ...f, confirmation: 'attempted', note: '完整快照未确认该路径有净改动' }); });
      else prior.forEach(f => { if (!files.has(key(f.path))) files.set(key(f.path), f); });
    } else if (complete && Array.isArray(capture && capture.ids) && capture.ids.length === 0) {
      files.forEach(f => attempts.set(key(f.path), { ...f, confirmation: 'attempted', note: '完整快照确认没有净改动' })); files.clear();
    }
    return { files: [...files.values()], attempts: [...attempts.values()] };
  }
  function fileOwnerAttrs(session, options) {
    const s = session || {}, o = options || {};
    return ' data-file-owner="' + esc(s.id || '') + '" data-file-project="' + esc(s.project || '') + '" data-file-source="' + esc(o.source || 'workspace') + '"' +
      ' data-file-revision="' + esc(o.revision || s.rev || '') + '"' +
      (o.nativeSourceId ? ' data-file-native-source="' + esc(o.nativeSourceId) + '" data-file-native-revision="' + esc(o.nativeSourceRevision || '') + '" data-file-native-id="' + esc(o.nativeId || '') + '"' : '');
  }
  function shownFileFacts(message, session) {
    const loaded = session && MH.panel && MH.panel.turnFileFacts && MH.panel.turnFileFacts(session.id, message.id);
    return loaded && Array.isArray(loaded.files) && Array.isArray(loaded.attempts) ? loaded : fileFacts(message, session);
  }
  function formatCompactBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }
  function parseLoadedImageNote(rawText) {
    const s = String(rawText || '').trim();
    const m = /^\[已加载图片文件\s+([^\s()[\]]+)(?:\s*\(([^)]*)\))?\]$/.exec(s);
    if (!m) return null;
    const imgPath = m[1];
    const meta = m[2] || '';
    const mimeMatch = /(image\/[a-z0-9.+-]+)/i.exec(meta);
    const dimMatch = /(\d+)\s*[x×]\s*(\d+)/i.exec(meta);
    const byteMatch = /(\d+)\s*字节/.exec(meta);
    const shaMatch = /sha256=([a-f0-9]{12,64})/i.exec(meta);
    const extFmt = (MH.fileMeta ? MH.fileMeta(imgPath).ext : '') || (mimeMatch ? mimeMatch[1].split('/')[1].toUpperCase() : 'IMG');
    return {
      path: imgPath,
      format: extFmt === 'JPEG' ? 'JPG' : extFmt,
      dims: dimMatch ? (dimMatch[1] + ' × ' + dimMatch[2]) : '',
      sizeLabel: byteMatch ? formatCompactBytes(Number(byteMatch[1])) : '',
      sha256: shaMatch ? shaMatch[1] : ''
    };
  }
  function formatShortSec(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 1000) return '';
    const sec = Math.max(1, Math.round(n / 1000));
    if (sec < 60) return sec + 's';
    const mins = Math.floor(sec / 60), rem = sec % 60;
    return mins + 'm' + (rem ? ' ' + rem + 's' : '');
  }
  function itemDurationMs(it) {
    if (!it || typeof it !== 'object') return null;
    if (it.durationMs != null && Number.isFinite(Number(it.durationMs)) && Number(it.durationMs) >= 0) return Number(it.durationMs);
    if (it.startedAt && it.finishedAt) {
      const a = Date.parse(it.startedAt), b = Date.parse(it.finishedAt);
      if (Number.isFinite(a) && Number.isFinite(b) && b >= a) return b - a;
    }
    return null;
  }
  const BROWSER_OP_LABELS = {
    navigate: '打开网页', back: '后退', forward: '前进', reload: '刷新网页',
    snapshot: '查看页面', screenshot: '截取页面', pick: '选取元素', viewport: '调整视口',
    click: '点击页面元素', type: '填写内容', press: '按键操作', hover: '悬停查看',
    clickat: '点击页面元素', hoverat: '悬停查看', dragat: '拖动元素',
    drag: '拖动元素', select: '选择选项', wait: '等待页面加载', scroll: '滚动浏览',
    tabs: '查看标签页', newtab: '新建标签页', switchtab: '切换标签页', closetab: '关闭标签页',
    close: '关闭浏览器', browse: '操作右栏网页'
  };
  // Native GPT tools run against a separate host. They do not establish a
  // right-panel tab, and a successful script need not have clicked anything.
  function computerUseLabel(it, compact = false) {
    if (!it?.computerUse) return '';
    if (isFail(it.status)) {
      const prefix = compact ? '' : 'Computer Use · ';
      if (it.computerUse.issue === 'desktop_unavailable') return prefix + '桌面服务未连接';
      if (it.computerUse.issue === 'browser_unavailable') return prefix + '原生浏览器未连接';
      return 'Computer Use · 调用失败';
    }
    return it.computerUse.op === 'js_reset' ? '重置 Computer Use' : 'Computer Use';
  }
  function browserToolInfo(it) {
    if (!it || typeof it !== 'object') return null;
    const t = String(it.type || it.kind || '').trim();
    const tool = String(it.tool || it.name || '').trim();
    const server = String(it.server || '').trim().toLowerCase();
    const title = String(it.title || it.summary || it.command || '').trim();
    const hasActionObj = !!(it.browserAction && typeof it.browserAction === 'object');
    const isBrowser = hasActionObj
      || server === 'mh_browser'
      || /^(?:MCP\s+Tool\s+)?mh_browse$/i.test(t) || /^(?:MCP\s+Tool\s+)?mh_browse$/i.test(tool)
      || /^(?:MCP\s+Tool\s+)?(?:mcp__mh_browser__)?browser_(?:navigate|snapshot|click|type|screenshot|close|scroll|press|hover|drag|select|wait|back|forward|reload|tabs|new_?tab|switch_?tab|close_?tab|pick|viewport)$/i.test(tool || t)
      || /^(?:(?:Run|MCP\s+Tool|Tool)\s+)?(?:(?:mh_context_evidence|mh_browser)\s*[/:.]\s*)?(?:mh_browse|mcp__mh_browser__browser_[a-z_]+|browser_(?:navigate|snapshot|click|type|screenshot|close|scroll|press|hover|drag|select|wait|back|forward|reload|tabs|new_?tab|switch_?tab|close_?tab|pick|viewport))\b/i.test(title);
    if (!isBrowser) return null;
    const rawToolId = (tool || t || title).replace(/^(?:(?:Run|MCP\s+Tool|Tool)\s+)?(?:(?:mh_context_evidence|mh_browser)\s*[/:.]\s*)?/i, '');
    const opRaw = (hasActionObj && it.browserAction.op) || (it.input && it.input.op) || (it.args && it.args.op)
      || rawToolId.replace(/^(?:mcp__mh_browser__)?browser_/i, '').replace(/^mh_/i, '').split(/[\s(:]/)[0]
      || 'browse';
    const opKey = String(opRaw).replace(/_/g, '').toLowerCase();
    const opLabel = BROWSER_OP_LABELS[opKey] || '操作右栏网页';
    const rawUrl = [
      hasActionObj && it.browserAction.url,
      it.url,
      it.browserUrl,
      it.input && it.input.url,
      it.args && it.args.url,
      (title.match(/https?:\/\/[^\s"'<>)]+/i) || [])[0],
      (String(it.detail || '').match(/https?:\/\/[^\s"'<>)]+/i) || [])[0]
    ].find(v => typeof v === 'string' && /^https?:\/\//i.test(v.trim())) || '';
    let host = '';
    if (rawUrl) {
      try { host = new URL(rawUrl.trim()).hostname.replace(/^www\./i, ''); } catch (_) {}
    }
    const progressLine = typeof it.progress === 'string'
      ? it.progress.trim().split('\n').map(l => l.trim()).filter(Boolean).pop() || ''
      : '';
    const strippedTitle = title.replace(/^(?:(?:Run|MCP\s+Tool|Tool)\s+)?(?:(?:mh_context_evidence|mh_browser)\s*[/:.]\s*)?/i, '').trim();
    const cleanTitle = strippedTitle && !/^(?:mh_browse|mh_browser|mcp__mh_browser__[a-z_]+|browser_[a-z_]+)$/i.test(strippedTitle)
      ? strippedTitle.replace(/^(?:mh_browse|mcp__mh_browser__browser_[a-z_]+|browser_[a-z_]+)\s*[:：·\-]?\s*/i, '').trim()
      : '';
    const actionLabel = (hasActionObj && it.browserAction.label) || (isRun(it.status) && progressLine) || cleanTitle || (host ? opLabel + ' · ' + host : opLabel);
    return {
      isBrowser: true,
      op: opKey,
      opLabel,
      url: rawUrl ? rawUrl.trim() : '',
      host,
      summary: String(actionLabel || opLabel).slice(0, 180)
    };
  }
  function compactShellPreview(raw) {
    let s = String(raw || '').replace(/\s+/g, ' ').trim();
    const pwsh = s.match(/^(?:"[^"]*?(?:powershell|pwsh)(?:\.exe)?"|(?:powershell|pwsh)(?:\.exe)?)\s+(?:-(?:NoProfile|NonInteractive|NoLogo|WindowStyle\s+\S+|ExecutionPolicy\s+\S+)\s+)*-(?:Command|c)\s+([\s\S]+)$/i);
    if (pwsh && pwsh[1]) {
      let inner = pwsh[1].trim();
      if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) inner = inner.slice(1, -1).trim();
      if (inner) s = inner;
    }
    return s;
  }
  const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
  const SAFE_TOOL_IMAGE_SRC_RE = /^\/api\/(?:sessions\/[a-zA-Z0-9_.-]+\/(?:file\?path=[^&#\s]+&raw=1|artifacts\/[a-zA-Z0-9_.-]+\/content)|files\/a_[a-f0-9]{16})$/;
  function viewedImageOf(it, session) {
    if (!it || typeof it !== 'object' || isFail(it.status)) return null;
    const t = String(it.type || it.kind || '');
    const title = String(it.title || it.summary || '');
    const sid = session && session.id;
    // 1) Explicit safe local preview URL on tool item (e.g., screenshot artifact)
    const directSrc = [it.imageUrl, it.previewUrl, it.preview, it.artifactUrl].find(v => typeof v === 'string' && SAFE_TOOL_IMAGE_SRC_RE.test(v));
    const imgNote = (t === 'read' || t === 'mh_read_file' || t === 'view_image' || /screenshot|image/i.test(t + ' ' + String(it.tool || '')))
      ? parseLoadedImageNote((it.texts || []).join('\n'))
      : null;
    if (directSrc) {
      const name = (imgNote && (MH.basename ? MH.basename(imgNote.path) : imgNote.path))
        || (title && !/^browser_|^mh_/.test(title) ? title : '页面截图');
      return {
        id: it.id || directSrc,
        src: directSrc,
        name: String(name).slice(0, 120),
        filePath: imgNote && canOpenProjectPath(relPath(imgNote.path, session)) ? relPath(imgNote.path, session) : '',
        meta: imgNote ? [imgNote.format, imgNote.dims, imgNote.sizeLabel].filter(Boolean).join(' · ') : '',
        live: isRun(it.status)
      };
    }
    if (!sid) return null;
    // 2) Project image read via read / mh_read_file
    if (t === 'read' || t === 'mh_read_file') {
      const locs = [];
      (it.locations || []).concat(it.reads || []).forEach(x => {
        const p = relPath(x && (x.path || x.name), session);
        if (p && !locs.includes(p)) locs.push(p);
      });
      if (locs.length > 1) return null; // multi-file read stays standard row
      const imgRel = (imgNote && relPath(imgNote.path, session))
        || locs[0]
        || (title && title !== 'mh_read_file' ? relPath(title, session) : '');
      if (!imgRel || (!imgNote && !IMAGE_EXT_RE.test(imgRel))) return null;
      if (!canOpenProjectPath(imgRel)) return null;
      const src = '/api/sessions/' + encodeURIComponent(sid) + '/file?path=' + encodeURIComponent(imgRel) + '&raw=1';
      if (!SAFE_TOOL_IMAGE_SRC_RE.test(src)) return null;
      const name = MH.basename ? MH.basename(imgRel) : imgRel;
      return {
        id: it.id || imgRel,
        src,
        name: String(name).slice(0, 120),
        filePath: imgRel,
        meta: imgNote ? [imgNote.format, imgNote.dims, imgNote.sizeLabel].filter(Boolean).join(' · ') : '',
        live: isRun(it.status)
      };
    }
    return null;
  }
  function imageStripHtml(images) {
    if (!images || !images.length) return '';
    return '<div class="pr-list-wrap is-images"><div class="pr-img-strip" role="list" aria-label="已查看的图像">' +
      images.map((img) => '<button class="pr-img-tile" type="button" role="listitem" data-action="th-preview-tool-image"' +
        ' data-src="' + esc(img.src) + '" data-name="' + esc(img.name) + '"' +
        (img.filePath ? ' data-path="' + esc(img.filePath) + '"' : '') +
        ' title="' + esc(img.name + (img.meta ? ' · ' + img.meta : '')) + '" aria-label="' + esc('查看图像：' + img.name) + '">' +
        '<img src="' + esc(img.src) + '" alt="' + esc(img.name) + '" loading="lazy" decoding="async" data-tool-image>' +
        '<span class="pr-img-fallback">' + MH.icon('image', 'ic-sm') + '<span>' + esc(img.name) + '</span></span>' +
        '<span class="pr-img-tile-cap">' + esc(img.name) + '</span></button>').join('') +
      '</div></div>';
  }
  function browserHostGlyph(host) {
    const clean = String(host || '').replace(/^www\./i, '');
    if (!clean) return MH.icon('globe', 'pr-browser-svg');
    const ch = clean.charAt(0).toUpperCase();
    return '<span class="pr-browser-host-badge" aria-hidden="true">' + esc(ch) + '</span>';
  }
  function browserActivityInlineHtml(tools, key, mid, ui, session, streaming) {
    if (!tools || !tools.length) return '';
    const latest = tools[tools.length - 1];
    const info = browserToolInfo(latest);
    if (!info) return '';
    const live = streaming && tools.some(item => isRun(item.status));
    const headLabel = live ? '正在使用浏览器' : '已使用浏览器';
    const desc = info.summary || (info.host ? info.opLabel + ' · ' + info.host : info.opLabel);
    const hasHistory = tools.length > 1;
    const open = hasHistory ? !!ui[key] : false;
    const histFold = hasHistory ? foldBody(key, open, () => processListHtml(
      tools, key, mid, ui, (it) => itemRow(it, mid, ui, session, streaming), (it) => it
    )) : { body: '', cls: '' };
    return '<div class="pr-browser-inline' + (live ? ' is-live' : '') + (open ? ' is-open' : '') + histFold.cls + '" data-key="' + esc(key) + '">' +
      '<div class="pr-browser-row">' +
      '<button class="pr-browser-btn" type="button" data-action="th-open-browser" data-mid="' + esc(mid) + '"' +
        (info.url ? ' data-url="' + esc(info.url) + '"' : '') +
        ' title="' + esc(desc + (info.url ? ' (' + info.url + ')' : '')) + '">' +
        '<span class="pr-browser-ic">' + (live ? '<span class="spinner spinner-sm" role="img" aria-label="浏览器操作中"></span>' : browserHostGlyph(info.host)) + '</span>' +
        '<span class="pr-browser-label' + (live ? ' shimmer' : '') + '">' + esc(headLabel) + '</span>' +
        '<span class="pr-browser-sep" aria-hidden="true">·</span>' +
        '<span class="pr-browser-desc">' + esc(desc) + '</span>' +
        '<span class="pr-browser-go" aria-hidden="true">右栏查看 ' + MH.icon('arrow-up-right', 'ic-xs') + '</span>' +
      '</button>' +
      (hasHistory ? '<button class="pr-browser-more" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '" data-tip="展开查看 ' + tools.length + ' 步浏览器记录">' +
        '<span>' + tools.length + ' 步</span>' + MH.icon('chevron-right', 'pr-chev') + '</button>' : '') +
      '</div>' + histFold.body + '</div>';
  }
  function isCommandItem(it) {
    const t = it && (it.type || it.kind || '');
    return t === 'commandExecution' || t === 'execute' || t === 'mh_run_command';
  }
  function toolVisualKind(it, session) {
    if (!it) return 'other';
    if (!isFail(it.status) && viewedImageOf(it, session)) return 'image';
    if (!isFail(it.status) && browserToolInfo(it)) return 'browser';
    if (isCommandItem(it)) return 'cmd';
    return 'other';
  }
  const canOpenProjectPath = (rel) => !!(rel && (!MH.isBrowsableProjectPath || MH.isBrowsableProjectPath(rel)));
  function commandLang(cmd) {
    const s = String(cmd || '');
    if (/\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b|\$_\.|\$env:|-(?:Path|Pattern|Recurse|Depth|LiteralPath|ErrorAction|NoProfile|Force|Property|Filter|Encoding)\b|\b(?:powershell|pwsh)\b/i.test(s)) {
      return 'powershell';
    }
    return 'sh';
  }
  const cmdHlCache = new Map();
  function highlightCommand(cmd) {
    const text = String(cmd || '');
    if (!text) return '';
    if (MH.md && typeof MH.md.highlight === 'function') {
      const lang = commandLang(text);
      const key = lang + '|' + text;
      if (cmdHlCache.has(key)) return cmdHlCache.get(key);
      try {
        const out = MH.md.highlight(text, lang);
        if (cmdHlCache.size >= 300) cmdHlCache.delete(cmdHlCache.keys().next().value);
        cmdHlCache.set(key, out);
        return out;
      } catch (_) {}
    }
    return esc(text);
  }
  function looksLikeShellCommand(text) {
    const s = String(text || '').trim();
    if (!s || /^[\u4e00-\u9fff]/.test(s)) return false;
    return /\s+-[A-Za-z-]|[|;&]|^(?:git|node|npm|npx|pnpm|yarn|rg|fd|python|py|pip|curl|cargo|go|docker|kubectl|bash|sh|pwsh|powershell|cmd|cd|ls|cat|grep|find|rm|mv|cp|mkdir|chmod|chown|[A-Z][a-z]+-[A-Z][A-Za-z]+)\b/.test(s);
  }
  function fileChipItemHtml(rel, line, stat) {
    const badge = MH.fileBadge ? MH.fileBadge(rel) : '';
    const label = MH.splitPathHtml ? MH.splitPathHtml(rel, line) : esc(rel + (line ? ':' + line : ''));
    const statHtml = stat && (stat.adds || stat.dels)
      ? '<span class="pr-stat"><span class="is-add">+' + stat.adds + '</span><span class="is-del">−' + stat.dels + '</span></span>'
      : '';
    if (canOpenProjectPath(rel)) {
      return '<li><button class="pr-file-chip mono" type="button" data-action="th-open-file" data-path="' + esc(rel) + '"' +
        (line ? ' data-line="' + esc(line) + '"' : '') + ' title="' + esc(rel + (line ? ':' + line : '')) + '">' + badge + label + statHtml + '</button></li>';
    }
    return '<li><span class="pr-file-chip is-readonly mono" data-tip="内部目录文件（不在右侧项目树中打开）" title="' + esc(rel + (line ? ':' + line : '')) + '">' + badge + label + statHtml + '</span></li>';
  }
  function itemParts(it, session) {
    const t = it.type || it.kind || '';
    const title = String(it.title || it.summary || '');
    if (it.computerUse) return { icon: 'monitor', verb: '电脑操作', obj: computerUseLabel(it) };
    if (it.collaboration && it.collaboration.source === 'codex-native') {
      const c = it.collaboration;
      const names = { spawnAgent: '创建成员', sendInput: '发送指令', wait: '等待成员', closeAgent: '结束成员', resumeAgent: '恢复成员', sendMessage: '发送消息', followupTask: '继续任务', interruptAgent: '中断成员', listAgents: '查看成员' };
      return { icon: 'layers', verb: '原生协作', obj: names[c.tool] || c.tool || '成员活动' };
    }
    if (it.collaboration && it.collaboration.source === 'claude-native') {
      const c = it.collaboration;
      return { icon: 'layers', verb: '原生子代理', obj: c.description || c.subagentType || 'Claude 子任务' };
    }
    if (it.collaboration && it.collaboration.source === 'antigravity-native') {
      const c = it.collaboration;
      const states = c.agentsStates || {};
      const names = Object.entries(states).map(([id, st]) => (st && st.title) || String(id).replace(/^swarm:/, '')).filter(Boolean);
      const isSwarm = c.tool === 'swarm';
      return {
        icon: 'users',
        verb: isSwarm ? '蜂群协作' : '原生子代理',
        obj: names.length ? names.slice(0, 3).join('、') + (names.length > 3 ? ' 等 ' + names.length + ' 成员' : '') : (c.tool || 'Antigravity 成员')
      };
    }
    if (/^(?:Run\s+)?swarm$/i.test(title)) {
      return { icon: 'users', verb: '蜂群编排', obj: '协调成员与状态' };
    }
    if (/^(?:Run\s+)?read_board$/i.test(title)) {
      return { icon: 'layers', verb: '读取看板', obj: '蜂群留言板消息' };
    }
    if (/^(?:Run\s+)?post_message$/i.test(title)) {
      return { icon: 'message', verb: '蜂群留言', obj: '向看板同步进展' };
    }
    if (/^(?:Run\s+)?swarm_wait$/i.test(title)) {
      return { icon: 'users', verb: '等待蜂群', obj: '等待成员回报' };
    }
    if ((it.collaboration && it.collaboration.source === 'pi-managed') || ['mh_delegate_tasks', 'mh_spawn_agent', 'mh_wait_agents', 'mh_read_agent_result'].includes(t)) {
      const tool = (it.collaboration && it.collaboration.tool) || t;
      const clean = title && !/^mh_/.test(title) ? title : '';
      if (tool === 'mh_spawn_agent') return { icon: 'users', verb: '启动子代理', obj: clean || '只读探索子任务' };
      if (tool === 'mh_wait_agents') return { icon: 'users', verb: '等待子代理', obj: clean || '汇总子任务结果' };
      if (tool === 'mh_read_agent_result') return { icon: 'file-text', verb: '读取子代理', obj: clean || '分页查看子任务记录' };
      return { icon: 'users', verb: '委派子代理', obj: clean || '并行只读探索' };
    }
    if (t === 'mh_plan_write' || t === 'mh_plan_read') {
      return { icon: 'plan', verb: t === 'mh_plan_write' ? '更新计划' : '读取计划', obj: '工作步骤' };
    }
    if (t === 'AskUserQuestion') {
      const clean = title && title !== 'AskUserQuestion' ? title : '';
      return { icon: 'message', verb: '询问确认', obj: clean || '向你确认需求细节' };
    }
    if (t === 'mh_load_skill') {
      const clean = title && title !== 'mh_load_skill' ? title : '';
      return { icon: 'layers', verb: '加载技能', obj: clean || '读取技能说明' };
    }
    const brInfo = browserToolInfo(it);
    if (brInfo) {
      return {
        icon: 'globe',
        verb: isRun(it.status) ? '正在使用浏览器' : '使用浏览器',
        obj: brInfo.summary,
        isBrowser: true,
        browserHost: brInfo.host,
        browserUrl: brInfo.url,
        browserOp: brInfo.op
      };
    }
    if (t === 'commandExecution' || t === 'execute' || t === 'mh_run_command') {
      const cmdObj = it.command || (title && title !== 'mh_run_command' ? title.replace(/^命令\s*/, '') : '') || '命令';
      const singleLine = compactShellPreview(cmdObj);
      const durMs = itemDurationMs(it);
      const durLabel = durMs != null && durMs >= 1000 ? formatShortSec(durMs) : '';
      const cmdVerb = isRun(it.status) ? '正在运行'
        : isFail(it.status) ? '运行'
        : (durLabel ? '已在 ' + durLabel + ' 内运行' : '已运行');
      return {
        icon: 'terminal',
        verb: cmdVerb,
        obj: cmdObj,
        objHtml: '<span class="cmd-hl">' + highlightCommand(singleLine) + '</span>',
        mono: true
      };
    }
    if (t === 'fileChange' || t === 'edit' || t === 'write' || t === 'delete' || t === 'move') {
      const files = filesOf(it);
      const uniqueEditRels = [];
      files.forEach((f) => {
        const r = relPath(f.movePath || f.path, session);
        if (r && !uniqueEditRels.includes(r)) uniqueEditRels.push(r);
      });
      // 没有 files/diffs 时（运行中摘要、ACP edit）退到 locations 或 detail 里的路径
      if (!uniqueEditRels.length) {
        (it.locations || []).map((l) => l && l.path)
          .concat(t === 'fileChange' ? String(it.detail || '').split('\n') : [])
          .map((x) => relPath(String(x || '').trim(), session))
          .filter(Boolean)
          .forEach((r) => { if (!uniqueEditRels.includes(r)) uniqueEditRels.push(r); });
      }
      const names = uniqueEditRels.map((r) => MH.basename(r)).filter(Boolean);
      const cleanTitle = title && title !== 'mh_write_file' ? title : '';
      const firstRel = uniqueEditRels[0] || '';
      return {
        icon: t === 'delete' ? 'trash' : 'pencil',
        verb: t === 'delete' ? '删除' : t === 'move' ? '移动' : '修改',
        obj: names[0] || cleanTitle || '文件',
        more: uniqueEditRels.length > 1 ? '等 ' + uniqueEditRels.length + ' 个文件' : '',
        files,
        badgePath: t !== 'delete' ? (firstRel || names[0] || '') : '',
        filePath: t !== 'delete' && uniqueEditRels.length <= 1 ? (firstRel || null) : null
      };
    }
    if (t === 'read' || t === 'mh_read_file' || t === 'mh_list_directory') {
      const locs = [];
      (it.locations || []).concat(it.reads || []).forEach((x) => {
        const p = relPath(x && (x.path || x.name), session);
        if (p && !locs.includes(p)) locs.push(p);
      });
      const cleanTitle = title && title !== 'mh_read_file' && title !== 'mh_list_directory' ? relPath(title, session) : '';
      const titlePath = cleanTitle && (/[/\\]/.test(cleanTitle) || /\.[A-Za-z0-9]{1,8}$/.test(cleanTitle)) && !/\s/.test(cleanTitle) ? cleanTitle : '';
      const firstLocation = (it.locations || []).concat(it.reads || []).find(x => x && (x.path || x.name));
      const imgNote = t !== 'mh_list_directory' ? parseLoadedImageNote((it.texts || []).join('\n')) : null;
      const primaryPath = locs[0] || (imgNote && relPath(imgNote.path, session)) || cleanTitle || '';
      const imgMetaStr = imgNote && locs.length <= 1 ? [imgNote.format, imgNote.dims, imgNote.sizeLabel].filter(Boolean).join(' · ') : '';
      return {
        icon: t === 'mh_list_directory' ? 'folder-open' : 'file-text',
        verb: t === 'mh_list_directory' ? '列出目录' : '读取',
        obj: primaryPath || '文件',
        objHtml: primaryPath && t !== 'mh_list_directory' && MH.splitPathHtml ? MH.splitPathHtml(primaryPath) : '',
        more: locs.length > 1 ? '等 ' + locs.length + ' 个文件' : imgMetaStr,
        mono: !!primaryPath,
        badgePath: t !== 'mh_list_directory' ? primaryPath : '',
        imageNote: imgNote,
        filePath: t !== 'mh_list_directory' ? (locs[0] || titlePath || null) : null,
        line: firstLocation && firstLocation.line || null
      };
    }
    if (t === 'search') return { icon: 'search', verb: '搜索', obj: title || '项目' };
    if (t === 'fetch' || t === 'webSearch') return { icon: 'globe', verb: '联网', obj: title || '网页' };
    if (t === 'mcpToolCall' || t === 'mcp') return { icon: 'plug', verb: '调用', obj: title || '工具' };
    if (t === 'think') return { icon: 'bulb', verb: '思考', obj: title };
    // 上下文压缩：Pi 的自动/手动压缩和 Codex 的 contextCompaction 都显示成同一种步骤
    if (t === 'contextCompaction') return { icon: 'layers', verb: '压缩', obj: title && title !== 'contextCompaction' ? title : '上下文' };
    return { icon: 'zap', verb: '工具', obj: title || t || '调用' };
  }
  /** 把各种来源的改动统一成 MH.diff 的文件结构：
      codex 的 fileChange（update 是带 @@ 的补丁，add / delete 是整份内容）、ACP 的 oldText/newText、
      后端产物快照的整份 +/- 文件（有 ---/+++ 头但没有 @@ 段头）、codex 整轮补丁（diff --git）。 */
  function fullToTexts(text) {
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    if (/^--- /.test(lines[i] || '')) i++;
    if (/^\+\+\+ /.test(lines[i] || '')) i++;
    const a = [], b = [];
    for (; i < lines.length; i++) {
      const l = lines[i], c = l.charAt(0), t = l.slice(1);
      if (c === '-') a.push(t);
      else if (c === '+') b.push(t);
      else if (c === '\\') continue;
      else { a.push(c === ' ' ? t : l); b.push(c === ' ' ? t : l); }
    }
    return { oldText: a.join('\n'), newText: b.join('\n') };
  }
  function parseOne(f, session) {
    const path = relPath(f.path, session);
    const kind = String(f.kind || '').toLowerCase();
    if (f.diff) {
      const text = String(f.diff);
      const hunked = /^@@ /m.test(text);
      let out;
      if (!hunked && /^--- /m.test(text) && /^\+\+\+ /m.test(text)) {
        const t = fullToTexts(text);
        out = [MH.diff.fromTexts(t.oldText, t.newText, path)];
      } else if (!hunked && /^(add|added|create)$/.test(kind)) out = [MH.diff.fromTexts('', text, path)];
      else if (!hunked && /^(delete|deleted|remove)$/.test(kind)) out = [MH.diff.fromTexts(text, '', path)];
      else out = MH.diff.parse(text, { path });
      return out.filter(Boolean).map((p) => {
        p.path = relPath(p.path || path, session) || path;
        if (f.movePath) { p.oldPath = p.path; p.path = relPath(f.movePath, session); p.status = 'renamed'; }
        return p;
      });
    }
    if (f.oldText != null || f.newText != null) return [MH.diff.fromTexts(f.oldText || '', f.newText || '', path)];
    return [];
  }
  function parseFiles(files, session) {
    if (!MH.diff) return [];
    const out = [];
    files.forEach((f) => { try { parseOne(f, session).forEach((p) => out.push(p)); } catch (e) { /* 跳过无法解析的补丁 */ } });
    return out;
  }
  const singleFileDiffStatCache = new Map();
  function singleFileDiffStat(f) {
    if (!f || typeof f !== 'object') return { adds: 0, dels: 0 };
    const ck = (f.kind || '') + '\x01' + fastHash(f.diff) + '\x01' + fastHash(f.oldText) + '\x01' + fastHash(f.newText);
    const hit = singleFileDiffStatCache.get(ck);
    if (hit && hit.diff === f.diff && hit.oldText === f.oldText && hit.newText === f.newText && hit.kind === f.kind) {
      return hit.stat;
    }
    let adds = 0, dels = 0;
    parseFiles([f], null).forEach((p) => { adds += p.adds || 0; dels += p.dels || 0; });
    const stat = { adds, dels };
    if (singleFileDiffStatCache.size >= 256) singleFileDiffStatCache.delete(singleFileDiffStatCache.keys().next().value);
    singleFileDiffStatCache.set(ck, { diff: f.diff, oldText: f.oldText, newText: f.newText, kind: f.kind, stat });
    return stat;
  }
  function diffStats(files) {
    if (!MH.diff || !Array.isArray(files) || !files.length) return { adds: 0, dels: 0 };
    let adds = 0, dels = 0;
    for (let i = 0; i < files.length; i++) {
      const s = singleFileDiffStat(files[i]);
      adds += s.adds;
      dels += s.dels;
    }
    return { adds, dels };
  }
  function renderFilesDiff(files, session) {
    if (!files.length) return '';
    if (!MH.diff) return files.map((f) => '<pre class="th-pre">' + esc(f.diff || f.newText || '') + '</pre>').join('');
    const parsed = parseFiles(files, session);
    return parsed.length ? MH.diff.renderFiles(parsed, { maxLines: 160 }) : '';
  }
  const SUBAGENT_ROLE_LABEL = { explore: '探索', verify: '核查', research: '调研', implement: '实现', worker: '执行' };
  const SUBAGENT_STATUS_LABEL = {
    preparing: '准备中', queued: '排队中', running: '进行中', stopping: '正在停止',
    completed: '已完成', done: '已完成', failed: '失败', interrupted: '已中断',
    cancelled: '已取消', 'not-started': '未启动', unknown: '待核对'
  };
  const SUBAGENT_GLYPHS = [
    // 0: Blue 4-petal geometric clover (explore)
    '<svg class="sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#4f8df9"><circle cx="5.5" cy="5.5" r="2.6" fill="currentColor" fill-opacity=".9"/><circle cx="10.5" cy="5.5" r="2.6" fill="currentColor" fill-opacity=".68"/><circle cx="5.5" cy="10.5" r="2.6" fill="currentColor" fill-opacity=".68"/><circle cx="10.5" cy="10.5" r="2.6" fill="currentColor" fill-opacity=".9"/></svg>',
    // 1: Emerald 8-ray starburst (verify)
    '<svg class="sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#3ecf6e"><path d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    // 2: Violet hash lattice (research)
    '<svg class="sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#8b7cf6"><path d="M5.6 2.5v11M10.4 2.5v11M2.5 5.6h11M2.5 10.4h11" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>',
    // 3: Purple 4-diamond cluster (implement)
    '<svg class="sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#a855f7"><path d="M8 2l2.2 2.2L8 6.4 5.8 4.2 8 2Zm4 3.8L14.2 8 12 10.2 9.8 8 12 5.8ZM4 5.8L6.2 8 4 10.2 1.8 8 4 5.8ZM8 9.6l2.2 2.2L8 14l-2.2-2.2L8 9.6Z" fill="currentColor"/></svg>',
    // 4: Amber 4-point spark (worker)
    '<svg class="sa-glyph" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="color:#f59e0b"><path d="M8 1.8L9.6 6.4 14.2 8 9.6 9.6 8 14.2 6.4 9.6 1.8 8 6.4 6.4 8 1.8Z" fill="currentColor"/></svg>'
  ];
  function subagentGlyph(role, index) {
    const roleIdx = role === 'explore' ? 0 : role === 'verify' ? 1 : role === 'research' ? 2 : role === 'implement' ? 3 : role === 'worker' ? 4 : null;
    const pick = roleIdx != null ? roleIdx : Math.abs(Number(index) || 0) % SUBAGENT_GLYPHS.length;
    return SUBAGENT_GLYPHS[pick];
  }
  MH.subagentGlyph = subagentGlyph;
  function cleanSubagentTitle(rawTitle) {
    const t = String(rawTitle || '').trim();
    return t.replace(/^子(?:代理|任务)\s*#?\d+\s*[:：·\-]\s*/, '') || t || '子智能体';
  }
  function queueReasonShort(qr) {
    if (!qr || typeof qr !== 'object') return '';
    const map = {
      'session-busy': '等待当前会话空闲',
      'global-limit': '等待全局并发额度',
      'engine-limit': '等待引擎并发额度',
      'source-limit': '等待模型来源并发额度',
      'account-limit': '等待账号并发额度',
      'project-write': '等待工作区写入锁',
      'unconfirmed-session': '等待未确认结束的会话核对'
    };
    return map[qr.code] || qr.code || '';
  }
  function enrichPiManagedChild(raw, session, invocationRecord) {
    const invRef = invocationRecord && Array.isArray(invocationRecord.children)
      ? invocationRecord.children.find(r => (raw.sessionId && r.sessionId === raw.sessionId) || r.index === raw.index) : null;
    const sid = raw.sessionId || (invRef && invRef.sessionId) || null;
    const childSession = sid && M.session ? M.session(sid) : (sid && M.children ? M.children.get(sid) : null);
    const tid = raw.taskId || (invRef && invRef.taskId) || null;
    const childTask = (tid && M.task ? M.task(tid) : null)
      || (sid && typeof M.sessionTasks === 'function' ? M.sessionTasks(sid)[0] || null : (sid && M.tasks ? (Array.isArray(M.tasks) ? M.tasks : Object.values(M.tasks)).find(tk => tk && tk.sessionId === sid) : null));
    const lastMsg = childSession && M.lastAgent ? M.lastAgent(childSession) : null;
    const status = (childSession && childSession.stopState === 'unconfirmed') ? 'unknown'
      : (childTask && childTask.status) || raw.status || 'preparing';
    const originBind = (childSession && childSession.managedOrigin && childSession.managedOrigin.binding)
      || (invRef && invRef.binding) || null;
    const ev = (lastMsg || childTask) ? modelEvidence(lastMsg, childTask) : null;
    const modelId = (ev && ev.model) || raw.model || (childSession && childSession.model) || (originBind && originBind.model) || null;
    const srcId = (childSession && childSession.sourceConnectionId) || (originBind && originBind.sourceConnectionId) || (session && session.sourceConnectionId) || null;
    const effort = (lastMsg && (lastMsg.confirmedEffort || lastMsg.effort)) || raw.effort || (childSession && childSession.effort) || (originBind && originBind.effort) || null;
    const execMode = raw.mode || raw.executionMode || (childSession && childSession.executionMode) || (originBind && originBind.executionMode) || null;
    const queueReason = (childTask && childTask.queueReason) || raw.queueReason || null;
    const liveStep = lastMsg && (status === 'running' || status === 'preparing') ? (liveActivityText(lastMsg) || '') : '';
    const liveStreamText = lastMsg && lastMsg.text ? String(lastMsg.text).replace(/\s+/g, ' ').trim() : '';
    const conclusion = raw.conclusion || liveStreamText.slice(0, 220);
    const error = raw.error || (childTask && childTask.error) || (lastMsg && lastMsg.error) || (invRef && invRef.error) || '';
    return {
      index: raw.index != null ? raw.index : (invRef ? invRef.index : 0),
      sessionId: sid,
      taskId: (childTask && childTask.id) || tid || null,
      title: cleanSubagentTitle(raw.title || (invRef && invRef.title) || (childSession && childSession.title) || '受管子任务'),
      role: raw.role || (invRef && invRef.role) || (childSession && childSession.managedOrigin && childSession.managedOrigin.role) || null,
      mode: execMode,
      status,
      provenance: 'host',
      engine: (childSession && childSession.engine) || 'pi',
      modelLabel: modelId ? modelLabel('pi', modelId, srcId) : '',
      effort,
      bindingBasis: raw.bindingBasis || (originBind && originBind.bindingBasis) || null,
      queueNote: status === 'queued' ? queueReasonShort(queueReason) : '',
      liveOutput: liveStep || (status === 'running' && liveStreamText ? liveStreamText.slice(-180) : ''),
      conclusion,
      evidenceRefs: Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : [],
      unresolved: Array.isArray(raw.unresolved) ? raw.unresolved : [],
      error,
      controllable: !!(childTask && ['queued', 'running'].includes(childTask.status))
    };
  }
  function subagentCardRowHtml(c, index) {
    const stText = SUBAGENT_STATUS_LABEL[c.status] || c.status || '状态未知';
    const isLive = c.status === 'running' || c.status === 'preparing';
    const isErr = c.status === 'failed' || c.status === 'unknown';
    const openAttrs = c.sessionId
      ? ' data-action="th-open-subagent" data-sid="' + esc(c.sessionId) + '"'
      : c.nativeAgentId
        ? ' data-action="th-open-native-subagent" data-native="' + esc(c.nativeAgentId) + '"'
        : '';
    const tipParts = [];
    if (c.role && SUBAGENT_ROLE_LABEL[c.role]) tipParts.push(SUBAGENT_ROLE_LABEL[c.role]);
    if (c.mode && MH.modeLabel) tipParts.push(MH.modeLabel(c.mode));
    if (c.modelLabel) tipParts.push(c.modelLabel + (c.effort ? ' · ' + MH.effortLabel(c.effort) : ''));
    if (c.queueNote) tipParts.push(c.queueNote);
    const rowTitle = tipParts.join(' · ');
    const mainTag = openAttrs ? 'button' : 'div';
    const stopBtn = c.controllable && c.taskId
      ? '<button class="sa-stop-btn" type="button" data-action="th-cancel-subagent" data-task="' + esc(c.taskId) + '" title="停止此子智能体" aria-label="停止此子智能体">' + MH.icon('x', 'ic-xs') + '</button>'
      : '';
    const liveNote = isLive && c.liveOutput ? '<span class="sa-sub-note">' + esc(c.liveOutput.slice(-60)) + '</span>' : '';
    return '<div class="sa-row is-' + esc(c.status) + '" data-subagent-sid="' + esc(c.sessionId || c.nativeAgentId || '') + '">' +
      '<' + mainTag + ' class="sa-row-main"' + (openAttrs ? ' type="button"' + openAttrs : '') + (rowTitle ? ' title="' + esc(rowTitle) + '"' : '') + '>' +
      subagentGlyph(c.role, c.index != null ? c.index : index) +
      '<span class="sa-title' + (isLive ? ' shimmer-text' : '') + '">' + esc(c.title) + '</span>' +
      liveNote +
      (c.queueNote && c.status === 'queued' ? '<span class="sa-sub-note">' + esc(c.queueNote) + '</span>' : '') +
      (isErr && c.error ? '<span class="sa-sub-note is-err">' + esc(c.error.slice(0, 72)) + '</span>' : '') +
      '<span class="sa-state is-' + esc(c.status) + '">' +
      (isLive ? '<span class="spinner spinner-xs" aria-hidden="true"></span>' : '') +
      esc(stText) + '</span>' +
      '</' + mainTag + '>' + stopBtn + '</div>';
  }
  function turnSubagentsHtml(m, session, items) {
    if (!session) return '';
    const invocations = session.managedInvocations && typeof session.managedInvocations === 'object'
      ? Object.values(session.managedInvocations).filter(rec => rec && m.turnId && rec.parentTurnId === m.turnId)
      : [];
    const byKey = new Map();
    invocations.forEach(rec => {
      (rec.children || []).forEach(ref => {
        const enriched = enrichPiManagedChild(ref, session, rec);
        const k = enriched.sessionId || (rec.id + ':' + enriched.index);
        byKey.set(k, enriched);
      });
    });
    (items || []).forEach(it => {
      if (!it || !it.collaboration) return;
      if (it.collaboration.source === 'antigravity-native') {
        const c = it.collaboration;
        if (c.tool === 'swarm') return; // 由专属 Swarm 蜂群卡片完整展示
        const parentKey = m.nativeRun?.nativeId || m.nativeId || c.threadId || session.id;
        const states = c.agentsStates && typeof c.agentsStates === 'object' ? c.agentsStates : {};
        const ids = Array.from(new Set([...(Array.isArray(c.receiverThreadIds) ? c.receiverThreadIds : []), ...Object.keys(states)]));
        ids.forEach((cid, idx) => {
          const stObj = states[cid] || {};
          const st = M.nativeAgentState ? M.nativeAgentState(stObj.status, 'antigravity-native') : (stObj.status || 'unknown');
          const nativeAgentId = parentKey ? encodeURIComponent(JSON.stringify(['antigravity-native', parentKey, cid])) : '';
          byKey.set('agy:' + cid, {
            engine: 'antigravity',
            provenance: 'native',
            controllable: false,
            nativeAgentId,
            index: idx,
            title: cleanSubagentTitle(stObj.title || String(cid).replace(/^swarm:/, '')),
            role: stObj.role || null,
            status: st === 'done' ? 'completed' : st,
            modelLabel: '',
            liveOutput: st === 'running' && stObj.message ? String(stObj.message).slice(0, 180) : '',
            conclusion: stObj.message || '',
            error: st === 'failed' ? (stObj.message || '') : '',
            evidenceRefs: []
          });
        });
        return;
      }
      if (it.collaboration.source === 'codex-native') {
        const c = it.collaboration;
        const parentKey = m.nativeRun?.nativeId || m.nativeId || c.threadId || c.senderThreadId || session.id;
        const states = c.agentsStates && typeof c.agentsStates === 'object' ? c.agentsStates : {};
        const ids = Array.from(new Set([...(Array.isArray(c.receiverThreadIds) ? c.receiverThreadIds : []), ...Object.keys(states)]));
        ids.forEach((cid, idx) => {
          const stObj = states[cid] || {};
          const st = M.nativeAgentState ? M.nativeAgentState(stObj.status, 'codex-native') : (stObj.status || 'unknown');
          const nativeAgentId = parentKey ? encodeURIComponent(JSON.stringify(['codex-native', parentKey, cid])) : '';
          byKey.set('codex:' + cid, {
            engine: 'codex',
            provenance: 'native',
            controllable: false,
            nativeAgentId,
            index: idx,
            title: cleanSubagentTitle(c.agentPath || ('子代理 ' + String(cid).slice(0, 10))),
            role: null,
            status: st === 'done' ? 'completed' : st,
            modelLabel: c.model || '',
            liveOutput: st === 'running' && stObj.message ? String(stObj.message).slice(0, 180) : '',
            conclusion: stObj.message || '',
            error: st === 'failed' ? (stObj.message || '') : '',
            evidenceRefs: []
          });
        });
        return;
      }
      if (it.collaboration.source === 'claude-native') {
        const c = it.collaboration;
        const callId = c.toolCallId || it.id;
        const parentKey = m.nativeRun?.nativeId || m.nativeId || c.sessionId || session.id;
        const nativeAgentId = callId ? encodeURIComponent(JSON.stringify(['claude-native', parentKey, callId])) : '';
        const st = M.nativeAgentState ? M.nativeAgentState(c.status || it.status) : (c.status || 'unknown');
        byKey.set('claude:' + callId, {
          engine: m.engine || 'claude',
          provenance: 'native',
          controllable: false,
          nativeAgentId,
          title: cleanSubagentTitle(c.description || (c.subagentType ? 'Claude · ' + c.subagentType : 'Claude 子代理')),
          role: c.subagentType || null,
          status: st === 'done' ? 'completed' : st,
          modelLabel: c.model || '',
          liveOutput: st === 'running' && c.message ? String(c.message).slice(0, 180) : '',
          conclusion: c.message || c.prompt || '',
          error: st === 'failed' ? (c.message || '') : '',
          evidenceRefs: []
        });
        return;
      }
      if (it.collaboration.source !== 'pi-managed') return;
      if (it.collaboration.tool !== 'mh_delegate_tasks' && it.collaboration.tool !== 'mh_spawn_agent' && it.collaboration.tool !== 'mh_wait_agents') return;
      const inv = session.managedInvocations
        ? Object.values(session.managedInvocations).find(rec => rec && rec.toolCallId === it.id) : null;
      (it.collaboration.children || []).forEach(raw => {
        const enriched = enrichPiManagedChild(raw, session, inv);
        const k = enriched.sessionId || (it.id + ':' + enriched.index);
        const prev = byKey.get(k);
        byKey.set(k, prev ? {
          ...prev,
          ...enriched,
          liveOutput: enriched.liveOutput || prev.liveOutput,
          conclusion: enriched.conclusion || prev.conclusion,
          evidenceRefs: (enriched.evidenceRefs && enriched.evidenceRefs.length) ? enriched.evidenceRefs : prev.evidenceRefs,
          error: enriched.error || prev.error
        } : enriched);
      });
    });
    const list = [...byKey.values()];
    if (!list.length) return '';
    const running = list.filter(x => x.status === 'running' || x.status === 'preparing').length;
    const done = list.filter(x => x.status === 'completed' || x.status === 'done').length;
    const countBadge = running ? running + ' 进行中' : list.length > 1 && done === list.length ? done + ' 已完成' : list.length + ' 个';
    return '<section class="am-subagents" aria-label="本轮子智能体协作" data-subagents-card>' +
      '<div class="sa-sec sa-sec-list"><div class="sa-sec-h"><span>子智能体</span>' +
      '<span class="sa-sec-right"><span class="sa-sec-count">' + esc(countBadge) + '</span>' +
      '<button class="sa-open-tab" type="button" data-action="th-open-subagents-tab">详情' + MH.icon('chevron-right', 'ic-xs') + '</button></span></div>' +
      '<div class="sa-list">' + list.map(subagentCardRowHtml).join('') + '</div></div></section>';
  }
  function turnSwarmCardHtml(m, session, items) {
    return MH.swarm && typeof MH.swarm.inlineCardHtml === 'function'
      ? (MH.swarm.inlineCardHtml(m, session, items) || '')
      : '';
  }
  function itemContent(it, parts, session) {
    const t = it.type || it.kind || '';
    if (it.collaboration && it.collaboration.source === 'pi-managed') {
      const c = it.collaboration;
      if (c.tool === 'mh_read_agent_result') {
        const text = (it.texts || []).join('\n').trim() || it.output || it.detail || '';
        return '<div class="native-agents"><p class="pr-meta">按需分页读取子智能体输出' + (c.sessionId ? ' · ' + esc(c.sessionId) : '') + '</p>' +
          (c.sessionId ? '<button class="btn btn-plain btn-sm" type="button" data-action="th-open-subagent" data-sid="' + esc(c.sessionId) + '">在右栏查看完整子会话</button>' : '') +
          (text ? '<pre class="pr-out">' + esc(text.slice(0, 2000)) + '</pre>' : '') + '</div>';
      }
      const inv = session && session.managedInvocations
        ? Object.values(session.managedInvocations).find(rec => rec && rec.toolCallId === it.id) : null;
      const kids = (c.children || []).map(raw => enrichPiManagedChild(raw, session, inv));
      if (kids.length) return '<div class="sa-list is-inline">' + kids.map(subagentCardRowHtml).join('') + '</div>';
    }
    if (it.collaboration && it.collaboration.source === 'claude-native') {
      const c = it.collaboration;
      const st = M.nativeAgentLabel && M.nativeAgentState ? M.nativeAgentLabel(M.nativeAgentState(c.status || it.status)) : (c.status || '状态未知');
      return '<div class="native-agents"><p class="pr-meta">Claude 原生子代理 · 只读状态' + (c.model ? ' · ' + esc(c.model) : '') + '</p>' +
        '<div class="native-agent"><span class="mono">' + esc(c.subagentType || c.tool || 'Task') + '</span><span>' + esc(st) + '</span>' +
        (c.message ? '<pre class="pr-out">' + esc(c.message) + '</pre>' : '') + '</div></div>';
    }
    if (it.collaboration && it.collaboration.source === 'antigravity-native') {
      const c = it.collaboration;
      const states = c.agentsStates || {};
      const ids = Array.from(new Set((c.receiverThreadIds || []).concat(Object.keys(states))));
      const isSwarm = c.tool === 'swarm';
      return '<div class="native-agents"><p class="pr-meta">' + (isSwarm ? 'Antigravity 蜂群成员 · 只读状态' : 'Antigravity 原生子代理 · 只读状态') + '</p>' + ids.map((id) => {
        const state = states[id] || {};
        const label = state.title || String(id).replace(/^swarm:/, '');
        const st = M.nativeAgentLabel && M.nativeAgentState ? M.nativeAgentLabel(M.nativeAgentState(state.status, 'antigravity-native')) : (state.status || '状态未知');
        return '<div class="native-agent"><span class="mono">' + esc(label) + '</span><span>' + esc(st) + '</span>' +
          (state.message ? '<pre class="pr-out">' + esc(state.message) + '</pre>' : '') + '</div>';
      }).join('') + (!ids.length ? '<p class="pr-meta">尚未返回成员信息</p>' : '') + '</div>';
    }
    if (it.collaboration && it.collaboration.source === 'codex-native') {
      const c = it.collaboration;
      const states = c.agentsStates || {};
      const ids = Array.from(new Set((c.receiverThreadIds || []).concat(Object.keys(states))));
      const labels = { pendingInit: '准备中', running: '运行中', interrupted: '已中断', completed: '已完成', errored: '失败', shutdown: '已结束', notFound: '未找到' };
      return '<div class="native-agents"><p class="pr-meta">Codex 原生协作成员 · 只读状态</p>' + ids.map((id) => {
        const state = states[id] || {};
        return '<div class="native-agent"><span class="mono">' + esc(id) + '</span><span>' + esc(labels[state.status] || state.status || '状态未知') + '</span>' +
          (state.message ? '<pre class="pr-out">' + esc(state.message) + '</pre>' : '') + '</div>';
      }).join('') + (!ids.length ? '<p class="pr-meta">尚未返回成员信息</p>' : '') + (c.receiversTruncated || c.statesTruncated ? '<p class="pr-meta">成员信息过多，仅显示部分状态</p>' : '') + '</div>';
    }
    if (parts.files && parts.files.length) {
      const seenEdit = new Set();
      const editRows = [];
      parts.files.forEach((f) => {
        const rel = relPath(f.movePath || f.path, session);
        if (!rel || seenEdit.has(rel)) return;
        seenEdit.add(rel);
        editRows.push({ rel, stat: diffStats([f]) });
      });
      const links = editRows.length
        ? '<ul class="pr-list pr-file-chips">' + editRows.map((row) => fileChipItemHtml(row.rel, null, row.stat)).join('') + '</ul>'
        : '';
      const text = isFail(it.status) ? ((it.texts || []).join('\n').trim() || it.progress || it.output || it.detail || '') : '';
      return links + (text ? '<pre class="pr-out">' + esc(text) + '</pre>' : '');
    }
    if (t === 'commandExecution' || t === 'execute' || t === 'mh_run_command') {
      // Older persisted ACP execute items only have texts; keep their received
      // failure output visible without requiring a synthetic replay/migration.
      const out = String(it.output || (it.texts || []).join('\n') || it.progress || (t === 'execute' ? it.detail : '') || '').replace(/\s+$/, '');
      const meta = [];
      if (it.cwd) meta.push('<span class="pr-meta-item">目录 ' + esc(relPath(it.cwd, session) || '.') + '</span>');
      if (it.exitCode != null) {
        const okExit = Number(it.exitCode) === 0;
        meta.push('<span class="pr-exit ' + (okExit ? 'is-ok' : 'is-err') + '">退出码 ' + esc(it.exitCode) + '</span>');
      }
      if (it.durationMs != null && MH.duration) meta.push('<span class="pr-meta-item">用时 ' + esc(MH.duration(it.durationMs)) + '</span>');
      if (it.outputTruncated) meta.push('<span class="pr-meta-item">输出仅保留部分内容</span>');
      return '<div class="pr-cmd"><div class="pr-cmd-line"><span class="pr-prompt" aria-hidden="true">$</span><code class="cmd-hl">' + highlightCommand(parts.obj) + '</code></div>' +
        (out ? '<pre class="pr-out">' + esc(out) + '</pre>' : '<div class="pr-out is-empty">' + (isRun(it.status) ? '正在运行…' : '没有输出') + '</div>') +
        (meta.length ? '<div class="pr-meta">' + meta.join('<span class="pr-meta-sep" aria-hidden="true">·</span>') + '</div>' : '') + '</div>';
    }
    const texts = (it.texts || []).join('\n').trim() || it.progress || it.output || it.detail || '';
    const seenLocs = new Set();
    const locs = (it.locations || []).concat(it.reads || []).filter(l => {
      if (!l || !l.path) return false;
      const k = relPath(l.path, session) + ':' + (l.line || '');
      if (seenLocs.has(k)) return false;
      seenLocs.add(k);
      return true;
    });
    const chipsHtml = locs.length > 1 && t !== 'mh_list_directory'
      ? '<ul class="pr-list pr-file-chips">' + locs.map(l => fileChipItemHtml(relPath(l.path, session), l.line)).join('') + '</ul>'
      : '';
    if (parts.imageNote) {
      const imgNote = parts.imageNote;
      const imgRel = relPath(imgNote.path, session) || parts.filePath || imgNote.path;
      if (canOpenProjectPath(imgRel) && session && session.id) {
        const rawSrc = '/api/sessions/' + encodeURIComponent(session.id) + '/file?path=' + encodeURIComponent(imgRel) + '&raw=1';
        return chipsHtml + '<div class="pr-media-card"' + (imgNote.sha256 ? ' title="SHA-256: ' + esc(imgNote.sha256) + '"' : '') + '>' +
          '<div class="pr-media-frame"><img class="pr-media-thumb" src="' + esc(rawSrc) + '" alt="' + esc(imgRel) + '" loading="lazy" decoding="async"></div>' +
          '<div class="pr-media-info">' + (MH.fileBadge ? MH.fileBadge(imgRel) : '') +
          '<span class="pr-media-fmt">' + esc(imgNote.format || 'IMG') + '</span>' +
          (imgNote.dims ? '<span>' + esc(imgNote.dims + ' 像素') + '</span>' : '') +
          (imgNote.sizeLabel ? '<span>' + esc(imgNote.sizeLabel) + '</span>' : '') +
          '<button class="pr-media-open" type="button" data-action="th-open-file" data-path="' + esc(imgRel) + '">右栏查看</button></div></div>';
      }
      return chipsHtml + '<div class="pr-media-card is-compact"' + (imgNote.sha256 ? ' title="SHA-256: ' + esc(imgNote.sha256) + '"' : '') + '>' +
        (MH.fileBadge ? MH.fileBadge(imgRel) : '') +
        '<span class="pr-media-fmt">' + esc(imgNote.format || 'IMG') + '</span>' +
        (imgNote.dims ? '<span>' + esc(imgNote.dims + ' 像素') + '</span>' : '') +
        (imgNote.sizeLabel ? '<span>' + esc(imgNote.sizeLabel) + '</span>' : '') +
        '<span class="pr-media-note">已载入视觉上下文</span></div>';
    }
    if (chipsHtml && (t === 'read' || t === 'mh_read_file' || t === 'edit' || t === 'write' || t === 'fileChange') && !isFail(it.status)) return chipsHtml;
    return chipsHtml + (texts ? '<pre class="pr-out">' + esc(texts) + '</pre>' : '');
  }
  // Public diagnostics are selected field by field; never serialize a tool's input,
  // headers or arbitrary result object into the diagnostic panel or clipboard.
  function diagnosticText(value, context) {
    const v = value || {}, c = context || {}, error = v.error && typeof v.error === 'object' ? v.error : {};
    const info = v.errorInfo || {};
    const safe = (x) => String(x).slice(0, 4000)
      .replace(/\b(Bearer|Basic)\s+[^\s,;]+/gi, '$1 [已隐藏]')
      .replace(/\b((?:api[_-]?key|authorization|token|password|secret)\s*[=:]\s*)[^\s,;]+/gi, '$1[已隐藏]')
      .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, '$1[已隐藏]');
    const entries = [
      ['原因', typeof v.error === 'string' ? v.error : error.message || v.message],
      ['代码', (v.errorCode === 'UNKNOWN' && (info.abortSource === 'response_no_content' || info.category === 'timeout') ? 'TIMEOUT' : v.errorCode) || error.code || (info.abortSource === 'response_no_content' || info.category === 'timeout' ? 'TIMEOUT' : undefined)], ['HTTP', error.httpStatus || info.httpStatus],
      ['阶段', info.phase || v.phase], ['取消来源', info.abortSource], ['流状态', info.streamState],
      ['引擎', c.engine || v.engine], ['会话', c.sessionId], ['任务', c.taskId || v.taskId],
      ['轮次', c.turnId || v.turnId], ['工具调用', c.toolId], ['服务器', v.server], ['工具', v.tool],
      ['分类', info.category], ['可重试', info.retryable], ['自动重试次数', info.retries],
      ['请求次数', info.attempts], ['可恢复时间', info.retryAt], ['最后活动', info.lastActivityAt],
      ['执行已结束', info.executionEnded], ['停止确认', c.stopState]
    ];
    return entries.filter(([, x]) => x !== undefined && x !== null && x !== '' && ['string', 'number', 'boolean'].includes(typeof x))
      .map(([label, x]) => label + '：' + safe(x)).join('\n');
  }
  function diagnosticBody(text) {
    return '<div data-diagnostic><pre class="pr-out" data-diagnostic-text>' + esc(text) + '</pre>' +
      '<button class="btn btn-plain btn-sm" type="button" data-action="th-copy-diagnostic">复制诊断</button></div>';
  }
  function itemDetail(it, parts, session) {
    if (it.computerUse) {
      if (!isFail(it.status) || !it.computerUse.issue) return '';
      return '<div class="pr-out">本次调用未能连接 GPT 原生服务。网页任务可指定使用彗心右栏浏览器。操作本机应用需要先连接桌面服务。</div>';
    }
    const content = itemContent(it, parts, session);
    const diagnostic = (it.error || it.errorInfo) ? diagnosticText(it, { sessionId: session && session.id, engine: session && session.engine, toolId: it.id }) : '';
    return content + (diagnostic ? diagnosticBody(diagnostic) : '');
  }
  function itemRow(it, mid, ui, session, msgLive, autoOpenFail) {
    const parts = itemParts(it, session);
    const st = it.status || 'completed';
    const key = mid + ':it:' + it.id;
    const rawTargetPath = parts.filePath || (parts.files && parts.files.length === 1 && parts.files[0] && parts.files[0].path && parts.icon === 'pencil' ? relPath(parts.files[0].movePath || parts.files[0].path, session) : '');
    const fileLink = canOpenProjectPath(rawTargetPath);
    const uniqueEditPaths = new Set((parts.files || []).map((f) => relPath(f && (f.movePath || f.path), session)).filter(Boolean));
    const uniqueLocPaths = new Set((it.locations || []).concat(it.reads || []).map((l) => relPath(l && (l.path || l.name), session)).filter(Boolean));
    const multiFile = uniqueEditPaths.size > 1 || uniqueLocPaths.size > 1;
    const directOpenFile = fileLink && !isFail(st) && !multiFile && !parts.imageNote;
    const detail = directOpenFile ? '' : itemDetail(it, parts, session);
    const open = detail ? (ui[key] != null ? !!ui[key] : (autoOpenFail === true && isFail(st))) : false;
    let tail = '';
    if (parts.files && parts.files.length) {
      const s = diffStats(parts.files);
      if (s.adds || s.dels) tail = '<span class="pr-stat"><span class="is-add">+' + s.adds + '</span><span class="is-del">−' + s.dels + '</span></span>';
    }
    // 运行中：图标位换成转圈，动作词流光；回复已结束时不再继续空转（如 ACP ask_question 挂起等下一轮）
    const live = msgLive !== false && isRun(st);
    const progress = live && typeof it.progress === 'string' ? it.progress.trim().split('\n').map(line => line.trim()).filter(Boolean).pop() || '' : '';
    const just = track(key + ':st', live ? 'run' : isFail(st) ? 'fail' : 'done');
    const landed = !live && just.from === 'run' && just.ms < SETTLE;
    const status = isFail(st) ? '<span class="pr-fail">' + (st === 'declined' || st === 'rejected' ? '已拒绝' : '失败') + '</span>' : '';
    const fold = detail ? foldBody(key, open, () => '<div class="pr-detail">' + detail + '</div>') : { body: '', cls: '' };
    const rowIconHtml = live ? '<span class="spinner spinner-sm" role="img" aria-label="进行中"></span>'
      : (parts.badgePath && MH.fileBadge ? MH.fileBadge(parts.badgePath) : MH.icon(parts.icon));
    const objInner = parts.objHtml || esc(parts.obj);
    const headAttrs = directOpenFile
      ? ' data-action="th-open-file" data-path="' + esc(rawTargetPath) + '"' + (parts.line ? ' data-line="' + esc(parts.line) + '"' : '') + ' data-tip="在右栏打开文件与项目树" title="' + esc(rawTargetPath + (parts.line ? ':' + parts.line : '')) + '"'
      : (detail ? ' data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '"' : fileLink ? '' : ' disabled');
    const objHtml = directOpenFile
      ? '<span class="pr-obj pr-file-link mono">' + objInner + '</span>'
      : (fileLink
        ? '<span class="pr-obj pr-file-link mono" role="link" tabindex="0" data-action="th-open-file" data-path="' + esc(rawTargetPath) + '"' + (parts.line ? ' data-line="' + esc(parts.line) + '"' : '') + ' data-tip="在右侧面板打开">' + objInner + '</span>'
        : '<span class="pr-obj' + (parts.mono ? ' mono' : '') + (rawTargetPath ? ' is-readonly-path' : '') + '"' + (rawTargetPath ? ' data-tip="内部目录文件（不在右侧项目树中打开）"' : '') + '>' + objInner + '</span>');
    const rightIcon = directOpenFile
      ? MH.icon('arrow-up-right', 'pr-chev')
      : (detail ? MH.icon('chevron-right', 'pr-chev') : '');
    return '<div class="pr-row' + (live ? ' is-live' : '') + (isFail(st) ? ' is-fail' : '') + (open ? ' is-open' : '') + (landed ? ' is-landed' : '') + fold.cls + '" data-key="' + esc(key) + '"' + (landed ? tStyle(just.ms) : '') + '>' +
      '<button class="pr-head' + (directOpenFile ? ' is-file-open' : '') + '" type="button"' + headAttrs + '>' +
      '<span class="pr-ic pr-node">' + rowIconHtml + '</span>' +
      '<span class="pr-verb' + (live ? ' shimmer' : '') + '">' + esc(parts.verb) + '</span><span class="pr-bar" aria-hidden="true"></span>' +
      objHtml + (parts.more ? '<span class="pr-more">' + esc(parts.more) + '</span>' : '') + tail + status +
      rightIcon + '</button>' +
      (progress ? '<div class="pr-progress" role="status">' + esc(progress.slice(-160)) + '</div>' : '') + fold.body + '</div>';
  }
  /** 兼容旧格式（m.tools） */
  function legacyItems(m) {
    return (m.tools || []).map((t) => ({ id: t.id, type: t.kind, title: t.summary, detail: t.detail,
      computerUse: t.computerUse, browserAction: t.browserAction,
      command: t.kind === 'commandExecution' ? String(t.detail || t.summary || '').replace(/^命令\s*/, '') : '',
      status: t.status === 'done' ? 'completed' : t.status }));
  }
  function countProcessFileFacts(items, message, session) {
    const m = message || { execution: { items } };
    const isLive = !!(m && (m.status === 'streaming' || m.status === 'stopping'));
    if (!isLive && session && m.id && MH.panel && typeof MH.panel.turnFileFacts === 'function') {
      const loaded = MH.panel.turnFileFacts(session.id, m.id);
      if (loaded && Array.isArray(loaded.files) && Array.isArray(loaded.attempts)) {
        return { filesCount: loaded.files.length, attemptsCount: loaded.attempts.length };
      }
    }
    const currentSession = session || {};
    const project = messageProject(m);
    const s = project ? { ...currentSession, project } : currentSession;
    const ex = m.execution || {};
    const task = taskOf(m);
    const capture = m.artifactCapture || (task && task.artifactCapture);
    const complete = !!(capture && capture.basis === 'turn-workspace-snapshot' && capture.baselineStatus === 'complete' && capture.truncated !== true);
    const filesSet = new Set();
    const attemptsSet = new Set();
    const normKey = (p) => String(p).replace(/\\/g, '/').toLowerCase();
    const list = (ex.items && ex.items.length ? ex.items : legacyItems(m)) || [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (!it) continue;
      const status = String(it.status || '').toLowerCase();
      const success = (status === 'completed' || status === 'done' || status === 'success' || status === 'succeeded' || status === 'applied') && !it.error;
      const rawList = filesOf(it);
      for (let j = 0; j < rawList.length; j++) {
        const raw = rawList[j];
        const p = relPath((raw && (raw.movePath || raw.path || raw.relPath)) || '', s);
        if (!p) continue;
        (success ? filesSet : attemptsSet).add(normKey(p));
      }
    }
    if (!filesSet.size && ex.turnDiff && m.status === 'completed') {
      parseFiles([{ path: '', diff: ex.turnDiff }], s).forEach((raw) => {
        const p = relPath((raw && (raw.movePath || raw.path || raw.relPath)) || '', s);
        if (p) filesSet.add(normKey(p));
      });
    }
    if (complete && Array.isArray(capture && capture.ids) && capture.ids.length === 0) {
      filesSet.forEach((k) => attemptsSet.add(k));
      filesSet.clear();
    }
    return { filesCount: filesSet.size, attemptsCount: attemptsSet.size };
  }
  function processSummary(items, message, session) {
    let cmd = 0, read = 0, writes = 0, other = 0, compact = 0, subagents = 0, swarmOps = 0;
    let computer = null, computerCount = 0;
    items.forEach((it) => {
      const t = it.type || it.kind || '';
      if (it.computerUse) { computer = it; computerCount++; }
      else if (t === 'contextCompaction') compact++;
      else if ((it.collaboration && it.collaboration.source === 'pi-managed' && (it.collaboration.tool === 'mh_delegate_tasks' || it.collaboration.tool === 'mh_spawn_agent'))
        || t === 'mh_delegate_tasks' || t === 'mh_spawn_agent') {
        subagents += Math.max(1, (it.collaboration && it.collaboration.children && it.collaboration.children.length) || 1);
      } else if (it.collaboration && it.collaboration.source === 'antigravity-native') {
        subagents += Math.max(1, (it.collaboration.receiverThreadIds && it.collaboration.receiverThreadIds.length) || 1);
      } else if (/^(?:Run\s+)?(?:swarm|read_board|post_message|swarm_wait)$/i.test(String(it.title || it.summary || '').trim())) {
        swarmOps++;
      } else if (t === 'mh_wait_agents' || t === 'mh_read_agent_result') {
        /* 已归入子代理协作，不再混入普通工具次数 */
      }
      else if (t === 'commandExecution' || t === 'execute' || t === 'mh_run_command') cmd++;
      else if (t === 'read' || t === 'mh_read_file' || t === 'mh_list_directory') read += Math.max(1, (it.locations || []).length || (it.reads || []).length);
      else if (t === 'fileChange' || t === 'edit' || t === 'write' || t === 'delete' || t === 'move') writes++;
      else other++;
      if (t === 'commandExecution') read += (it.reads || []).length;
    });
    const out = [];
    if (computer) out.push(computerUseLabel(computer) + (computerCount > 1 ? '（' + computerCount + ' 次）' : ''));
    if (subagents) out.push('委派 ' + subagents + ' 个子代理');
    else if (swarmOps) out.push('蜂群协同 ' + swarmOps + ' 步');
    if (cmd) out.push('运行 ' + cmd + ' 条命令');
    if (read) out.push('读取 ' + read + ' 个文件');
    const counts = countProcessFileFacts(items, message, session);
    if (counts.filesCount) out.push('修改 ' + counts.filesCount + ' 个文件');
    if (counts.attemptsCount || (writes && !counts.filesCount)) out.push('写入尝试 ' + (counts.attemptsCount || writes) + ' 个路径');
    if (other) out.push(other + ' 次工具调用');
    if (compact) out.push('压缩 ' + compact + ' 次上下文');
    return out.join(' · ') || items.length + ' 个步骤';
  }

  /* ---------- 审批 ---------- */
  /* 决定来源的代码。新后端写在 decisionReason；旧后端把它直接写进了 reason（覆盖了智能体申请时的说明）。
     两种都认，代码本身永远不当说明文字显示。 */
  const DECISION_CODES = new Set(['user', 'stop', 'turn-ended', 'restart']);
  const decisionCode = (a) => a.decisionReason || (DECISION_CODES.has(a.reason) ? a.reason : '');
  /** 智能体申请权限时写的说明（是决定代码时视为没有说明） */
  const approvalReason = (a) => (a.reason && !DECISION_CODES.has(String(a.reason)) ? String(a.reason) : '');
  /** 已处理的审批：一句话说清谁、怎么处理的 */
  function decidedLabel(a) {
    const code = decisionCode(a);
    const ok = a.status === 'accepted' || a.status === 'approved';
    const byUser = a.decidedBy === 'user' || code === 'user';
    if (a.decisionReason === 'cancel') return { kind: 'gray', text: '你取消了审批' };
    if (byUser && a.selectedOptionName) return { kind: ok ? 'ok' : 'no', text: '已选择：' + a.selectedOptionName };
    if (ok) return { kind: 'ok', text: a.scope === 'session' ? '已允许（这次任务里不再询问）' : byUser ? '你允许了' : '已允许' };
    if (a.status === 'expired' || code === 'restart') return { kind: 'gray', text: '已失效（服务重启）' };
    // 回复已经结束却还挂着 pending（服务被强杀后遗留）：点了只会 409，不给按钮
    if (a.status === 'pending') return { kind: 'gray', text: '已失效（这一轮已结束）' };
    if (code === 'stop') return { kind: 'gray', text: '已自动拒绝（任务已停止）' };
    if (code === 'turn-ended') return { kind: 'gray', text: '已自动拒绝（这一轮已结束）' };
    if (byUser) return { kind: 'no', text: '你拒绝了' };
    if (a.decidedBy === 'system') return { kind: 'gray', text: '已自动拒绝' };
    return { kind: 'no', text: '已拒绝' };
  }
  /** 审批选项：按后端给的 decisions 显示（没有这个字段的旧数据只有拒绝和允许一次）；拒绝在最左，允许一次是主按钮 */
  const DECISIONS = {
    reject: { label: '拒绝', cls: 'btn-plain' },
    allow_session: { label: '本次任务总是允许', cls: 'btn-plain ap-allow-session', tip: '这次任务里同类操作不再询问' },
    allow_once: { label: '允许一次', cls: 'btn-primary ap-allow', tip: '只允许这一次，之后同类操作仍会询问' }
  };
  const DECISION_ORDER = ['reject', 'allow_session', 'allow_once'];
  function decisionsOf(a) {
    const list = Array.isArray(a.decisions) ? DECISION_ORDER.filter((d) => a.decisions.includes(d)) : [];
    return list.length ? list : ['reject', 'allow_once'];
  }
  /** 审批卡：参考系统权限请求，浮起的白卡 + 橙色盾牌符号块 + 「谁想做什么」+ 具体内容；拒绝在左、允许在右。
      同一个审批只在第一次出现时弹入，之后重绘不再重播。 */
  const shownApprovals = new Set();
  function approvalCard(a, m, session, step) {
    const live = a.status === 'pending' && M.isLiveMessage(m);
    if (!live) {
      const d = decidedLabel(a);
      const why = approvalReason(a);
      const act = String(a.action || '操作').replace(/\s+/g, ' ').trim();
      const cmd = a.command ? String(a.command).split('\n')[0].trim() : '';
      const showCmd = cmd && cmd !== act;
      const actHtml = looksLikeShellCommand(act) ? '<span class="cmd-hl">' + highlightCommand(act) + '</span>' : esc(act);
      return '<div class="ap-done is-' + d.kind + '"' + (why ? ' data-tip="' + esc('申请时的说明：' + why) + '"' : '') + '>' +
        MH.icon(d.kind === 'ok' ? 'check' : d.kind === 'gray' ? 'clock' : 'x', 'ap-done-ic') +
        '<span class="ap-done-what">' + esc(d.text) + '</span><span class="ap-done-act' + (looksLikeShellCommand(act) ? ' mono' : '') + '" title="' + esc(act) + '">' + actHtml + '</span>' +
        (showCmd ? '<code class="mono cmd-hl" title="' + esc(cmd) + '">' + highlightCommand(cmd) + '</code>' : '') + '</div>';
    }
    const fresh = !shownApprovals.has(a.id);
    shownApprovals.add(a.id);
    const files = (a.files || []).map((f) => relPath(typeof f === 'string' ? f : f.path, session));
    const src = step ? '协作团队 · 第 ' + (step.index + 1) + ' 步' + (step.step && (step.step.role || step.step.title) ? '「' + (step.step.role || step.step.title) + '」' : '') + ' · 允许之后才会继续' : '允许之后才会继续';
    const why = approvalReason(a);
    const native = a.protocol === 'acp' && Array.isArray(a.nativeOptions);
    const btns = native ? a.nativeOptions.map((option) => {
      return '<button class="btn btn-plain btn-sm" type="button" data-action="th-approve" data-native-option="' + esc(option.optionId) + '" data-approval="' + esc(a.id) + '">' + esc(option.name) + '</button>';
    }).join('') + '<button class="btn btn-plain btn-sm" type="button" data-action="th-approve" data-decision="cancel" data-approval="' + esc(a.id) + '">取消</button>' : decisionsOf(a).map((d) => {
      const x = DECISIONS[d];
      const off = d !== 'reject' && a.canAllow === false;
      return '<button class="btn ' + x.cls + ' btn-sm" type="button" data-action="th-approve" data-decision="' + d + '" data-approval="' + esc(a.id) + '"' +
        (off ? ' disabled data-tip="这个请求不能被允许"' : x.tip ? ' data-tip="' + esc(x.tip) + '"' : '') + '>' + x.label + '</button>';
    }).join('');
    const liveAct = String(a.action || '执行一个操作').replace(/\s+/g, ' ').trim();
    const cmdText = String(a.command || '').trim() || (looksLikeShellCommand(liveAct) ? liveAct : '');
    const actIsCmd = Boolean(cmdText) && looksLikeShellCommand(liveAct) && (!a.command || liveAct === cmdText.replace(/\s+/g, ' ').trim());
    const titleAct = actIsCmd ? '运行命令' : liveAct;
    const joiner = /^[\x21-\x7e]/.test(titleAct) ? ' 想要 ' : ' 想要';
    return '<div class="ap-card' + (fresh ? ' is-new' : '') + '" id="ap-' + esc(a.id) + '" role="group" aria-label="' + esc(MH.engineName(m.engine) + ' 请求审批') + '">' +
      '<div class="ap-head">' + sym('wait', 32).replace('class="sym', 'class="sym' + (fresh ? ' is-bounce' : '')) +
      '<div class="ap-title"><b>' + esc(MH.engineName(m.engine)) + joiner + esc(titleAct) + '</b><span class="ap-src">' + esc(src) + '</span></div></div>' +
      (cmdText ? '<pre class="ap-cmd"><span class="ap-prompt" aria-hidden="true">$</span><code class="cmd-hl">' + highlightCommand(cmdText) + '</code></pre>' : '') +
      (files.length ? '<ul class="ap-files">' + files.map((f) => '<li class="mono">' + esc(f) + '</li>').join('') + '</ul>' : '') +
      (why ? '<p class="ap-reason">' + esc(why) + '</p>' : '') +
      (a.note ? '<p class="ap-reason">' + esc(a.note) + '</p>' : '') +
      '<div class="ap-actions">' + btns + '</div></div>';
  }

  function splitRecommendedLabel(raw) {
    const label = String(raw || '').trim();
    const prefix = label.match(/^\(\s*Recommended\s*\)\s*(.+)$/i);
    if (prefix) return { text: prefix[1].trim(), recommended: true };
    const suffix = label.match(/^(.+?)\s*[\(（]\s*(?:Recommended|推荐)\s*[\)）]$/i);
    if (suffix) return { text: suffix[1].trim(), recommended: true };
    return { text: label, recommended: false };
  }

  /** 解析 ACP 引擎（如 Antigravity agy acp）在调用 ask_question 后退化输出的编号提问文本 */
  function parseAskQuestionMarkdown(rawText) {
    const text = String(rawText || '').replace(/\r\n?/g, '\n');
    if (!text.trim()) return [];
    const lines = text.split('\n');
    const out = [];
    let currentPrompt = [];
    let currentOptions = [];
    let sawBlank = false;
    let inFence = false;
    let usedPlainNumbers = false;
    const flush = () => {
      if (currentOptions.length >= 2) {
        const promptText = currentPrompt
          .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^\*\*|\*\*$/g, '').trim())
          .filter(Boolean)
          .join(' ')
          .trim();
        const looksLikeQuestion = !usedPlainNumbers
          || (promptText.length <= 240 && /[?？]|(?:请选择|选择|希望|如何|哪[个种些]|是否)/.test(promptText));
        if (promptText && promptText.length <= 400 && !/file:\/\/\//i.test(promptText) && looksLikeQuestion) {
          const multi = /(?:可多选|（多选）|\(多选\)|multi[- ]?select|select all that apply)/i.test(promptText);
          out.push({
            id: 'q_' + (out.length + 1),
            header: '',
            question: promptText.slice(0, 16000),
            multiSelect: multi,
            isOther: true,
            isSecret: false,
            options: currentOptions.slice(0, 20),
          });
        }
      }
      currentPrompt = [];
      currentOptions = [];
      usedPlainNumbers = false;
    };
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (/^```/.test(line)) {
        if (currentOptions.length) flush();
        else currentPrompt = [];
        inFence = !inFence;
        sawBlank = false;
        continue;
      }
      if (inFence) continue;
      if (!line) {
        if (currentOptions.length) flush();
        sawBlank = true;
        continue;
      }
      if (/^(?:[-*_]{3,}|#{1,6}\s+)/.test(line)) {
        if (currentOptions.length) flush();
        else currentPrompt = [];
        sawBlank = false;
        continue;
      }
      const bracketMatch = line.match(/^(?:[-*•]\s+)?\[(\d+)\]\s+(.+)$/);
      const plainMatch = !bracketMatch && currentPrompt.length ? line.match(/^(\d+)[.)、]\s+(.+)$/) : null;
      const optMatch = bracketMatch || plainMatch;
      if (optMatch) {
        const label = optMatch[2].trim();
        if (plainMatch) usedPlainNumbers = true;
        if (label && label.length <= 300 && !/file:\/\/\//i.test(label) && !currentOptions.some((o) => o.label === label)) {
          currentOptions.push({ label: label.slice(0, 1000), description: '' });
        }
        sawBlank = false;
        continue;
      }
      if (currentOptions.length) flush();
      if (sawBlank && currentPrompt.length) currentPrompt = [];
      currentPrompt.push(line);
      sawBlank = false;
    }
    flush();
    return out.slice(0, 12);
  }

  const NON_ASK_TOOL_TYPES = new Set([
    'command', 'commandexecution', 'execute', 'shell', 'bash',
    'edit', 'read', 'write', 'filechange', 'fileread', 'delete', 'move',
    'search', 'grep', 'glob', 'fetch', 'webfetch', 'websearch', 'think',
    'collabagenttoolcall', 'subagent', 'plan', 'todowrite',
  ]);
  function isAskQuestionItem(it) {
    if (!it || typeof it !== 'object') return false;
    if (Array.isArray(it.askQuestions) && it.askQuestions.length) return true;
    const typeLower = String(it.type || it.kind || '').trim().toLowerCase();
    if (NON_ASK_TOOL_TYPES.has(typeLower)) return false;
    const toolName = String(it.tool || it.name || '').trim();
    if (/^(?:mcp__[^_]+__)?(?:ask[_-]?question|askuserquestion)$/i.test(toolName)) return true;
    const title = String(it.title || '').trim();
    if (/^(?:run\s+)?(?:ask[_-]?question|askuserquestion)(?:\s*\([^)]*\))?$/i.test(title)) return true;
    if (/^(?:ask[_-]?question|askuserquestion)$/i.test(typeLower)) return true;
    return false;
  }

  /** 仅当消息确实包含 ask_question / AskUserQuestion 工具调用记录时，提取可交互的回合回复问答卡 */
  function extractAcpAskQuestionRequest(m) {
    if (!m || m.role !== 'agent' || m.status !== 'completed') return null;
    if ((m.userInputs || []).length || (m.interactionRequests || []).length) return null;
    const items = (m.execution && Array.isArray(m.execution.items) ? m.execution.items : [])
      .concat(Array.isArray(m.tools) ? legacyItems(m) : []);
    const askItem = items.find(isAskQuestionItem);
    if (!askItem) return null;
    let questions = Array.isArray(askItem.askQuestions) && askItem.askQuestions.length ? askItem.askQuestions : null;
    if (!questions) {
      const candidateText = String(m.text || '').trim() || (m.execution && Array.isArray(m.execution.activity)
        ? m.execution.activity.filter((row) => row && row.type === 'text' && row.text).map((row) => row.text).join('\n\n')
        : '');
      const parsed = parseAskQuestionMarkdown(candidateText);
      if (parsed.length) questions = parsed;
    }
    if (!questions || !questions.length) return null;
    return {
      id: 'acp-ask:' + m.id,
      mode: 'reply',
      source: 'acp_ask_question',
      status: 'pending',
      isBlocking: true,
      questions,
    };
  }

  /* 用户补充信息与权限审批分开；答案不放入 HTML、持久化 UI 偏好或日志。 */
  function userInputCard(request, m, session, opts) {
    const isReplyMode = request && request.mode === 'reply';
    const isInteractionMode = request && request.mode === 'interaction';
    const live = isReplyMode
      ? request.status === 'pending'
      : (request.status === 'pending' && M.isLiveMessage(m) && m.status !== 'stopping');
    if (!live) return '<div class="ap-done is-' + (request.status === 'answered' ? 'ok' : 'gray') + '">' + MH.icon(request.status === 'answered' ? 'check' : 'clock', 'ap-done-ic') +
      '<span>' + (request.status === 'answered' ? '已提交补充信息' : request.decisionReason === 'cancelled' ? '已取消本次提问' : '补充信息请求已失效') + '</span></div>';
    const sid = session.id;
    const key = sid + ':' + (isInteractionMode ? 'ir:' : '') + request.id;
    const questions = Array.isArray(request.questions) ? request.questions : [];
    const total = questions.length;
    const step = Math.max(0, Math.min(total - 1, (opts && Number.isInteger(opts.step)) ? opts.step : 0));
    const docked = Boolean(opts && opts.docked);
    const collapsed = Boolean(opts && opts.collapsed);
    const activeQ = questions[step] || {};
    const closeLabel = isReplyMode ? '关闭问答卡' : '取消本次提问';
    const activeTitle = activeQ.question || activeQ.header || (MH.engineName(m.engine) + ' 请你补充信息');
    const activeHeader = activeQ.header && activeQ.header !== activeQ.question ? activeQ.header : '';
    const activeMaxNum = (Array.isArray(activeQ.options) ? activeQ.options.length : 0) + ((!(activeQ.options || []).length || activeQ.isOther) ? 1 : 0);
    const isLast = step >= total - 1;
    const pagerHtml = total > 1
      ? '<button class="icon-btn icon-btn-xs uq-nav-btn" type="button" data-action="th-uq-prev" aria-label="上一题"' + (step <= 0 ? ' disabled' : '') + '>' + MH.icon('arrow-left', 'ic-xs') + '</button>' +
        '<span class="uq-pager tnum" data-uq-pager>' + (step + 1) + '/' + total + '</span>' +
        '<button class="icon-btn icon-btn-xs uq-nav-btn" type="button" data-action="th-uq-next" aria-label="下一题"' + (isLast ? ' disabled' : '') + '>' + MH.icon('arrow-right', 'ic-xs') + '</button>'
      : '';
    return '<section class="uq-card' + (docked ? ' is-docked' : '') + (collapsed ? ' is-collapsed' : '') + '" id="' + (isInteractionMode ? 'ir-' : 'uq-') + esc(request.id) + '" data-uq-card="' + esc(key) + '" data-sid="' + esc(sid) + '" data-request="' + esc(request.id) + '" data-uq-mode="' + (isReplyMode ? 'reply' : isInteractionMode ? 'interaction' : 'rpc') + '" data-uq-step="' + step + '" data-uq-total="' + total + '" role="group" aria-label="智能体请求补充信息">' +
      '<div class="uq-head">' +
        '<div class="uq-head-main">' +
          '<span class="uq-head-ic">' + MH.icon('help-circle', 'ic-sm') + '</span>' +
          '<div class="uq-head-text">' +
            '<b class="uq-head-title" data-uq-head-title>' + escInlineCode(activeTitle) + '</b>' +
            '<span class="uq-head-meta" data-uq-head-meta>' +
              (activeHeader ? '<span class="uq-head-chip">' + esc(activeHeader) + '</span>' : '') +
              (activeQ.multiSelect === true ? '<span class="uq-head-chip is-multi">可多选</span>' : '') +
              '<span class="uq-head-engine">' + esc(request.replyLabel || MH.engineName(m.engine)) + (!request.replyLabel && request.isBlocking === false ? ' · 可随时回答' : '') + '</span>' +
            '</span>' +
          '</div>' +
        '</div>' +
        '<div class="uq-nav">' + pagerHtml +
          '<button class="icon-btn icon-btn-xs uq-nav-btn" type="button" data-action="th-uq-collapse" aria-label="' + (collapsed ? '展开问答卡' : '折叠问答卡') + '" aria-expanded="' + (!collapsed) + '">' + MH.icon('chevron-down', 'ic-xs uq-collapse-chev') + '</button>' +
          '<button class="icon-btn icon-btn-xs uq-nav-btn" type="button" data-action="th-uq-close" aria-label="' + closeLabel + '" data-tip="' + closeLabel + '">' + MH.icon('x', 'ic-xs') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="uq-body">' +
      questions.map((q, qi) => {
        const options = Array.isArray(q.options) ? q.options : [];
        const prefix = 'uq-' + request.id + '-' + qi;
        const control = String(q.id);
        const multi = q.multiSelect === true;
        const free = !options.length || q.isOther;
        const freeLabel = options.length
          ? (multi ? '补充或其他答案（可选，可与上方选项同时提交）' : '自己的答案（填写后使用此答案）')
          : '你的回答';
        const freePlaceholder = q.isSecret ? '输入私密内容…' : (options.length ? '其他（输入你的回答）' : '输入你的回答…');
        return '<fieldset class="uq-question' + (qi === step ? ' is-active' : '') + '" data-uq-question="' + esc(control) + '" data-uq-step="' + qi + '"' + (multi ? ' data-uq-multi="true"' : '') + (q.isOther ? ' data-uq-other="true"' : '') + '>' +
          '<legend class="sr-only">' + esc(q.header || '问题 ' + (qi + 1)) + (multi ? '（可多选）' : '') + '</legend>' +
          '<p class="sr-only">' + esc(q.question || '') + '</p>' +
          (q.description ? '<p class="uq-q-desc">' + escInlineCode(q.description) + '</p>' : '') +
          '<div class="uq-options">' +
          options.map((o, oi) => {
            const parsed = splitRecommendedLabel(o.label);
            return '<label class="uq-option" data-uq-opt-index="' + oi + '">' +
              '<input class="uq-native-input" type="' + (multi ? 'checkbox' : 'radio') + '" name="' + esc(prefix) + '" value="' + esc(o.label) + '" data-uq-control="' + esc(control + ':option:' + oi) + '">' +
              '<span class="uq-num" aria-hidden="true">' + (oi + 1) + '</span>' +
              '<span class="uq-opt-text"><span class="uq-opt-head">' + (parsed.recommended ? '<span class="uq-rec">推荐</span>' : '') + '<b>' + escInlineCode(parsed.text) + '</b></span>' + (o.description ? '<small>' + esc(o.description) + '</small>' : '') + '</span>' +
              '<span class="uq-mark" aria-hidden="true">' + MH.icon('check', 'ic-xs') + '</span>' +
            '</label>';
          }).join('') +
          (free ? '<div class="uq-other-row">' +
            '<span class="uq-num" aria-hidden="true">' + (options.length + 1) + '</span>' +
            '<label class="sr-only uq-free-label" for="' + esc(prefix + '-text') + '">' + freeLabel + '</label>' +
            '<input class="uq-free" id="' + esc(prefix + '-text') + '" type="' + (q.isSecret ? 'password' : 'text') + '" placeholder="' + esc(freePlaceholder) + '" autocomplete="off" spellcheck="' + (q.isSecret ? 'false' : 'true') + '" data-uq-control="' + esc(control + ':text') + '" maxlength="' + esc(q.otherMaxLength || 16000) + '">' +
            (q.isSecret ? '' : '<span class="cmp-voice-slot" data-uq-voice></span>') +
          '</div>' : '') +
          '</div></fieldset>';
      }).join('') +
      '</div>' +
      '<div class="uq-foot">' +
        '<div class="uq-foot-left">' +
          '<p class="uq-error" role="alert" hidden></p>' +
          '<span class="uq-hint" data-uq-hint>' + (activeMaxNum > 1 ? '按 1–' + Math.min(9, activeMaxNum) + ' 选择 · ' : '') + 'Enter ' + (isLast ? '提交' : '下一题') + '</span>' +
        '</div>' +
        '<div class="uq-actions">' +
          '<button class="btn btn-ghost btn-sm uq-skip-btn" type="button" data-action="th-uq-skip">' + (total === 1 ? '跳过' : isReplyMode || activeQ.optional ? '跳过本题' : '跳过整组') + '</button>' +
          '<button class="btn btn-primary btn-sm uq-continue-btn" type="button" data-action="th-uq-next"' + (isLast ? ' hidden' : '') + '>继续' + MH.icon('corner-down-left', 'ic-xs') + '</button>' +
          '<button class="btn btn-primary btn-sm uq-submit-btn" type="button" data-action="th-user-input-submit" data-request="' + esc(request.id) + '"' + (!isLast ? ' hidden' : '') + '>' + (isReplyMode ? '发送回答' : '提交回答') + MH.icon('corner-down-left', 'ic-xs') + '</button>' +
        '</div>' +
      '</div></section>';
  }

  function interactionUrl(raw) {
    try {
      const url = new URL(raw);
      return /^(https?:)$/.test(url.protocol) && !url.username && !url.password ? url : null;
    } catch (_) { return null; }
  }
  /* 与后端支持的 MCP 标量表单对齐；未知控件明确报错，不省略后再提交。 */
  function interactionFields(schema) {
    if (!schema || schema.type !== 'object' || !schema.properties || Array.isArray(schema.properties)) throw new Error('当前界面不支持这个表单结构');
    if (Object.keys(schema).some((key) => !['type', '$schema', 'properties', 'required', 'additionalProperties'].includes(key)) ||
      schema.additionalProperties != null && schema.additionalProperties !== false) throw new Error('表单包含当前界面不支持的约束');
    const required = new Set(schema.required || []);
    const choices = (p) => {
      if (Array.isArray(p.enum)) return p.enum.map((value, i) => ({ value, title: p.enumNames && p.enumNames[i] || value }));
      const values = p.oneOf || p.anyOf;
      if (Array.isArray(values)) return values.map((v) => ({ value: v.const, title: v.title || v.const }));
      return null;
    };
    return Object.entries(schema.properties).map(([key, p]) => {
      if (!p || !['string', 'number', 'integer', 'boolean', 'array'].includes(p.type)) throw new Error('当前界面不支持字段“' + key + '”的类型');
      const allowed = ['type', 'title', 'description', 'default'].concat(p.type === 'string' ? ['minLength', 'maxLength', 'format', 'enum', 'enumNames', 'oneOf']
        : p.type === 'array' ? ['items', 'minItems', 'maxItems'] : p.type === 'boolean' ? [] : ['minimum', 'maximum']);
      if (Object.keys(p).some((name) => !allowed.includes(name)) || p.format != null && !['email', 'uri', 'date', 'date-time'].includes(p.format)) throw new Error('字段“' + key + '”包含未支持的约束');
      if (p.type === 'array' && (!p.items || Object.keys(p.items).some((name) => !['type', 'enum', 'anyOf'].includes(name)))) throw new Error('字段“' + key + '”的多选结构不受支持');
      const list = choices(p.type === 'array' ? p.items || {} : p);
      if ((p.type === 'array' && !list) || (list && (!list.length || list.some((x) => typeof x.value !== 'string')))) throw new Error('当前界面不支持字段“' + key + '”的选项');
      return { ...p, key, required: required.has(key), choices: list, label: p.title || key };
    });
  }
  function escInlineCode(raw) {
    return esc(raw).replace(/`([^`\n]+)`/g, '<code class="ir-code">$1</code>');
  }
  function questionnaireFromInteraction(request) {
    if (!request || request.kind !== 'mcpForm' || request.status !== 'pending' || !request.requestedSchema) return null;
    let fields;
    try { fields = interactionFields(request.requestedSchema); } catch (_) { return null; }
    if (!fields.length) return null;
    const groups = pairInteractionFields(fields);
    if (!groups.length) return null;
    if (!groups.every((g) => (g.field.choices && g.field.choices.length <= 8 && !g.field.format) || g.field.type === 'boolean')) return null;
    const questions = groups.map((g) => {
      const f = g.field;
      const other = g.otherField;
      const choices = f.choices || [{ value: true, title: '是' }, { value: false, title: '否' }];
      return {
        id: f.key,
        header: '',
        question: f.label,
        description: f.description || '',
        multiSelect: f.type === 'array',
        isOther: Boolean(other),
        otherKey: other ? other.key : null,
        otherMaxLength: other && other.maxLength != null ? other.maxLength : 16000,
        otherMinLength: other && other.minLength != null ? other.minLength : null,
        isSecret: false,
        optional: !f.required,
        minItems: f.minItems,
        maxItems: f.maxItems,
        options: choices.map((c) => ({ label: c.title, rawValue: c.value, description: '' })),
      };
    });
    return {
      id: request.id,
      mode: 'interaction',
      source: 'interaction_questionnaire',
      status: request.status,
      isBlocking: true,
      originRequest: request,
      questions,
    };
  }
  function pairInteractionFields(fields) {
    const groups = [];
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      const next = fields[i + 1];
      // 必填选项不能被“其他”替代，保留两个独立控件供表单逐字段校验。
      if (field.choices && !field.required && next && next.type === 'string' && !next.choices && !next.required && !next.format) {
        const nextLabel = String(next.label || '').trim();
        const nextDesc = String(next.description || '').trim();
        const isOtherKey = next.key === field.key + '_other' || next.key === field.key + 'Other';
        const isOtherTitle = /^other$/i.test(nextLabel);
        const isOtherDesc = /^optional\s+free-form\s+answer\s+to\s*:/i.test(nextDesc);
        if ((isOtherKey || isOtherTitle) && (isOtherKey || isOtherDesc)) {
          groups.push({ field, otherField: next });
          i++;
          continue;
        }
      }
      groups.push({ field, otherField: null });
    }
    return groups;
  }
  function interactionForm(request) {
    const fields = interactionFields(request.requestedSchema);
    const groups = pairInteractionFields(fields);
    const hasRequired = groups.some((g) => g.field.required);
    const multiGroup = groups.length > 1;
    return groups.map((group, gi) => {
      const field = group.field;
      const otherField = group.otherField;
      const id = 'ir-' + request.id + '-field-' + gi;
      const common = ' id="' + esc(id) + '" data-ir-field="' + esc(field.key) + '" data-uq-control="' + esc('ir:' + field.key) + '"';
      let control;
      if (field.type === 'array') {
        const optsHtml = field.choices.map((choice, ci) => {
          const parsed = splitRecommendedLabel(choice.title);
          return '<label class="uq-option ir-choice-opt" data-ir-opt-index="' + ci + '">' +
            '<input class="uq-native-input" type="checkbox" value="' + ci + '" data-ir-choice="' + esc(field.key) + '" data-uq-control="' + esc('ir:' + field.key + ':' + ci) + '">' +
            '<span class="uq-num" aria-hidden="true">' + (ci + 1) + '</span>' +
            '<span class="uq-opt-text"><span class="uq-opt-head">' + (parsed.recommended ? '<span class="uq-rec">推荐</span>' : '') + '<b>' + escInlineCode(parsed.text) + '</b></span></span>' +
            '<span class="uq-mark" aria-hidden="true">' + MH.icon('check', 'ic-xs') + '</span></label>';
        }).join('');
        const otherHtml = otherField ? '<div class="uq-other-row ir-other-row">' +
          '<span class="uq-num" aria-hidden="true">' + (field.choices.length + 1) + '</span>' +
          '<label class="sr-only uq-free-label" for="' + esc(id + '-other') + '">其他（补充说明）</label>' +
          '<input class="uq-free" id="' + esc(id + '-other') + '" data-ir-field="' + esc(otherField.key) + '" data-ir-other-for="' + esc(field.key) + '" data-ir-other-multi="true" data-uq-control="' + esc('ir:' + otherField.key) + '" type="text" placeholder="其他（可补充自定义说明）" autocomplete="off"' + (otherField.maxLength != null ? ' maxlength="' + esc(otherField.maxLength) + '"' : '') + '>' +
          '</div>' : '';
        control = '<div class="uq-options ir-choice-list">' + optsHtml + otherHtml + '</div>';
      } else if ((field.choices && field.choices.length <= 8 && !field.format) || field.type === 'boolean') {
        const options = field.choices || [{ value: true, title: '是' }, { value: false, title: '否' }];
        const radioName = 'ir-r-' + request.id + '-' + gi;
        const optsHtml = options.map((choice, ci) => {
          const parsed = splitRecommendedLabel(choice.title);
          return '<label class="uq-option ir-choice-opt' + (!field.required ? ' is-toggleable' : '') + '" data-ir-opt-index="' + ci + '">' +
            '<input class="uq-native-input" type="radio" name="' + esc(radioName) + '" value="' + ci + '" data-ir-radio="' + esc(field.key) + '" data-uq-control="' + esc('ir:' + field.key + ':opt:' + ci) + '">' +
            '<span class="uq-num" aria-hidden="true">' + (ci + 1) + '</span>' +
            '<span class="uq-opt-text"><span class="uq-opt-head">' + (parsed.recommended ? '<span class="uq-rec">推荐</span>' : '') + '<b>' + escInlineCode(parsed.text) + '</b></span></span>' +
            '<span class="uq-mark" aria-hidden="true">' + MH.icon('check', 'ic-xs') + '</span></label>';
        }).join('');
        const otherHtml = otherField ? '<div class="uq-other-row ir-other-row">' +
          '<span class="uq-num" aria-hidden="true">' + (options.length + 1) + '</span>' +
          '<label class="sr-only uq-free-label" for="' + esc(id + '-other') + '">其他（输入自定义回答）</label>' +
          '<input class="uq-free" id="' + esc(id + '-other') + '" data-ir-field="' + esc(otherField.key) + '" data-ir-other-for="' + esc(field.key) + '" data-uq-control="' + esc('ir:' + otherField.key) + '" type="text" placeholder="其他（输入自定义回答）" autocomplete="off"' + (otherField.maxLength != null ? ' maxlength="' + esc(otherField.maxLength) + '"' : '') + '>' +
          '</div>' : '';
        control = '<input type="hidden"' + common + ' value=""' + (!field.required ? ' data-ir-optional="true"' : '') + (otherField ? ' data-ir-paired-other="' + esc(otherField.key) + '"' : '') + '>' +
          '<div class="uq-options ir-choice-list' + (field.type === 'boolean' ? ' is-bool' : '') + '" role="radiogroup" aria-label="' + esc(field.label) + '">' + optsHtml + otherHtml + '</div>';
      } else if (field.choices) {
        control = '<select class="select ir-select"' + common + '><option value="">请选择</option>' + field.choices.map((choice, ci) => '<option value="' + ci + '">' + esc(choice.title) + '</option>').join('') + '</select>';
      } else {
        const numeric = field.type === 'number' || field.type === 'integer';
        control = '<input class="input"' + common + ' type="' + (numeric ? 'number' : field.format === 'email' ? 'email' : field.format === 'date' ? 'date' : 'text') + '" autocomplete="off"' +
          (numeric ? ' step="' + (field.type === 'integer' ? '1' : 'any') + '"' : '') + (field.maxLength != null ? ' maxlength="' + esc(field.maxLength) + '"' : '') + '>';
      }
      const badge = field.required ? '<span class="ir-required">必填</span>' : (hasRequired ? '<span class="ir-optional">可选</span>' : '');
      const multiChip = field.type === 'array' ? '<span class="uq-head-chip is-multi">可多选</span>' : '';
      const needHiddenLabel = !(field.type === 'array' || (field.choices && field.choices.length <= 8 && !field.format) || field.type === 'boolean');
      return '<fieldset class="uq-question ir-q" data-ir-fieldset="' + esc(field.key) + '"><legend class="ir-q-legend">' +
        (multiGroup ? '<span class="ir-q-idx" aria-hidden="true">' + (gi + 1) + '</span>' : '') +
        '<span class="ir-q-title">' + escInlineCode(field.label) + multiChip + badge + '</span></legend>' +
        (field.description ? '<p class="ir-q-desc">' + escInlineCode(field.description) + '</p>' : '') +
        (needHiddenLabel ? '<label class="sr-only" for="' + esc(id) + '">' + esc(field.label) + '</label>' : '') +
        control + '</fieldset>';
    }).join('');
  }
  function interactionCard(request, m, session) {
    const names = { permissions: '确认额外权限', mcpForm: '填写工具表单', mcpUrl: '确认外部交互' };
    const live = request.status === 'pending' && M.isLiveMessage(m) && m.status !== 'stopping';
    const url = request.kind === 'mcpUrl' ? interactionUrl(request.url) : null;
    const link = url ? '<a class="btn btn-plain btn-sm ir-external" href="' + esc(url.href) + '" target="_blank" rel="noopener noreferrer">打开验证页面<span class="mono">' + esc(url.host) + '</span>' + MH.icon('external-link', 'ic-xs') + '</a>' : '';
    if (!live) {
      const action = request.action;
      const expiredWhy = { timeout: '等待超时', stop: '任务已停止', disconnect: '连接已断开', 'turn-ended': '当前轮次已结束', close: '连接已关闭', restart: '服务已重启', replaced: '连接已更换', resolved: '原生请求已结束' };
      const label = request.status === 'unsupported' ? '当前不支持这个请求：' + (request.unsupportedReason || '请求格式未受支持')
        : request.status !== 'answered' ? '交互请求已失效' + (expiredWhy[request.decisionReason] ? '：' + expiredWhy[request.decisionReason] : '')
        : action === 'decline' ? '已拒绝此请求' : action === 'cancel' ? '已取消此请求'
        : request.kind === 'permissions' ? '已授权所选范围' : request.kind === 'mcpUrl' ? (request.externalStatus === 'completed' ? '已同意外部交互，工具已通知流程结束' : '已同意外部交互，完成状态由工具确认') : '已提交工具表单';
      return '<div class="ir-resolved"><div class="ap-done is-' + (request.status === 'answered' ? 'ok' : 'gray') + '">' + MH.icon(request.status === 'answered' ? 'check' : 'clock', 'ap-done-ic') + '<span>' + esc(label) + '</span></div>' + (request.kind === 'mcpUrl' && request.status === 'answered' && action === 'accept' ? link : '') + '</div>';
    }
    let body = '', unsupported = '';
    if (request.kind === 'permissions') {
      const permissions = request.permissions || {};
      const files = permissions.fileSystem || {};
      if (Object.keys(permissions).some((key) => !['fileSystem', 'network'].includes(key)) || Object.keys(files).some((key) => !['read', 'write', 'entries', 'globScanMaxDepth'].includes(key)) || files.entries != null || files.globScanMaxDepth != null ||
        ['read', 'write'].some((kind) => files[kind] != null && (!Array.isArray(files[kind]) || files[kind].some((p) => typeof p !== 'string'))) ||
        (permissions.network && (Object.keys(permissions.network).some((key) => key !== 'enabled') || permissions.network.enabled != null && typeof permissions.network.enabled !== 'boolean'))) unsupported = '当前界面不支持这个权限范围，请拒绝或取消';
      ['read', 'write'].forEach((kind) => {
        (Array.isArray(files[kind]) ? files[kind] : []).forEach((value, index) => {
          body += '<label class="uq-option"><input type="checkbox" data-ir-permission="' + kind + '" value="' + index + '" data-uq-control="perm:' + kind + ':' + index + '"><span><b>' + (kind === 'read' ? '读取路径' : '写入路径') + '</b><small class="mono">' + esc(value) + '</small></span></label>';
        });
      });
      if (permissions.network && permissions.network.enabled === true) body += '<label class="uq-option"><input type="checkbox" data-ir-permission="network" value="network" data-uq-control="perm:network"><span><b>访问网络</b><small>允许本次请求的网络访问</small></span></label>';
      body += '<label class="uq-free-label" for="ir-scope-' + esc(request.id) + '">授权范围</label><select class="select ir-select" id="ir-scope-' + esc(request.id) + '" data-ir-scope data-uq-control="perm:scope"><option value="turn">仅当前轮次</option><option value="session">当前原生会话</option></select>';
      if (request.cwd) body += '<p class="ap-src">工作目录：<span class="mono">' + esc(request.cwd) + '</span></p>';
    } else if (request.kind === 'mcpForm') {
      try { body = interactionForm(request); } catch (err) { unsupported = err.message; }
    } else if (request.kind === 'mcpUrl') {
      if (!url) unsupported = '验证链接不受支持，仅允许不含用户名密码的 HTTP 或 HTTPS 链接';
      else body = '<p class="ap-reason">打开页面不会提交同意，也不表示认证已经完成。你可以先查看页面，再决定是否同意工具继续外部交互。</p>' + (request.externalStatus === 'completed' ? '<p class="ap-reason">工具已通知这次外部流程结束。这只更新这张卡片，不表示登录成功。</p>' : '') + link;
    } else unsupported = '当前界面不支持这个交互类型';
    const rawMsg = String(request.reason || request.message || '').trim();
    const qCountMatch = request.kind === 'mcpForm' ? rawMsg.match(/^The agent has (\d+) questions?\.?$/i) : null;
    const cardTitle = qCountMatch ? (Number(qCountMatch[1]) > 1 ? '需要你确认 · ' + qCountMatch[1] + ' 个问题' : '需要你确认') : (names[request.kind] || '工具交互');
    const cardReason = qCountMatch ? '点击选项直接选择，或直接在「其他」中补充说明。' : rawMsg;
    const accept = request.kind === 'permissions' ? '授权所选范围' : request.kind === 'mcpUrl' ? '同意外部交互' : '提交表单';
    return '<section class="uq-card ir-card" id="ir-' + esc(request.id) + '" data-uq-card="' + esc(session.id + ':ir:' + request.id) + '" data-sid="' + esc(session.id) + '" data-request="' + esc(request.id) + '" role="group" aria-label="' + esc(names[request.kind] || '工具交互') + '">' +
      '<div class="ap-head">' + sym('wait', 26, request.kind === 'permissions' ? 'shield' : 'message') + '<div class="ap-title"><b>' + esc(cardTitle) + '</b><span class="ap-src">' + esc(request.serverName || MH.engineName(m.engine)) + '</span></div></div>' +
      (cardReason ? '<p class="ap-reason">' + esc(cardReason) + '</p>' : '') + '<div class="ir-body">' + body + '</div>' + (unsupported ? '<p class="uq-error">' + esc(unsupported) + '</p>' : '') +
      '<p class="uq-error" data-ir-error role="alert" hidden></p><div class="uq-actions ir-actions">' + ['cancel', 'decline', 'accept'].map((action) => '<button class="btn btn-' + (action === 'accept' ? 'primary ir-submit-btn' : action === 'cancel' ? 'ghost' : 'plain') + ' btn-sm" type="button" data-action="th-interaction-submit" data-request="' + esc(request.id) + '" data-decision="' + action + '"' + (action === 'accept' && unsupported ? ' disabled data-ir-unsupported="true"' : '') + '>' + (action === 'accept' ? accept : action === 'decline' ? '拒绝' : '取消') + '</button>').join('') + '</div></section>';
  }

  /* ---------- 智能体回复 ---------- */
  /** 头部图块：运行中外面一圈缓慢旋转的渐变光环（基础层 .tile.is-running）；刚结束时光环淡出而不是一下消失（is-settling）；
      失败、中断在右下角挂徽标（形状不同，不靠颜色也能分辨）。徽标只在状态第一次出现时弹一下：打开任务时已有的徽标、之后的重绘都不重播。 */
  const shownBadges = new Set();
  function headTile(m, kind, label, quiet, ph) {
    if (m.status === 'streaming' || m.status === 'stopping') return MH.tile(m.engine, 24, 'is-running');
    const settling = ph && ph.now === 'end' && ph.from && ph.from !== 'end' && ph.ms < SETTLE;
    if (!kind || !MH.badgedTile) return settling ? MH.tile(m.engine, 24, 'is-running is-settling').replace('<span class="tile', '<span' + tStyle(ph.ms) + ' class="tile') : MH.tile(m.engine, 24);
    const k = m.id + ':' + kind;
    const fresh = !quiet && !shownBadges.has(k);
    shownBadges.add(k);
    const html = MH.badgedTile(m.engine, 24, kind, label);
    return fresh ? html : html.replace('class="tile-badge ', 'class="tile-badge is-still ');
  }
  /** 回复头部只有一层：图块和名称；团队步骤再加角色和「第几步」。模型、用时这些技术细节退到操作行。
      名称后面仅保留真实停止状态；空内容不额外展示等待标签或倒计时；
      右侧只在有话要说时出现（已跳过、排队）和团队步骤的「查看指令」。完成不写字；失败、中断由图块徽标和下面的卡片表达。 */
  function memberOf(m, s, task) {
    const SP = MH.spaces;
    const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
    // A present null is a frozen absence of identity, not permission to borrow
    // the session's current member. Only records without the field use legacy lookup.
    for (const record of [m, task]) {
      if (own(record, 'memberId') && record.memberId === null) return null;
      if (!own(record, 'memberSnapshot')) continue;
      const snap = record.memberSnapshot;
      return snap && snap.memberId && snap.name ? { id: snap.memberId, name: snap.name, role: snap.role || '', color: snap.color || '#8e8e93', shape: snap.shape || 'circle', engine: snap.engine || m.engine } : null;
    }
    if (!SP || !s || !s.spaceId) return null;
    const record = [m, task, task && task.input, s].find(value => own(value, 'memberId'));
    const id = record && record.memberId;
    const member = id ? SP.member(SP.byId(s.spaceId), id) : null;
    return member ? { ...member, legacy: true } : null;
  }
  function modelEvidence(m, task) {
    const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
    const records = [m, task].filter(record => own(record, 'resolvedModel'));
    if (records.length) {
      const values = records.map(record => record.resolvedModel);
      for (const source of ['engine-reported', 'catalog-current']) {
        const value = values.find(item => item && item.model && item.source === source);
        if (value) return value;
      }
      return { model: null, source: 'unknown', at: values.find(Boolean)?.at || null };
    }
    // Old confirmed/model records remain readable; a requested model is never
    // presented as evidence of the model that actually ran.
    return { model: m && m.confirmedModel || task && task.confirmedModel || m && m.model || null, source: 'legacy', at: null };
  }
  function modelEvidenceText(value) {
    if (!value || !value.model) return '模型未知';
    return value.model + (value.source === 'catalog-current' ? '（发起时目录）' : value.source === 'legacy' ? '（历史记录）' : '');
  }
  function thoughtElapsedLabel(ms) {
    if (!Number.isFinite(ms) || ms < 500) return '';
    const sec = Math.max(1, Math.round(ms / 1000));
    if (sec < 60) return '思考了 ' + sec + 's';
    const m = Math.floor(sec / 60), s = sec % 60;
    return '思考了 ' + m + 'm' + (s ? ' ' + s + 's' : '');
  }
  function headHtml(m, ctx, o) {
    const st = ctx.step;
    const mem = memberOf(m, ctx.session, o.task);
    // 普通单智能体对话不渲染顶部 [>_] 图标和模型名标题栏（对标极简左输出/右输入界面）；仅在团队工作流或团队空间成员回复时显示身份行。
    if (!st && !mem) {
      if (m.status === 'stopping') return '<div class="am-stopping" role="status"><span class="am-live is-stop"><span class="spinner spinner-sm" role="img" aria-label="正在停止"></span>正在停止</span></div>';
      return '';
    }
    const step = st ? st.step || {} : null;
    const kind = o.interrupted ? 'pause' : o.failed ? 'err' : '';
    let side = '';
    if (!o.streaming && step && !o.superseded && !kind) {
      const sk = step.status || (o.task && o.task.status) || '';
      if (sk && sk !== 'completed' && sk !== 'running' && STEP_STATE[sk]) side = '<span class="am-status is-' + esc(sk) + '">' + STEP_STATE[sk] + '</span>';
    } else if (m.laneSessionId && (m.status === 'streaming' || m.status === 'stopping')) {
      const laneStopping = m.status === 'stopping' || !!(typeof M.stoppingInFlight === 'function' && M.stoppingInFlight(ctx.session && ctx.session.id, m.laneSessionId));
      side = laneStopping
        ? '<button class="am-lane-stop is-stopping" type="button" disabled aria-label="正在停止"><span class="spinner spinner-sm" aria-hidden="true"></span>停止中</button>'
        : '<button class="am-lane-stop" type="button" data-action="th-stop-lane" data-sid="' + esc(m.laneSessionId) + '" data-task="' + esc(m.taskId || '') + '" data-tip="仅停止该成员本轮，不影响其他成员与后续消息" aria-label="停止该成员">' + MH.icon('stop', 'ic-xs') + '停止</button>';
    }
    let instr = '';
    if (st && st.user) {
      const key = st.user.id + ':step';
      const open = !!ctx.ui[key];
      instr = '<button class="am-instr-btn" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '">' + (open ? '收起指令' : '查看指令') + MH.icon('chevron-right', 'pr-chev') + '</button>';
    }
    const where = st ? '第 ' + (st.index + 1) + ' 步 / 共 ' + st.workflow.steps.length + ' 步' : '';
    const role = step ? step.role || step.title : mem && mem.role ? mem.role : '';
    const avState = (m.status === 'streaming' || m.status === 'stopping') ? 'work' : kind === 'pause' ? 'wait' : '';
    const tile = mem && MH.spaces && typeof MH.spaces.avatar === 'function'
      ? MH.spaces.avatar(mem, 24, avState)
      : headTile(m, kind, o.unstartedPause ? '待续办' : kind === 'pause' ? '已中断' : '失败', ctx.quiet, o.phase);
    const engineLabel = MH.engineName(m.engine);
    const showEngineName = mem && String(mem.name || '').trim().toLowerCase() !== String(engineLabel || '').trim().toLowerCase();
    return '<div class="am-head">' + tile +
      '<span class="am-who"><span class="am-name"' + (mem && mem.legacy ? ' title="旧记录：按当前成员档案显示，非历史快照"' : '') + '>' + esc(mem ? mem.name : engineLabel) + '</span>' +
      (mem ? '<span class="am-member-engine" title="' + esc(engineLabel) + '">' + MH.tile(m.engine, 12) + (showEngineName ? esc(engineLabel) : '') + '</span>' : '') +
      (role ? '<span class="am-role">' + esc(role) + '</span>' : '') +
      (where ? '<span class="am-meta">' + esc(where) + '</span>' : '') + (o.phase ? liveHtml(m, o.task, o.phase) : '') + '</span>' +
      (side || instr ? '<span class="am-side">' + side + instr + '</span>' : '') + '</div>';
  }
  /** 一段标签在两个说法之间切换（「正在思考」→「思考过程」、「正在执行」→ 结束后的摘要）：刚换时旧字淡出、新字淡入，叠在同一格里，不跳 */
  function headModelBadge(m, s, task) {
    const sourceId = m.sourceConnectionId || (task && task.sourceConnectionId) || (s && s.sourceConnectionId);
    const ev = modelEvidence(m, task);
    const raw = (ev && ev.model) || m.confirmedModel || m.model || m.requestedModel ||
      (task && (task.confirmedModel || task.model || task.requestedModel)) ||
      (s && (!s.engine || s.engine === m.engine) ? s.model : '') || '';
    if (!raw) return '';
    const label = modelLabel(m.engine, raw, sourceId) || raw;
    const eff = m.confirmedEffort || m.effort || m.requestedEffort || (task && (task.confirmedEffort || task.effort)) || '';
    const effText = eff ? MH.effortLabel(eff) : '';
    const sourceName = m.engine === 'pi' && sourceId && M.modelSource ? (M.modelSource(sourceId) || {}).name || '' : '';
    const tip = [sourceName ? '来源：' + sourceName : '', '模型：' + label, effText ? '思考强度：' + effText : ''].filter(Boolean).join(' · ');
    return '<span class="am-head-model" title="' + esc(tip) + '">' + esc(label) +
      (effText ? '<span class="am-head-effort"> · ' + esc(effText) + '</span>' : '') + '</span>';
  }
  function swapLabel(key, text, extra, base) {
    const c = track(key, text);
    const cls = (base || 'am-fold-label') + (extra ? ' ' + extra : '');
    const moving = c.ms < SETTLE && c.from != null && c.from !== '';
    if (!moving) return text ? '<span class="' + cls + '">' + esc(text) + '</span>' : '';
    return '<span class="am-swap"' + tStyle(c.ms) + '><span class="' + (base || 'am-fold-label') + ' am-swap-out" aria-hidden="true">' + esc(c.from) + '</span>' +
      (text ? '<span class="' + cls + ' am-swap-in">' + esc(text) + '</span>' : '') + '</span>';
  }
  /** 失败、中断：浅灰底的安静卡片 + 状态符号块 + 着色标题，原因写清楚，右侧是重试；没有描边 */
  function errorCard(kind, title, text, action) {
    return '<div class="am-error' + (kind === 'pause' ? ' is-wait' : '') + '" role="group" aria-label="' + esc(title) + '">' + sym(kind, 26) +
      '<div class="grow"><b>' + esc(title) + '</b><span>' + esc(text) + '</span></div>' + action + '</div>';
  }
  /** 改动范围没法完整确认的原因（只用于悬停说明） */
  function coverageNote(capture) {
    const notes = { missing: '这一轮开始前没有拍下项目快照，', mismatched: '轮前快照和当前项目对不上，', partial: '只拍到了部分路径的快照，' };
    return notes[capture && capture.baselineStatus] || '缺少完整的轮前快照，';
  }
  function publicEvidenceUrl(value) {
    if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) return null;
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
      for (const key of url.searchParams.keys()) if (/^(?:api[_-]?key|access[_-]?token|authorization|password|secret|token)$/i.test(key)) return null;
      return url.href;
    } catch (_) { return null; }
  }
  function evidenceTimeHtml(value) {
    if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) return '未知';
    const date = new Date(value), iso = date.toISOString();
    return '<time datetime="' + esc(iso) + '">' + esc(date.toLocaleString('zh-CN', { hour12: false })) + '</time>';
  }
  const observedNumber = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '未知';
  const publicFact = (value, max) => typeof value === 'string' ? value.slice(0, max || 512) : '';
  function webEvidenceHtml(m, ex, ui) {
    const rows = (Array.isArray(ex.webResults) ? ex.webResults : []).slice(-32).filter(row => row && row.version === 1 && row.executionSource === 'host' && typeof row.callId === 'string');
    if (!rows.length && !ex.webResultsOmitted) return '';
    const key = m.id + ':web-results', open = ui[key] != null ? !!ui[key] : true;
    const states = { completed: '已获取', failed: '失败', cancelled: '已取消', unconfirmed: '结果待核对' };
    const fold = foldBody(key, open, () => rows.map(row => {
      const source = row.source || {}, results = (Array.isArray(row.results) ? row.results : []).slice(0, 10);
      let rejected = 0;
      const links = results.map(result => {
        const url = publicEvidenceUrl(result && result.url); if (!url) { rejected++; return ''; }
        const citation = (Array.isArray(row.citations) ? row.citations : []).find(item => item && item.sourceId === result.id && publicEvidenceUrl(item.url) === url);
        return '<li><a data-web-source="' + esc(publicFact(result.id, 512)) + '" href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + esc(publicFact(result.title, 500) || url) + '</a>' +
          '<div class="pr-meta">' + esc(url) + ' · 获取时间：' + evidenceTimeHtml(result.retrievedAt || row.retrievedAt) +
          (citation ? ' · 来源级引用 · 引用位置未知' : ' · 工具返回来源，未定位正文引用') + '</div>' +
          (result.snippet ? '<p>' + esc(publicFact(result.snippet, 2000)) + '</p>' : '') + (result.truncated ? '<div class="pr-meta">来源正文已截断</div>' : '') + '</li>';
      }).join('');
      const status = states[row.status] || '状态未知', cache = row.cache || {}, coverage = row.coverage || {};
      const inputUrl = publicEvidenceUrl(row.url), subject = row.kind === 'search' ? publicFact(row.query, 2000) : inputUrl || '地址未公开';
      const error = row.error && typeof row.error.code === 'string' && /^(?:WEB_[A-Z_]+|ABORT_ERR)$/.test(row.error.code) ? row.error.code.slice(0, 100) : null;
      return '<section class="pr-detail" data-web-call="' + esc(publicFact(row.callId, 512)) + '"><b>' + (row.kind === 'search' ? '搜索' : '抓取') + ' · ' + status + '</b>' +
        '<p>' + esc(subject) + '</p><div class="pr-meta">工具调用 ' + esc(publicFact(row.callId, 512)) + ' · 宿主执行 · 来源 ' + esc(publicFact(source.sourceId, 160) || '未知') + ' / 版本 ' + observedNumber(source.revision) +
        ' · ' + esc(publicFact(source.api, 160) || 'API未知') + (source.model ? ' · ' + esc(publicFact(source.model, 160)) : '') + '</div>' +
        '<div class="pr-meta">' + (cache.hit === true ? '缓存结果 · 原始获取时间：' : cache.hit === false ? '本次获取时间：' : '缓存状态未知 · 获取时间：') + evidenceTimeHtml(row.retrievedAt) +
        (cache.expiresAt ? ' · 缓存到期：' + evidenceTimeHtml(cache.expiresAt) : '') + '</div>' +
        (row.ownerVerification !== 'verified' ? '<div class="pr-meta">来源归属尚未完整核验</div>' : '') +
        (error ? '<pre class="pr-out" role="alert">' + esc(error) + (row.error.remoteExecution === 'unknown' ? '\n远端执行结果未知，请先核对；不会自动更换服务' : '') + '</pre>' : '') +
        (links ? '<ul>' + links + '</ul>' : row.status === 'completed' ? '<div class="pr-meta">本次工具未返回可展示的来源；不代表全网没有结果</div>' : '') +
        '<div class="pr-meta">实际返回 ' + observedNumber(coverage.returned) + ' 条 · 本次响应未返回 ' + observedNumber(coverage.notReturned) + ' 条 · 供应商总量 ' + observedNumber(coverage.providerReportedTotal) +
        (coverage.partial === true ? ' · 结果不完整' : coverage.partial === false ? '' : ' · 完整性未知') + '</div>' +
        (rejected ? '<div class="pr-meta">有 ' + rejected + ' 条来源因地址不安全不能打开</div>' : '') + (row.projectionTruncated ? '<div class="pr-meta">展示内容已按预算截断，完整结果以工具证据为准</div>' : '') + '</section>';
    }).join('') + (ex.webResultsOmitted ? '<p class="pr-meta">展示窗口另外省略 ' + observedNumber(ex.webResultsOmitted) + ' 次联网调用</p>' : ''));
    return '<div class="am-fold' + (open ? ' is-open' : '') + fold.cls + '" data-key="' + esc(key) + '"><button class="am-process-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '">联网来源 · ' + rows.length + ' 次调用</button>' + fold.body + '</div>';
  }

  // Only an explicit sequence from canonical events can establish interleaving.
  // Old thoughts/items/text buckets have no shared clock and stay on the legacy path.
  const activityViewCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function activityView(m, items) {
    const ex = m.execution || {};
    const rawAct = ex.activity;
    if (!Array.isArray(rawAct)) return null;
    const itemList = items || ex.items || [];
    const lastAct = rawAct.length ? rawAct[rawAct.length - 1] : null;
    if (activityViewCache) {
      const cached = activityViewCache.get(rawAct);
      if (cached && cached.status === m.status && cached.actLen === rawAct.length
        && cached.lastAct === lastAct && cached.lastText === (lastAct && lastAct.text)
        && cached.itemsRef === itemList && cached.itemsLen === itemList.length
        && cached.finalText === ex.finalText && cached.mFinalText === m.finalText
        && cached.mText === m.text && cached.finalActId === ex.finalActivityId
        && cached.finalActIds === ex.finalActivityIds && cached.coverage === ex.activityCoverage) {
        return cached.result;
      }
    }
    const byItem = new Map();
    for (let i = 0; i < itemList.length; i++) byItem.set(itemList[i].id, itemList[i]);
    const rows = new Map();
    for (let i = 0; i < rawAct.length; i++) {
      const raw = rawAct[i];
      if (!raw || typeof raw.id !== 'string' || !raw.id || !Number.isSafeInteger(raw.sequence) || raw.sequence < 0
        || (raw.type !== 'thought' && raw.type !== 'text' && raw.type !== 'tool')
        || (raw.type === 'tool' ? !byItem.has(raw.itemId) : typeof raw.text !== 'string')) return null;
      const key = raw.type === 'tool' ? 'tool:' + raw.itemId : raw.type + ':' + raw.id;
      const first = rows.get(key);
      rows.set(key, { ...raw, id: first ? first.id : raw.id, sequence: first ? first.sequence : raw.sequence });
    }
    const ordered = [...rows.values()].sort((a, b) => a.sequence - b.sequence);
    const hasFinal = Object.prototype.hasOwnProperty.call(ex, 'finalText') && typeof ex.finalText === 'string';
    const coverage = ex.activityCoverage || {};
    const omittedFinal = coverage.answerTextOmitted === true && coverage.answerMappingComplete === true;
    const fullFinal = hasFinal ? ex.finalText : omittedFinal && typeof m.finalText === 'string' ? m.finalText : null;
    const finalIds = new Set();
    if (m.status === 'completed' && (hasFinal || omittedFinal) && fullFinal !== '') {
      const declared = Array.isArray(ex.finalActivityIds) ? ex.finalActivityIds : typeof ex.finalActivityId === 'string' ? [ex.finalActivityId] : [];
      declared.forEach(id => { if (ordered.some(row => row.type === 'text' && row.id === id)) finalIds.add(id); });
      if (!declared.length) {
        const matching = ordered.filter(row => row.type === 'text' && row.phase === 'final' && row.text === ex.finalText).pop();
        if (matching) finalIds.add(matching.id);
      }
    }
    const textOf = row => hasFinal && ex.finalText === '' && (row.phase === 'final' || row.id === ex.finalActivityId || Array.isArray(ex.finalActivityIds) && ex.finalActivityIds.includes(row.id)) ? '' : row.text;
    let latestText = null;
    for (let i = ordered.length - 1; i >= 0; i--) {
      const row = ordered[i];
      if (row.type === 'text' && textOf(row)) { latestText = row; break; }
    }
    const tail = ordered[ordered.length - 1];
    const result = { rows: ordered, byItem, finalIds, textOf, latestText, textAtTail: !!(latestText && tail === latestText), coverage,
      fullFinalCopy: m.status === 'completed' && typeof fullFinal === 'string' && !!fullFinal && replyText(m) === fullFinal };
    if (activityViewCache) {
      activityViewCache.set(rawAct, {
        status: m.status, actLen: rawAct.length, lastAct, lastText: lastAct && lastAct.text,
        itemsRef: itemList, itemsLen: itemList.length, finalText: ex.finalText, mFinalText: m.finalText,
        mText: m.text, finalActId: ex.finalActivityId, finalActIds: ex.finalActivityIds, coverage: ex.activityCoverage,
        result
      });
    }
    return result;
  }

  function liveActivityText(m) {
    const activity = activityView(m);
    if (!activity) return null;
    const visible = activity.rows.filter(row => row.type !== 'thought' || m.showThoughts !== false);
    const running = visible.filter(row => row.type === 'tool' && isRun(activity.byItem.get(row.itemId).status));
    const row = running[running.length - 1] || visible[visible.length - 1];
    if (!row) return '';
    const line = value => String(value || '').trim().split('\n').map(value => value.trim()).filter(Boolean).pop() || '';
    if (row.type === 'thought') return row.text ? '思考摘要：' + line(row.text).slice(-160) : '';
    if (row.type === 'text') return activity.textOf(row) ? '阶段说明：' + line(browserNoticeText(m, activity.textOf(row))).slice(-160) : '';
    const item = activity.byItem.get(row.itemId), progress = typeof item.progress === 'string' ? line(item.progress) : '';
    if (isRun(item.status) && progress) return '工具进度：' + progress.slice(-160);
    const parts = itemParts(item);
    const label = isRun(item.status) ? '正在执行：' : isFail(item.status) ? '工具失败：'
      : ['completed', 'done'].includes(item.status) ? '已完成工具：' : ['cancelled', 'interrupted', 'stopped'].includes(item.status) ? '工具已中断：' : '工具记录：';
    return label + (parts.obj || parts.verb || '工具').slice(0, 160);
  }

  const TASK_LIST_SVG = '<svg class="task-list-ic" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.1 4.6l1.35 1.35 2.45-2.6M2.1 10.7l1.35 1.35 2.45-2.6M8.2 4.7h5.6M8.2 10.8h5.6" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const LEADING_THINK_UI_RE = /^\s*<(thinking|think)\b[^>]*>/i;
  const CLOSED_THINK_UI_RE = /^\s*<(thinking|think)\b[^>]*>([\s\S]*?)<\/\1>\s*/i;
  const ENG_PROSE_UI_RE = /(?:\b[A-Za-z]{2,}\b[\s,;:.'"-]+){4,}/;
  const MULTI_ENG_UI_RE = /(?:\b[A-Za-z]{3,}\b\s+){3,}/;
  function splitInlineThinkingUi(raw) {
    if (typeof raw !== 'string' || !LEADING_THINK_UI_RE.test(raw)) {
      return { hasInlineThinking: false, thought: '', text: typeof raw === 'string' ? raw : '' };
    }
    let rest = raw, matchedClosed = false;
    const thoughts = [];
    while (LEADING_THINK_UI_RE.test(rest)) {
      const closed = CLOSED_THINK_UI_RE.exec(rest);
      if (!closed) break;
      matchedClosed = true;
      if (closed[2] && closed[2].trim()) thoughts.push(closed[2].trim());
      rest = rest.slice(closed[0].length);
    }
    if (matchedClosed && !LEADING_THINK_UI_RE.test(rest)) {
      return { hasInlineThinking: true, thought: thoughts.join('\n\n'), text: rest.replace(/^\s+/, '') };
    }
    const body = rest.replace(LEADING_THINK_UI_RE, '').replace(/^\r?\n/, '');
    let splitIdx = -1;
    if (ENG_PROSE_UI_RE.test(body)) {
      const boundaryRe = /[.!?\n][ \t]*([\u4e00-\u9fff])/g;
      let m;
      while ((m = boundaryRe.exec(body)) !== null) {
        const idx = m.index + m[0].length - 1;
        const before = body.slice(0, idx).trim(), after = body.slice(idx).trim();
        if (!after || !ENG_PROSE_UI_RE.test(before)) continue;
        if (/["“”]$/.test(after) || MULTI_ENG_UI_RE.test(after)) continue;
        splitIdx = idx;
        break;
      }
    }
    if (splitIdx > 0) {
      const th = body.slice(0, splitIdx).trim();
      if (th) thoughts.push(th);
      return { hasInlineThinking: true, thought: thoughts.join('\n\n'), text: body.slice(splitIdx).trim() };
    }
    if (body.trim()) thoughts.push(body.trim());
    return { hasInlineThinking: true, thought: thoughts.join('\n\n'), text: '' };
  }
  // Codex can concatenate a standalone browser result and adjacent commentary.
  // Keep its actual headline, including connection failures, as plain prose.
  // This is display-only. A notice is not evidence of a tool call.
  function browserNoticeText(m, raw) {
    if (m.engine !== 'codex' || m.role !== 'agent' || !raw.includes('::browser-complete{title="')) return raw;
    let fence = '', ticks = 0;
    return raw.split('\n').map((line, index, lines) => {
      const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (fm && fm[1].startsWith(fence) && !line.slice(fm[0].length).trim()) fence = '';
        return line;
      }
      if (fm) { fence = fm[1]; ticks = 0; return line; }
      if (!line.trim()) { ticks = 0; return line; }
      if (/^(?: {4}| {0,3}[\t>])/.test(line)) return line;
      let lastEnd = -1;
      return line.replace(/`+|::browser-complete\{title="([\p{L}\p{M}\p{N} _.,!?;:，。！？；：、（）()—…“”‘’·'&%+\/-]{1,256})"\}/gu, (token, title, at) => {
        if (!title) {
          if (!ticks || ticks === token.length) ticks = ticks ? 0 : token.length;
          return token;
        }
        if (ticks || !title.trim() || at && at !== lastEnd && !/[\s。！？.!?]/.test(line[at - 1])) return token;
        const before = at === lastEnd ? '' : at ? '\n\n' : index && lines[index - 1].trim() ? '\n' : '';
        lastEnd = at + token.length;
        const after = lastEnd < line.length ? '\n\n' : lines[index + 1]?.trim() ? '\n' : '';
        return before + title.trim() + after;
      });
    }).join('\n');
  }
  // Antigravity CLI 启动蜂群时常附带终端快捷键提示，在彗心 GUI 内无对应终端快捷键，仅在非代码块区域干净移除
  const SWARM_CLI_BOARD_LINE_RE = /^[ \t]*`?Run\s+`?\/swarm\s+board`?(?:\s*\([^)\n]*(?:shortcut|alt\+s)[^)\n]*\))?\s+to\s+open\s+the\s+live\s+board\.?`?[ \t]*$/i;
  function stripSwarmCliBoilerplate(text) {
    const raw = typeof text === 'string' ? text : '';
    if (!raw || raw.indexOf('/swarm') < 0) return raw;
    const lines = raw.split(/\r?\n/);
    const out = [];
    let fence = null;
    let removed = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fm = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (fm) {
        const ch = fm[1][0], len = fm[1].length;
        if (!fence) fence = { ch, len };
        else if (fence.ch === ch && len >= fence.len && /^[ \t]*$/.test(line.slice(fm[0].length))) fence = null;
        out.push(line);
        continue;
      }
      if (!fence && SWARM_CLI_BOARD_LINE_RE.test(line)) {
        removed = true;
        if (out.length && !out[out.length - 1].trim()) out.pop();
        continue;
      }
      out.push(line);
    }
    if (!removed) return raw;
    return out.join('\n').replace(/^\n+|\n+$/g, '').trim();
  }
  // Older failed messages may only have the original Codex error envelope.
  function codexModelRejected(message, task) {
    if ((message.engine || task?.input?.engine) !== 'codex') return false;
    if ([message.errorCode, task?.errorCode].some(code => code === 'MODEL_UNAVAILABLE' || code === 'TEAM_MODEL_NOT_LISTED')) return true;
    const raw = message.error || task?.error;
    if (typeof raw !== 'string' || !/model_not_found|model_not_in_accessible_catalog/.test(raw)) return false;
    try {
      const body = JSON.parse(raw.replace(/^\s*(?:HTTP\s+)?\d{3}\s+/, ''));
      const error = body?.error || body;
      return error?.code === 'model_not_found' || error?.subreason === 'model_not_in_accessible_catalog';
    } catch { return false; }
  }
  function lastCodexModelRefusal(session, memberId) {
    if (!session?.id) return null;
    const last = M.lastAgent(session);
    if (!last?.id || last.engine !== 'codex' || last.status !== 'failed') return null;
    const task = last.taskId && M.task(last.taskId);
    const member = task?.input && Object.hasOwn(task.input, 'memberId') ? task.input.memberId
      : last.memberId ?? task?.memberId ?? session.memberId;
    if ((member ?? null) !== (memberId ?? null)) return null;
    if ([last.errorCode, task?.errorCode].includes('TEAM_MODEL_NOT_LISTED')) return null;
    const nativeId = last.nativeRun?.nativeId || last.nativeId;
    if (nativeId && session.nativeIds?.codex && nativeId !== session.nativeIds.codex) return null;
    const model = last.requestedModel || task?.input?.model || last.model;
    if (!model || !codexModelRejected(last, task)) return null;
    return { model, key: JSON.stringify([session.id, member ?? null, last.id, model]) };
  }
  function friendlyProviderError(rawError) {
    const s = String(rawError || '');
    if (/claude refusal\s*\(reasoning_extraction\)|reasoning_extraction/i.test(s)) {
      return '上游模型通道拦截了思考链回传（reasoning_extraction）；已自动清理历史思考标签，可直接点击「续办」重试或继续发送消息';
    }
    const statusJson = s.match(/^\s*(5\d\d|408|429)\s+(\{[\s\S]+\})\s*$/);
    if (statusJson) {
      try {
        const code = Number(statusJson[1]);
        const obj = JSON.parse(statusJson[2]);
        if (obj && typeof obj === 'object' && (obj.cloudflare_error || obj.ray_id || obj.zone || /cloudflare/i.test(String(obj.type || obj.footer || '')))) {
          const zone = obj.zone ? ' · ' + obj.zone : '';
          const reason = code === 520 ? '源站返回空响应或连接闪断'
            : code === 522 || code === 524 ? '源站连接或响应超时'
            : code === 502 || code === 503 || code === 504 ? '上游网关暂不可用或响应超时'
            : (obj.title || obj.error_name || '网关临时异常');
          return '上游网关临时波动（Cloudflare HTTP ' + code + zone + '：' + reason + '）；可直接点击「续办」从当前进度继续（原始报文见下方诊断详情）';
        }
      } catch (_) {}
    }
    if (/^\s*(?:5\d\d\s+)?(?:<!DOCTYPE html|<html[\s>])/i.test(s) && /cloudflare|bad gateway|gateway time-?out|error\s+5\d\d/i.test(s)) {
      const mCode = s.match(/\b(5\d\d)\b/);
      return '上游网关临时波动（HTTP ' + (mCode ? mCode[1] : '5xx') + '）；可直接点击「续办」从当前进度继续（原始报文见下方诊断详情）';
    }
    return s;
  }

  function turnPlanCardHtml(plan, m, ui, streaming) {
    if (!plan || !plan.steps || !plan.steps.length) return '';
    const done = plan.steps.filter((x) => x.status === 'completed').length;
    const allDone = done === plan.steps.length && !streaming;
    const key = m.id + ':plan';
    const open = ui[key] != null ? !!ui[key] : !allDone;
    const f = foldBody(key, open, () => '<div class="am-plan-card-body"><ol class="am-plan-list">' + plan.steps.map((x, i) => {
      const k = x.status === 'completed' ? 'done' : (x.status === 'in_progress' || x.status === 'inProgress') ? 'live' : 'todo';
      const c = track(key + ':' + i, k);
      const moved = c.ms < SETTLE && c.from != null;
      const stepText = x.step || x.title || '';
      return '<li class="is-' + k + (moved ? ' is-' + k + '-now' : '') + '"' + (moved ? tStyle(c.ms) : '') + '><span class="pl-mark">' +
        (k === 'done' ? MH.icon('check') : k === 'live' ? '<span class="spinner spinner-sm" role="img" aria-label="进行中"></span>' : '<span class="pl-dot" aria-hidden="true"></span>') + '</span><span class="pl-text' + (k === 'live' ? ' shimmer' : '') + '">' + esc(stepText) + '</span></li>';
    }).join('') + '</ol></div>');
    const cc = track(key + ':count', done);
    return '<div class="am-plan am-plan-card am-fold' + (open ? ' is-open' : '') + (!open ? ' is-compact' : '') + f.cls + '" data-key="' + esc(key) + '">' +
      '<button class="am-plan-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '">' +
      '<span class="am-fold-glyph">' + TASK_LIST_SVG + '</span><span class="am-fold-label">目标任务</span>' +
      '<span class="am-plan-count' + (cc.ms < SETTLE && cc.from != null ? ' is-bump' : '') + '"' + (cc.ms < SETTLE && cc.from != null ? tStyle(cc.ms) : '') + '>' + done + ' / ' + plan.steps.length + '</span>' +
      MH.icon('chevron-right', 'pr-chev') + '</button>' + f.body + '</div>';
  }

  const mentionSpace = s => s?.spaceId ? MH.spaces?.byId?.(s.spaceId) : null;
  function activityHtml(m, ctx, activity, proposalScope, fileScope, inlineBlocks) {
    const ui = ctx.ui, s = ctx.session;
    const blocks = inlineBlocks || {};
    let placedPlan = !blocks.planHtml, placedSubs = !blocks.subagentsHtml;
    const isSubTool = it => !!(it && ((it.collaboration && (it.collaboration.source === 'pi-managed' || it.collaboration.source === 'claude-native' || it.collaboration.source === 'antigravity-native' || it.collaboration.source === 'codex-native')) || /^(?:mh_delegate_tasks|mh_spawn_agent|mh_wait_agents)$/.test(it.type || it.kind || '') || /^(?:Run\s+)?(?:swarm|read_board|post_message|swarm_wait)$/i.test(String(it.title || it.summary || '').trim())));
    const isPlanTool = it => !!(it && /^(?:mh_plan_write|plan)$/.test(it.type || it.kind || ''));
    const streaming = m.status === 'streaming' || m.status === 'stopping';
    const failed = m.status === 'failed' || m.status === 'interrupted';
    const autoCollapse = M.settings.autoCollapse !== false;
    const attrs = row => ' data-activity-id="' + esc(row.id) + '" data-activity-type="' + row.type + '"';
    let html = '';
    const coverage = activity.coverage;
    const notices = [];
    if (Number.isSafeInteger(coverage.omittedEntries) && coverage.omittedEntries > 0) notices.push('已省略 ' + coverage.omittedEntries + ' 条较早活动');
    if (Number.isSafeInteger(coverage.truncatedTextChars) && coverage.truncatedTextChars > 0) notices.push('活动文本已截取，省略了 ' + coverage.truncatedTextChars + ' 个字符');
    if (coverage.answerMappingComplete === false) notices.push('答复与活动片段的对应关系未能完整核对');
    if (coverage.answerTextOmitted === true) notices.push('完整答复未包含在活动投影中');
    if (coverage.complete === false && !notices.length) notices.push('活动记录可能不完整');
    if (notices.length) html += '<div class="am-activity-notice" role="note" data-activity-coverage>' + esc(notices.join('；') + '。') + '</div>';
    const thoughtRowsCount = activity.rows.filter(r => r.type === 'thought' && r.text && r.text.trim()).length;
    const msgDur = !streaming ? durationOf(m) : null;
    for (let i = 0; i < activity.rows.length; i++) {
      const row = activity.rows[i];
      if (row.type === 'thought') {
        if (m.showThoughts === false || !row.text.trim()) continue;
        const key = m.id + ':activity:' + row.id + ':thoughts';
        const live = streaming && i === activity.rows.length - 1;
        const open = ui[key] != null ? ui[key] : failed || !autoCollapse;
        const latestLine = row.text.trim().split('\n').map(line => line.replace(/^[#>*\-\d.\s`]+|\*\*|__/g, '').trim()).filter(Boolean).pop() || '';
        const thoughtTitle = live ? '正在思考…' : (thoughtRowsCount === 1 && msgDur ? (thoughtElapsedLabel(msgDur) || '思考过程') : '思考过程');
        const body = foldBody(key, open, () => thoughtBodyHtml(row.text, key, ui, {
          proposalScope: proposalScope('activity:' + row.id),
          fileScope,
          noticeHtml: row.textTruncated ? '<p class="am-activity-notice">思考过程仅显示末尾 ' + row.text.length + ' 个字符。</p>' : '',
        }));
        html += '<div class="am-thought am-fold' + (open ? ' is-open' : '') + (live ? ' is-live' : '') + body.cls + '" data-key="' + esc(key) + '"' + attrs(row) + '>' +
          '<button class="am-thought-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + !!open + '" aria-label="思考过程">' +
          '<span class="am-fold-label' + (live ? ' shimmer' : '') + '">' + esc(thoughtTitle) + '</span>' +
          (!open && latestLine ? '<span class="am-fold-sum">' + esc(latestLine.slice(-72)) + '</span>' : '') + MH.icon('chevron-right', 'pr-chev') + '</button>' + body.body + '</div>';
      } else if (row.type === 'text') {
        const rawValue = activity.textOf(row);
        if (!rawValue) continue;
        const split = splitInlineThinkingUi(rawValue);
        const value = browserNoticeText(m, stripSwarmCliBoilerplate(split.text));
        if (split.hasInlineThinking && split.thought && m.showThoughts !== false) {
          const tKey = m.id + ':activity:' + row.id + ':inline-thoughts';
          const tLive = streaming && !value && i === activity.rows.length - 1;
          const tOpen = ui[tKey] != null ? !!ui[tKey] : (tLive || !autoCollapse);
          const latestLine = split.thought.trim().split('\n').map(line => line.replace(/^[#>*\-\d.\s`]+|\*\*|__/g, '').trim()).filter(Boolean).pop() || '';
          const tTitle = tLive ? '正在思考…' : '思考过程';
          const tBody = foldBody(tKey, tOpen, () => thoughtBodyHtml(split.thought, tKey, ui, {
            proposalScope: proposalScope('activity:' + row.id + ':thought'),
            fileScope,
          }));
          html += '<div class="am-thought am-fold' + (tOpen ? ' is-open' : '') + (tLive ? ' is-live' : '') + tBody.cls + '" data-key="' + esc(tKey) + '">' +
            '<button class="am-thought-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(tKey) + '" aria-expanded="' + !!tOpen + '" aria-label="思考过程">' +
            '<span class="am-fold-label' + (tLive ? ' shimmer' : '') + '">' + esc(tTitle) + '</span>' +
            (!tOpen && latestLine ? '<span class="am-fold-sum">' + esc(latestLine.slice(-72)) + '</span>' : '') + MH.icon('chevron-right', 'pr-chev') + '</button>' + tBody.body + '</div>';
        }
        if (!value) continue;
        const phase = activity.finalIds.has(row.id) ? 'final' : row.phase === 'final' ? 'partial' : ['commentary', 'partial'].includes(row.phase) ? row.phase : 'unknown';
        if (phase === 'final') {
          if (!placedPlan) { html += blocks.planHtml; placedPlan = true; }
          if (!placedSubs) { html += blocks.subagentsHtml; placedSubs = true; }
        }
        const latest = activity.latestText === row;
        const live = m.status === 'streaming' && latest && activity.textAtTail && ctx.streamActive === true;
        const truncated = row.textTruncated ? '<div class="am-activity-notice" role="note">仅显示末尾 ' + value.length + ' 个字符。' +
          (phase === 'final' && activity.fullFinalCopy ? '复制可取得完整最终答复。' + copyBtn(m.id, '复制完整最终答复') : '此活动文本已截取。') + '</div>' : '';
        html += '<div class="' + (latest ? 'am-text' : 'am-activity-text') + (live ? ' is-streaming' : '') + '"' + attrs(row) + ' data-activity-phase="' + phase + '">' +
          truncated + md(value, { proposalScope: proposalScope('activity:' + row.id), fileScope, mentionSpace: mentionSpace(s) }) + '</div>';
      } else {
        const group = [row];
        while (i + 1 < activity.rows.length && activity.rows[i + 1].type === 'tool') group.push(activity.rows[++i]);
        const isLastActivityChunk = i === activity.rows.length - 1;
        // Split consecutive tool entries ONLY at image / browser boundaries so command/general runs stay grouped cleanly (Image 2 & Image 4).
        const clusters = [];
        for (let gi = 0; gi < group.length; gi++) {
          const entry = group[gi];
          const item = activity.byItem.get(entry.itemId);
          const vKind = toolVisualKind(item, s);
          const bucket = (vKind === 'image' || vKind === 'browser') ? vKind : 'default';
          const prev = clusters[clusters.length - 1];
          if (prev && prev.bucket === bucket) {
            prev.entries.push(entry);
            prev.tools.push(item);
          } else {
            clusters.push({ bucket, entries: [entry], tools: [item] });
          }
        }
        clusters.forEach((cluster, ci) => {
          const cEntries = cluster.entries;
          const cTools = cluster.tools;
          const key = m.id + ':activity:' + cEntries[0].id + ':process';
          const live = streaming && cTools.some(item => isRun(item.status));
          const isTailCluster = isLastActivityChunk && ci === clusters.length - 1;
          if (cluster.bucket === 'browser') {
            html += '<div class="am-activity-tool"' + attrs(cEntries[0]) + '>' + browserActivityInlineHtml(cTools, key, m.id, ui, s, streaming) + '</div>';
          } else if (cluster.bucket === 'image') {
            const imgs = cTools.map(item => viewedImageOf(item, s)).filter(Boolean);
            const open = ui[key] != null ? ui[key] : (live || imgs.length <= 6 || !autoCollapse);
            const titleText = '已查看 ' + imgs.length + ' 张图像';
            const body = foldBody(key, open, () => imageStripHtml(imgs));
            html += '<div class="am-process am-fold is-images' + (open ? ' is-open' : '') + (live ? ' is-live' : '') + body.cls + '" data-key="' + esc(key) + '">' +
              '<button class="am-process-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + !!open + '">' +
              '<span class="am-fold-glyph">' + MH.icon('image', 'am-fold-ic') + '</span>' +
              '<span class="am-fold-text">' + esc(titleText) + '</span>' + MH.icon('chevron-right', 'pr-chev') + '</button>' + body.body + '</div>';
          } else {
            const allCmd = cTools.length > 0 && cTools.every(isCommandItem);
            const open = ui[key] != null ? ui[key] : live || (streaming && isTailCluster) || failed || !autoCollapse;
            const summary = allCmd ? (open || cTools.length === 1 ? '运行了命令' : '运行了 ' + cTools.length + ' 条命令') : processSummary(cTools, m, s);
            const glyphIcon = allCmd ? 'terminal' : 'layers';
            const body = foldBody(key, open, () => processListHtml(
              cEntries,
              key,
              m.id,
              ui,
              (entry) => '<div class="am-activity-tool"' + attrs(entry) + '>' + itemRow(activity.byItem.get(entry.itemId), m.id, ui, s, streaming, failed) + '</div>',
              (entry) => activity.byItem.get(entry.itemId)
            ));
            html += '<div class="am-process am-fold' + (allCmd ? ' is-cmds' : '') + (open ? ' is-open' : '') + (live ? ' is-live' : '') + body.cls + '" data-key="' + esc(key) + '">' +
              '<button class="am-process-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + !!open + '">' +
              '<span class="am-fold-glyph">' + MH.icon(glyphIcon, 'am-fold-ic') + '</span>' + (live ? '<span class="am-fold-label shimmer">正在执行</span>' : '') +
              '<span class="am-fold-text">' + esc(summary) + '</span>' + MH.icon('chevron-right', 'pr-chev') + '</button>' + body.body + '</div>';
          }
        });
        const tools = group.map(entry => activity.byItem.get(entry.itemId));
        if (!placedPlan && tools.some(isPlanTool)) { html += blocks.planHtml; placedPlan = true; }
        if (!placedSubs && tools.some(isSubTool)) { html += blocks.subagentsHtml; placedSubs = true; }
      }
    }
    // Keep inspectable facts that lack a placement, without pretending to know
    // their position among canonical activity or duplicating referenced tools.
    const placed = new Set(activity.rows.filter(row => row.type === 'tool').map(row => row.itemId));
    const unplaced = [...activity.byItem.values()].filter(item => !placed.has(item.id));
    if (unplaced.length) {
      const key = m.id + ':activity:unplaced';
      const open = ui[key] != null ? ui[key] : failed || !autoCollapse;
      const body = foldBody(key, open, () => processListHtml(
        unplaced,
        key,
        m.id,
        ui,
        (item) => itemRow(item, m.id, ui, s, streaming, failed),
        (item) => item
      ));
      html += '<div class="am-process am-fold' + (open ? ' is-open' : '') + body.cls + '" data-key="' + esc(key) + '"><button class="am-process-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + !!open + '">其他工具记录（未提供顺序）' + MH.icon('chevron-right', 'pr-chev') + '</button>' + body.body + '</div>';
    }
    if (!placedPlan) html += blocks.planHtml;
    if (!placedSubs) html += blocks.subagentsHtml;
    return html;
  }

  function contextTokensValue(cu) {
    if (!cu || typeof cu !== 'object') return 0;
    const raw = cu.usedTokens != null ? cu.usedTokens : (cu.totalTokens != null ? cu.totalTokens : cu.inputTokens);
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  function latestContextTokensFor(s, m) {
    const direct = contextTokensValue(m && m.contextUsage);
    if (direct > 0) return direct;
    const sessionLevel = contextTokensValue(s && s.contextUsage);
    if (sessionLevel > 0) return sessionLevel;
    const list = s && Array.isArray(s.messages) ? s.messages : null;
    if (!list || !list.length) return 0;
    const targetEngine = (m && m.engine) || (s && s.engine) || '';
    const targetMember = (m && m.memberId) || '';
    const hasNativeSlot = !!(s && s.nativeIds && targetEngine && Object.prototype.hasOwnProperty.call(s.nativeIds, targetEngine));
    const currentNativeId = (m && (m.nativeId || (m.nativeRun && m.nativeRun.nativeId)))
      || (hasNativeSlot ? s.nativeIds[targetEngine] : null)
      || (s && s.engine === targetEngine ? s.nativeId : null)
      || '';
    const nativeResetToNull = !currentNativeId && hasNativeSlot && s.nativeIds[targetEngine] === null;
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (!msg || msg.role !== 'agent') continue;
      if (m && (msg === m || (m.id && msg.id === m.id))) continue;
      const msgEngine = msg.engine || (msg.contextUsage && msg.contextUsage.engine) || '';
      if (targetEngine && msgEngine !== targetEngine) continue;
      if (targetMember && msg.memberId !== targetMember) continue;
      const msgNativeId = msg.contextUsage && typeof msg.contextUsage.nativeSessionId === 'string' ? msg.contextUsage.nativeSessionId : '';
      if (msgNativeId) {
        if (nativeResetToNull) continue;
        if (currentNativeId && msgNativeId !== currentNativeId) continue;
      }
      const tok = contextTokensValue(msg.contextUsage);
      if (tok > 0) return tok;
    }
    return 0;
  }
  function countSessionImages(s, m) {
    const list = s && Array.isArray(s.messages) ? s.messages : null;
    if (!list || !list.length) return 0;
    let total = 0;
    for (let i = 0; i < list.length; i++) {
      const msg = list[i];
      if (!msg) continue;
      if (m && (msg === m || (m.id && msg.id === m.id))) break;
      if (!Array.isArray(msg.attachments)) continue;
      for (let j = 0; j < msg.attachments.length; j++) {
        const a = msg.attachments[j];
        if (a && a.kind === 'image') total++;
      }
    }
    return total;
  }

  function agentHtml(m, ctx) {
    const s = ctx.session;
    const t = taskOf(m);
    const status = replyStatus(m, s, t);
    if (status !== m.status) m = { ...m, status };
    const ui = ctx.ui;
    const st = ctx.step;
    const ex = m.execution || {};
    const proposalScope = (part) => JSON.stringify([s && s.id || '', m.id || '', part]);
    const fileScope = messageFileScope(m, s);
    let items = (ex.items || []).slice();
    if (!items.length && (m.tools || []).length) items = legacyItems(m);
    const activity = activityView(m, items);
    const streaming = m.status === 'streaming' || m.status === 'stopping';
    const pendingStart = status === 'queued' || status === 'awaiting-lane';
    const unstartedRestartPaused = !m.startedAt && !m.turnId && !(t && t.startedAt) && (
      m.deliveryState === 'not_delivered'
      || m.deliveryState === 'queued'
      || !!(t && t.status === 'paused' && ['restart', 'shutdown'].includes(t.pausedReason))
    );
    const neverStartedModel = !m.startedAt && !m.turnId && !m.confirmedModel && (
      m.deliveryState === 'not_delivered'
      || (!streaming && !pendingStart && unstartedRestartPaused)
    );
    const sourceId = m.sourceConnectionId || (s && s.sourceConnectionId);
    const evidence = modelEvidence(m, t);
    let model = neverStartedModel && evidence.model && evidence.source === 'legacy'
      ? (modelLabel(m.engine, evidence.model, sourceId) || evidence.model)
      : modelEvidenceText({ ...evidence, model: modelLabel(m.engine, evidence.model, sourceId) });
    // 引擎没回报实际模型（中断、失败或 Pi 没收到模型事件）：不写「模型未知」，显示这一轮请求的模型并标明「未确认」，
    // 仍然不把请求值当成实际运行的模型；从未真正发起调用的排队/重启待续办占位气泡则直接显示干净的模型名，不挂多余「（未确认）」
    if (!evidence.model) {
      const tk = t;
      const asked = m.requestedModel || (tk && (tk.requestedModel || tk.model || (tk.input && tk.input.model))) || m.model ||
        (s && (!s.engine || s.engine === m.engine) ? s.model : '') || '';
      if (asked) {
        const baseLabel = modelLabel(m.engine, asked, sourceId) || asked;
        model = neverStartedModel ? baseLabel : baseLabel + (streaming || pendingStart ? '（待确认）' : '（未确认）');
      } else if (neverStartedModel) {
        model = '';
      }
    }
    const effort = m.effort || m.confirmedEffort || m.requestedEffort;
    const interrupted = m.status === 'interrupted';
    const unstartedPauseCard = (interrupted || m.status === 'paused') && unstartedRestartPaused;
    const failed = !interrupted && !unstartedPauseCard && (m.status === 'failed' || (!!m.error && !streaming));
    // 同一步已经重试过：这一条是旧的那次，头部不再显示步骤现在的状态，也不再给重试按钮
    const superseded = !!(st && st.step && st.step.taskId && m.taskId && st.step.taskId !== m.taskId);

    // 这一轮现在处在哪个阶段（等第一个字 / 有内容在输出 / 正在停止 / 已结束），以及是不是刚切过来：头部状态行、图块光环、收尾过渡都看它
    let legacyText = m.text || replyText(m);
    // Older Codex snapshots concatenated progress and the final reply.
    // Separate only a known exact suffix, without guessing choices from prose.
    if (!activity && m.engine === 'codex' && m.status === 'completed' && m.finalText
      && legacyText.length > m.finalText.length && legacyText.endsWith(m.finalText)) {
      const progress = legacyText.slice(0, -m.finalText.length);
      if (/\n[ \t]*[-*•] [^\n]+$/.test(progress) && !m.finalText.startsWith('\n')) {
        legacyText = progress + '\n\n' + m.finalText;
      }
    }
    const legacySplit = !activity && legacyText ? splitInlineThinkingUi(legacyText) : { hasInlineThinking: false, thought: '', text: legacyText };
    const shownLegacyText = activity ? '' : browserNoticeText(m, stripSwarmCliBoilerplate(legacySplit.text));
    const thoughts = (ex.thoughts || []).map((x) => x.text).concat(legacySplit.hasInlineThinking && legacySplit.thought ? [legacySplit.thought] : []).filter(Boolean).join('\n\n').trim();
    const managedPlan = s && s.managedPlan && Array.isArray(s.managedPlan.steps) && s.managedPlan.steps.length
      && ((s.managedPlan.ownerTurnId && m.turnId === s.managedPlan.ownerTurnId) || (s.managedPlan.ownerTaskId && m.taskId === s.managedPlan.ownerTaskId))
      ? s.managedPlan : null;
    const plan = ex.plan && ex.plan.steps && ex.plan.steps.length ? ex.plan : managedPlan;
    const asks = (m.approvals || []).length + (m.userInputs || []).length + (m.interactionRequests || []).length;
    const hasManagedSubagents = !!(s && s.managedInvocations && m.turnId && Object.values(s.managedInvocations).some(rec => rec && rec.parentTurnId === m.turnId));
    const swarmBlockHtml = turnSwarmCardHtml(m, s, items);
    const visible = (activity ? activity.rows.some(row => row.type === 'tool' || row.type === 'text' && stripSwarmCliBoilerplate(activity.textOf(row)) || row.type === 'thought' && row.text && m.showThoughts !== false) : !!shownLegacyText || !!thoughts && m.showThoughts !== false) || items.length > 0 || !!plan || hasManagedSubagents || !!swarmBlockHtml || asks > 0;
    const webOutput = webEvidenceHtml(m, ex, ui);
    const observed = visible || webOutput || ex.turnDiff
      || (activity ? activity.rows.some(row => row.type === 'thought' && row.text) : legacyText || thoughts)
      || Number(m.usage?.outputTokens) > 0;
    const now = phaseOf(m, observed);
    const ph = track(m.id + ':phase', now);
    const phase = { now, from: ph.from, ms: ph.ms };
    // 刚从运行切到结束：整条回复不闪，操作行和变更卡片从下面轻轻浮上来（is-settled 带 --t，重绘时接着播）
    const settled = now === 'end' && ph.from && ph.from !== 'end' && ph.ms < SETTLE;

    let html = headHtml(m, ctx, { streaming, task: t, failed, interrupted: interrupted || unstartedPauseCard, unstartedPause: unstartedPauseCard, superseded, phase });
    // 团队步骤的原指令：头部「查看指令」展开后显示在这里
    if (st && st.user && ui[st.user.id + ':step']) {
      const key = st.user.id + ':step';
      html += '<div class="am-instr" data-key="' + esc(key) + '"><pre class="step-text">' + esc(st.user.text || '') + '</pre></div>';
    }
    html += '<div class="am-body">';

    // 思考、计划、过程：一行很淡的展开按钮（图标、一句话、箭头），没有盒子；展开后内容和文字对齐。
    // 开合用 grid-template-rows 平滑过渡（foldBody）；运行中的说法换成结束后的说法时交叉淡入（swapLabel）
    if (!activity && thoughts && m.showThoughts !== false) {
      const key = m.id + ':thoughts';
      const autoCollapse = M.settings.autoCollapse !== false;
      const live = streaming && !m.text;
      const open = ui[key] != null ? ui[key] : (live || failed || interrupted || !autoCollapse);
      const latestLine = (ex.thoughts || []).length ? String(ex.thoughts[ex.thoughts.length - 1].text || '').trim().split('\n').map((l) => l.replace(/^[#>*\-\d.\s`]+|\*\*|__/g, '').trim()).filter(Boolean).pop() || '' : '';
      const sum = !open && latestLine ? '<span class="am-fold-sum">' + esc(latestLine.slice(0, 72)) + '</span>' : '';
      const doneThoughtLabel = !live && durationOf(m) ? (thoughtElapsedLabel(durationOf(m)) || '思考过程') : '思考过程';
      const f = foldBody(key, open, () => thoughtBodyHtml(thoughts, key, ui, { proposalScope: proposalScope('thoughts'), fileScope }));
      html += '<div class="am-thought am-fold' + (open ? ' is-open' : '') + (live ? ' is-live' : '') + f.cls + '" data-key="' + esc(key) + '">' +
        '<button class="am-thought-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '" aria-label="思考过程">' +
        swapLabel(key + ':label', live ? '正在思考…' : doneThoughtLabel, live ? 'shimmer' : '') + sum + MH.icon('chevron-right', 'pr-chev') + '</button>' +
        f.body + '</div>';
    }

    const planBlockHtml = turnPlanCardHtml(plan, m, ui, streaming);
    const subagentsBlockHtml = turnSubagentsHtml(m, s, items);

    if (activity) {
      html += activityHtml(m, ctx, activity, proposalScope, fileScope, { planHtml: planBlockHtml, subagentsHtml: subagentsBlockHtml });
    } else {
      html += planBlockHtml;
      html += subagentsBlockHtml;
    }

    if (!activity && items.length) {
      const autoCollapse = M.settings.autoCollapse !== false;
      const viewedImgs = [];
      const browserItems = [];
      const standardItems = [];
      items.forEach((it) => {
        const vk = toolVisualKind(it, s);
        if (vk === 'image') viewedImgs.push(viewedImageOf(it, s));
        else if (vk === 'browser') browserItems.push(it);
        else standardItems.push(it);
      });
      if (standardItems.length) {
        const key = m.id + ':process';
        const open = ui[key] != null ? ui[key] : (streaming || failed || interrupted || !autoCollapse);
        const allCmd = standardItems.every(isCommandItem);
        const live = streaming && standardItems.some(it => isRun(it.status));
        const summary = processSummary(standardItems, m, s);
        const glyphIcon = allCmd ? 'terminal' : 'layers';
        // 结束后只写做了什么（「运行 1 条命令 · 修改 3 个文件」）；运行中前面是流光的「正在执行」，结束时它淡出、摘要留下
        const f = foldBody(key, open, () => processListHtml(
          standardItems,
          key,
          m.id,
          ui,
          (it) => itemRow(it, m.id, ui, s, streaming, failed || interrupted),
          (it) => it
        ));
        html += '<div class="am-process am-fold' + (allCmd ? ' is-cmds' : '') + (open ? ' is-open' : '') + (live ? ' is-live' : '') + f.cls + '" data-key="' + esc(key) + '">' +
          '<button class="am-process-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '" aria-label="' + esc((open ? '收起过程：' : '查看过程：') + summary) + '">' +
          '<span class="am-fold-glyph">' + MH.icon(glyphIcon, 'am-fold-ic') + '</span>' + swapLabel(key + ':label', live ? '正在执行' : '', 'shimmer') +
          '<span class="' + (live ? 'am-fold-sum' : 'am-fold-text') + '">' + esc(summary) + '</span>' + MH.icon('chevron-right', 'pr-chev') + '</button>' +
          f.body + '</div>';
      }
      if (viewedImgs.length) {
        const imgKey = m.id + ':images';
        const imgLive = streaming && viewedImgs.some(x => x && x.live);
        const imgOpen = ui[imgKey] != null ? ui[imgKey] : (imgLive || viewedImgs.length <= 6 || !autoCollapse);
        const imgTitle = '已查看 ' + viewedImgs.length + ' 张图像';
        const imgFold = foldBody(imgKey, imgOpen, () => imageStripHtml(viewedImgs));
        html += '<div class="am-process am-fold is-images' + (imgOpen ? ' is-open' : '') + (imgLive ? ' is-live' : '') + imgFold.cls + '" data-key="' + esc(imgKey) + '">' +
          '<button class="am-process-head am-fold-head" type="button" data-action="th-toggle" data-key="' + esc(imgKey) + '" aria-expanded="' + imgOpen + '">' +
          '<span class="am-fold-glyph">' + MH.icon('image', 'am-fold-ic') + '</span>' +
          '<span class="am-fold-text">' + esc(imgTitle) + '</span>' + MH.icon('chevron-right', 'pr-chev') + '</button>' + imgFold.body + '</div>';
      }
      if (browserItems.length) {
        html += browserActivityInlineHtml(browserItems, m.id + ':browser-tools', m.id, ui, s, streaming);
      }
    }

    // 审批与交互问答：正在输入框上方停靠展示的活跃问答只留一句轻提示，不重复画两张卡片
    (m.approvals || []).forEach((a) => { html += approvalCard(a, m, s, st); });
    (m.userInputs || []).forEach((request) => {
      if (ctx && ctx.dockedUserInputId && request.id === ctx.dockedUserInputId && request.status === 'pending' && M.isLiveMessage(m) && m.status !== 'stopping') {
        const count = Array.isArray(request.questions) ? request.questions.length : 1;
        html += '<div class="uq-docked-note">' + MH.icon('help-circle', 'ic-xs') + '<span>正在等你回答 ' + count + ' 个问题，请在下方问答卡中作答</span></div>';
      } else {
        html += userInputCard(request, m, s);
      }
    });
    (m.interactionRequests || []).forEach((request) => {
      if (ctx && ctx.dockedInteractionId && request.id === ctx.dockedInteractionId && request.status === 'pending' && M.isLiveMessage(m) && m.status !== 'stopping') {
        const q = questionnaireFromInteraction(request);
        const count = q ? q.questions.length : 1;
        html += '<div class="uq-docked-note">' + MH.icon('help-circle', 'ic-xs') + '<span>正在等你回答 ' + count + ' 个问题，请在下方问答卡中作答</span></div>';
      } else {
        html += interactionCard(request, m, s);
      }
    });

    // 正文
    // 流式输出时最后一段后面跟一个细光标；刚结束的那一下光标淡出（is-ending），不是一下消失
    if (!activity && shownLegacyText) html += '<div class="am-text' + (m.status === 'streaming' && ctx.streamActive === true ? ' is-streaming' : settled && ph.from === 'live' ? ' is-ending' : '') + '">' + md(shownLegacyText, { proposalScope: proposalScope('text'), fileScope, mentionSpace: mentionSpace(s) }) + '</div>';
    // Earlier slices of a steered turn have no independent completion,
    // duration, usage, changes, or retry/stop actions.
    if (m.steerFragment) {
      if (m.text) html += '<div class="am-foot"><span class="am-acts">' + copyBtn(m.id, '复制回复') + '</span></div>';
      const owner = messageProject(m) ? { ...s, project: messageProject(m) } : s;
      return '<div class="am" data-mid="' + esc(m.id) + '" data-file-message-id="' + esc(m.sourceReplyId || m.id) + '"' + fileOwnerAttrs(owner) + '>' + html + '</div></div>';
    }
    html += webOutput;

    // 变更汇总：一张浅灰底的轻卡片，整张可点；主信息是「改动了 N 个文件」，增删行数小一号退后。
    // 这一轮的改动被撤销过：标「已撤销」并变淡
    const facts = streaming ? { files: [], attempts: [] } : shownFileFacts(m, s);
    const panelRows = !streaming && s && MH.panel && MH.panel.turnFiles ? MH.panel.turnFiles(s.id, m.id) : null;
    const changed = streaming ? [] : (Array.isArray(panelRows) ? panelRows : facts.files);
    const capture = streaming ? null : (m.artifactCapture || (t && t.artifactCapture));
    const completeCapture = !streaming && !!capture && capture.basis === 'turn-workspace-snapshot' && capture.baselineStatus === 'complete' && capture.truncated !== true;
    const uncertainCapture = !streaming && !completeCapture && changed.length > 0;
    if (changed.length && !streaming) {
      // 完成卡片（参考 ChatGPT）：标题行「改动了 N 个文件 +a −d」+ 撤销 / 查看变更，下面逐个列文件，点文件在右栏打开。
      // 有后端快照时文件数和行数都以快照为准（和审阅区一致：快照还包括命令行里间接改动的文件）；快照没读到时先用执行记录
      const snap = s && MH.panel && MH.panel.turnStat ? MH.panel.turnStat(s.id, m.id) : null;
      const stat = snap || changed.reduce((total, f) => ({ adds: total.adds + (f.adds || 0), dels: total.dels + (f.dels || 0) }), { adds: 0, dels: 0 });
      const n = changed.length;
      const changeLabel = '改动了 ' + n + ' 个文件';
      const reverted = !!(t && t.revertedAt);
      const tip = reverted ? '这一轮的改动已在 ' + whenLabel(t.revertedAt) + ' 撤销'
        : uncertainCapture ? coverageNote(capture) + '列表来自执行记录，可能漏掉命令间接改动的文件。'
        : '轮前与轮后工作目录的净差异；同目录并发修改的归属无法单独确认';
      // 逐个文件：快照优先；没有快照时用执行记录里的补丁算每个文件的增删
      const rows = changed.filter(r => r.path);
      const canUndo = !reverted && !!t && !!(s && MH.panel && MH.panel.canRevert && MH.panel.canRevert(s.id, m.id));
      const fkey = m.id + ':files';
      const expanded = !!ui[fkey];
      const badge = { added: ['新建', 'is-add'], deleted: ['删除', 'is-del'], modified: ['', ''] };
      const fileRow = (r) => {
        const b = badge[r.status] || badge.modified;
        const sp = r.path.lastIndexOf('/');
        const openChangesOnly = r.status === 'deleted' || !canOpenProjectPath(r.path);
        return '<li class="am-ed-row"><button class="am-ed-file' + (r.status === 'deleted' ? ' is-deleted' : '') + '" type="button" data-action="' + (openChangesOnly ? 'th-open-changes' : 'th-open-file') + '" data-mid="' + esc(m.id) + '" data-path="' + esc(r.path) + '" data-file-source="workspace" data-file-revision="' + esc(s && s.rev || '') + '" title="' + esc(r.path) + '" data-tip="' + (openChangesOnly ? '在变更中查看' : '在右栏打开当前磁盘内容') + '">' +
          (MH.fileBadge ? MH.fileBadge(r.path) : '') +
          '<span class="am-ed-name">' + (sp > 0 ? '<span class="am-ed-dir">' + esc(r.path.slice(0, sp + 1)) + '</span>' : '') + esc(r.path.slice(sp + 1)) + '</span>' +
          (b[0] ? '<span class="am-ed-tag ' + b[1] + '">' + b[0] + '</span>' : '') +
          (r.adds || r.dels ? '<span class="pr-stat">' + (r.adds ? '<span class="is-add">+' + r.adds + '</span>' : '') + (r.dels ? '<span class="is-del">−' + r.dels + '</span>' : '') + '</span>' : '') + '</button>' +
          (r.artifactId ? '<button class="am-ed-snap" type="button" data-action="th-open-file-snapshot" data-path="' + esc(r.path) + '" data-artifact-id="' + esc(r.artifactId) + '" data-file-source="artifact" data-file-revision="' + esc(r.revision || r.artifactId) + '" aria-label="查看本轮快照" data-tip="查看本轮快照（可能不同于当前磁盘）">' + MH.icon('history', 'ic-sm') + '<span class="sr-only">查看本轮快照</span></button>' : '') + '</li>';
      };
      html += '<div class="am-changes am-edited' + (expanded ? ' is-open' : '') + (reverted ? ' is-reverted' : '') + '" role="group" aria-label="' + esc(changeLabel + (uncertainCapture ? '，改动范围未确认' : '') + (reverted ? '，已撤销' : '')) + '">' +
        '<div class="am-ed-head">' +
        '<button class="am-ed-main" type="button" ' + (rows.length
          ? 'data-action="th-toggle" data-key="' + esc(fkey) + '" aria-expanded="' + expanded + '"'
          : 'data-action="th-open-changes"') + ' data-mid="' + esc(m.id) + '" aria-label="' +
          esc((rows.length ? expanded ? '收起文件列表：' : '展开文件列表：' : '查看变更：') + changeLabel) + '" data-tip="' + esc(tip) + '">' +
        MH.icon('git-diff', 'am-changes-ic') + '<span class="am-changes-title">' + changeLabel + '</span>' +
        (stat.adds || stat.dels ? '<span class="pr-stat"><span class="is-add">+' + stat.adds + '</span><span class="is-del">−' + stat.dels + '</span></span>' : '') +
        (uncertainCapture && !reverted ? '<span class="am-changes-tag is-uncertain">可能不全</span>' : '') +
        (reverted ? '<span class="am-changes-tag">' + MH.icon('undo') + '已撤销</span>' : '') +
        (rows.length ? MH.icon('chevron-right', 'am-ed-chev') : '') + '</button>' +
        '<span class="am-ed-acts">' +
        (canUndo ? '<button class="am-ed-btn" type="button" data-action="th-revert" data-task="' + esc(t.id) + '" data-tip="把这一轮改动的文件恢复到改动之前（会先列出能安全撤销的文件）">撤销' + MH.icon('undo') + '</button>' : '') +
        '<button class="am-ed-btn is-primary" type="button" data-action="th-open-changes" data-mid="' + esc(m.id) + '">查看变更</button></span></div>' +
        (rows.length && expanded ? '<ul class="am-ed-list">' + rows.map(fileRow).join('') + '</ul>' : '') +
        '</div>';
    }
    if (facts.attempts.length && !streaming) {
      const akey = m.id + ':attempts';
      const attemptsOpen = !!ui[akey];
      html += '<div class="am-file-attempts' + (attemptsOpen ? ' is-open' : '') + '">' +
        '<button class="am-attempts-toggle" type="button" data-action="th-toggle" data-key="' + esc(akey) + '" aria-expanded="' + attemptsOpen + '">' +
        MH.icon('chevron-right', 'am-ed-chev') +
        '<span>写入尝试 ' + facts.attempts.length + ' 个路径 · 不计入已确认改动</span></button>' +
        (attemptsOpen ? '<ul class="am-ed-list">' + facts.attempts.map(f =>
          '<li><button class="am-ed-file" type="button" data-action="th-open-file" data-path="' + esc(f.path) + '" data-mid="' + esc(m.id) + '">' + esc(f.path) + '</button><span class="pr-meta">' + esc(f.note) + '</span></li>').join('') + '</ul>' : '') +
        '</div>';
    }
    // 没有任何改动记录时不再提示“改动范围未确认”：这是内部快照细节，对用户没有可操作性

    // 错误与中断。团队步骤的「重试此步」走工作流继续：后端只在团队暂停（或未启动）且停在这一步时才能从这一步继续，
    // 团队已经往后走、已完成或已取消时不给按钮（点了只会 409 或继续的是别的步骤）
    const wfx = st && st.workflow;
    const canResume = !!wfx && (wfx.status === 'paused' || wfx.status === 'idle') && (wfx.currentStep == null || wfx.currentStep === st.index);
    const credentialCode = m.errorCode || m.error || (t && t.error);
    const rejectedModel = failed && codexModelRejected(m, t);
    const credentialProblem = credentialCode === 'protected_store_unavailable';
    const credentialMessage = credentialProblem ? MH.credentialFailureMessage ? MH.credentialFailureMessage(credentialCode, m.credentialFailure) : '无法读取本机保存的 API Key。本次请求未发送到模型。' : null;
    const errorInfo = MH.executionErrorInfo ? MH.executionErrorInfo(m.errorInfo || (t && t.errorInfo)) : m.errorInfo || (t && t.errorInfo);
    const unconfirmed = !unstartedRestartPaused && (!!(s && s.stopState === 'unconfirmed') || !!errorInfo && errorInfo.executionEnded !== true && (failed || interrupted));
    const recoveryFacts = [];
    if (errorInfo) {
      const hasHttpError = Number.isInteger(errorInfo.httpStatus) && errorInfo.httpStatus >= 400;
      if (hasHttpError) recoveryFacts.push('HTTP ' + errorInfo.httpStatus);
      // 仅在真正出错或发生自动重试/冷却/待核对时才列出请求次数；正常手动停止不应把 HTTP 200 和常规模型轮数当成故障展示
      if (errorInfo.attempts != null && (failed || unconfirmed || (errorInfo.retries != null && errorInfo.retries > 0) || hasHttpError || errorInfo.retryAt)) {
        recoveryFacts.push(((m.engine || s?.engine) === 'pi' ? '模型请求 ' : '已尝试 ') + errorInfo.attempts + ' 次');
      }
      if (errorInfo.retryAt && Number.isFinite(Date.parse(errorInfo.retryAt))) recoveryFacts.push('可恢复时间：' + new Date(errorInfo.retryAt).toLocaleString('zh-CN', { hour12: false }));
      if (unconfirmed) recoveryFacts.push('上一轮是否结束待核对，确认已结束后才能续办');
    }
    const recoveryNote = recoveryFacts.length ? ' · ' + recoveryFacts.join(' · ') : '';
    function agyRecoveryButton(compact) {
      const member = m.memberId || t?.memberId || t?.input?.memberId || '';
      const nativeId = m.nativeId || m.nativeRun?.nativeId || t?.nativeId || '';
      return '<button class="btn ' + (compact ? 'btn-plain' : 'btn-primary') + ' btn-sm" type="button" data-action="th-recover-native"'
        + ' data-mode="' + (compact ? 'compact' : 'fresh-handoff') + '" data-engine="antigravity" data-member="' + esc(member)
        + '" data-native-id="' + esc(nativeId) + '">' + (compact ? '压缩原生会话' : '新开会话交接') + '</button>';
    }
    const noContentRetryable = Boolean(errorInfo && errorInfo.abortSource === 'response_no_content' && errorInfo.executionEnded === true && m.errorCode !== 'PI_TURN_TIMEOUT');
    const transientHttpRetryable = Boolean(errorInfo && errorInfo.executionEnded === true && Number.isInteger(errorInfo.httpStatus) && (errorInfo.httpStatus === 408 || errorInfo.httpStatus === 409 || errorInfo.httpStatus === 429 || (errorInfo.httpStatus >= 500 && errorInfo.httpStatus < 600)) && m.errorCode !== 'PI_TURN_TIMEOUT');
    const again = superseded || (t && t.resumedBy) || credentialProblem || unconfirmed || (errorInfo && errorInfo.retryable === false && !noContentRetryable && !transientHttpRetryable) ? ''
      : wfx && st.index != null
        ? '' /* 团队步骤：重试 / 跳过 / 取消统一放在底部状态条，卡片里不再重复同一个主操作（canResume 时状态条一定在） */
        : (t ? '<button class="btn btn-plain btn-sm" type="button" data-action="th-retry" data-task="' + esc(t.id) + '">' + MH.icon('retry') + '续办</button>' : '');
    // 普通手动中断：在回复末尾留一行安静的无框小字，不弹出醒目卡片，也不挂多余的「诊断详情」按钮
    const stopReason = m.error || (t && (t.pausedReason || t.error));
    const routineCancelReason = typeof stopReason === 'string' && /^(?:Request was aborted.*|This operation was aborted.*|The user aborted.*|Pi turn cancelled.*|Turn interrupted.*|User cancelled.*|已中断|已停止|已取消|用户已?停止.*|父任务已停止.*)$/i.test(stopReason.trim());
    const plainStop = interrupted && !unstartedPauseCard && !unconfirmed && !recoveryFacts.length && (!stopReason || routineCancelReason);
    if (unstartedPauseCard) html += errorCard('pause', '待续办', '服务重启前尚未开始执行', again);
    else if (plainStop) html += '<div class="am-endnote" role="status" aria-label="已中断"><span class="am-endnote-text">已停止</span>' +
      (changed.length ? '<span class="am-endnote-sub" data-tip="这一轮已完成的文件改动已保留">已完成的改动已保留</span>' : '') +
      (again ? again.replace('btn btn-plain btn-sm', 'am-endnote-act') : '') + '</div>';
    else if (interrupted) html += errorCard('pause', unconfirmed ? '结束待核对' : '已中断', (stopReason || '这一轮在完成前停止了，已完成的改动不会撤销') + recoveryNote, again);
    else if (rejectedModel) {
      const workflowId = wfx?.id || t?.workflowId;
      const requested = m.requestedModel || t?.input?.model || m.model;
      const resolution = wfx?.reviewLoop ? '请在团队配置中更换模型，再发起审查循环。' : workflowId ? '在团队流程中修改失败步骤的模型，再重试此步。'
        : '在输入框更换模型后，重新发送原任务要求。' + (s?.spaceId && (m.memberId || t?.memberId || t?.input?.memberId) ? '成员的工作说明会自动附加。' : '');
      let action = '';
      if (!superseded && !unconfirmed) {
        action = workflowId ? '<a class="btn btn-plain btn-sm" href="#/teams/run/' + esc(encodeURIComponent(workflowId)) + '">查看团队步骤</a>'
          : '<button class="btn btn-plain btn-sm" type="button" data-action="th-change-rejected-model" data-mid="' + esc(m.id) + '">更换模型</button>';
      }
      const fromCatalog = m.errorCode === 'TEAM_MODEL_NOT_LISTED' || t?.errorCode === 'TEAM_MODEL_NOT_LISTED';
      const cause = fromCatalog ? '当前团队的 Codex 模型目录未列出' : '当前 Codex 接入无法使用';
      html += errorCard('err', 'Codex 模型不可用', cause + (requested ? '模型「' + requested + '」' : '所选模型') + '。' + resolution + recoveryNote, action);
    } else if (failed) {
      const errCode = m.errorCode || (t && t.errorCode) || '';
      const msgEngine = m.engine || (t && t.input && t.input.engine) || (s && s.engine) || '';
      const baseErr = credentialMessage || friendlyProviderError(m.error || (t && t.error)) || '没有返回原因';
      const codeHint = !credentialMessage && errCode && !/请|可|登录|额度|思考强度|续办|交接|压缩|账号/.test(baseErr)
        ? (errCode === 'AUTH' ? ' · 需要先在本机 CLI 完成登录或切换账号后重连'
          : errCode === 'UPSTREAM_UNAVAILABLE' ? ' · 上游网关临时波动，可点击「续办」继续'
          : errCode === 'EFFORT_UNSUPPORTED' ? ' · 请在输入框切换当前模型支持的思考强度'
          : errCode === 'MODEL_UNAVAILABLE' ? ' · 当前账号或会话未提供该模型，可更换模型或切换账号'
          : errCode === 'MEDIA_BUDGET_EXCEEDED' ? ' · 原生会话历史媒体超限，请点击「新开会话交接」继续'
          : errCode === 'QUOTA' ? ' · 额度或速率受限，请稍后重试或切换账号' : '')
        : '';
      const extraActs = [];
      if (!superseded && !unconfirmed && msgEngine === 'antigravity') {
        if (errCode === 'MEDIA_BUDGET_EXCEEDED' || errCode === 'CONTEXT_TOO_LONG' || /inline media budget exceeded|request media exceeds limit/i.test(baseErr)) {
          extraActs.push(agyRecoveryButton(false), agyRecoveryButton(true));
        }
        if (errCode === 'QUOTA' || errCode === 'AUTH' || errCode === 'MODEL_UNAVAILABLE' || /无法切换到模型|当前会话未广告该模型|quota|rate limit|401|unauthenticated/i.test(baseErr)) {
          extraActs.push('<button class="btn btn-plain btn-sm" type="button" data-action="th-agy-accounts">切换账号</button>');
        }
      }
      const actionsHtml = (extraActs.length ? extraActs.join(' ') + (again ? ' ' : '') : '') + again;
      html += errorCard('err', unconfirmed ? '结束待核对' : m.errorCode === 'PI_TURN_TIMEOUT' ? '任务超时' : errCode === 'MEDIA_BUDGET_EXCEEDED' ? '媒体体积超限' : '运行失败', baseErr + codeHint + recoveryNote, actionsHtml);
    } else if (!failed && !interrupted && (m.engine || (s && s.engine)) === 'antigravity' && typeof m.text === 'string' && /^(?:⚠|⚠️)\s*agent executor error\s*:/i.test(m.text.trim())) {
      // 兼容旧状态里已落盘为 completed 的 Antigravity 执行器告警（如内联媒体超 24MB），直接提供一键恢复入口。
      const rawTxt = m.text.trim();
      const isMedia = /inline media budget exceeded|request media exceeds limit/i.test(rawTxt);
      const isQuota = /quota|rate.?limit|429|resource_exhausted|capacity/i.test(rawTxt);
      const acts = [];
      if (!superseded) {
        acts.push(agyRecoveryButton(false));
        if (isMedia) acts.push(agyRecoveryButton(true));
        if (isQuota) acts.push('<button class="btn btn-plain btn-sm" type="button" data-action="th-agy-accounts">切换账号</button>');
      }
      const desc = isMedia
        ? '该 Antigravity 原生会话的历史内联媒体已超过单次 24MB 上限，继续发送会持续报错。点击「新开会话交接」即可保留文本上下文并恢复对话。'
        : 'Antigravity 执行器返回了异常告警，可点击「新开会话交接」重建原生会话继续。';
      html += errorCard('err', isMedia ? '原生会话媒体超限（可一键恢复）' : '执行器异常', desc, acts.join(' '));
    }
    else if (errorInfo && recoveryFacts.length) html += errorCard('pause', unconfirmed ? '结束待核对' : '请求恢复中', recoveryFacts.join(' · '), '');
    if (!unstartedPauseCard && (failed || (interrupted && unconfirmed) || (errorInfo && recoveryFacts.length))) {
      const key = m.id + ':diagnostic', open = !!ui[key];
      const text = diagnosticText({ ...m, error: m.error || (t && (t.pausedReason || t.error)), errorInfo }, {
        engine: m.engine || (s && s.engine), sessionId: s && s.id, taskId: m.taskId || (t && t.id), turnId: m.turnId || (t && t.turnId), stopState: s && s.stopState
      });
      const fold = foldBody(key, open, () => diagnosticBody(text));
      html += '<div class="am-fold' + (open ? ' is-open' : '') + fold.cls + '" data-key="' + esc(key) + '">' +
        '<button class="btn btn-plain btn-sm" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '">诊断详情</button>' + fold.body + '</div>';
    }

    // 蜂群协作卡片统一收口在回复底部（执行过程、答复正文及变更之后，页脚元信息之前）
    if (swarmBlockHtml) html += swarmBlockHtml;

    // 活跃回合在正文/步骤间歇期显示克制的底部「正在思考」（对标参考图二；空首包静默启动不显示）
    if (m.status === 'streaming' && observed && asks === 0) {
      const hasRunningTool = items.some(it => it && isRun(it.status));
      const lastActRow = activity && activity.rows.length ? activity.rows[activity.rows.length - 1] : null;
      const liveThoughtTail = activity
        ? !!(lastActRow && lastActRow.type === 'thought' && m.showThoughts !== false && lastActRow.text && lastActRow.text.trim())
        : !!(thoughts && !m.text && m.showThoughts !== false);
      const liveTextTail = activity ? !!(activity.textAtTail && ctx.streamActive === true) : !!(shownLegacyText && ctx.streamActive === true);
      if (!hasRunningTool && !liveThoughtTail && !liveTextTail) {
        html += '<div class="am-thinking-tail" role="status"><span class="shimmer">正在思考</span></div>';
      }
    }

    // 操作行：左侧是复制按钮；右侧显示模型、时间、用时（运行中实时更新已用时）和 token。
    {
      const dur = durationOf(m);
      const startDate = toDate((t && t.startedAt) || m.startedAt || m.createdAt);
      const u = m.usage;
      const facts = [];
      if (status === 'queued') {
        const qWhy = t && t.queueReason ? (t.queueReason.code === 'session-busy' ? '等上一轮完成' : queueReasonShort(t.queueReason)) : '';
        facts.push('<span class="am-stage is-queued">' + esc(qWhy ? '排队中 · ' + qWhy : '排队中') + '</span>');
      } else if (status === 'awaiting-lane') {
        facts.push('<span class="am-stage is-queued">等待成员启动</span>');
      } else if (status === 'paused' && !unstartedPauseCard) facts.push('已暂停');
      else if (status === 'unconfirmed') facts.push('运行状态待核对');
      else if (status === 'completed' && m.laneSessionId && m.laneMessageId === null && !observed) facts.push('任务已完成，尚无回复记录');
      if (streaming && startDate) {
        scheduleElapsedClock();
        const durText = (MH.duration ? MH.duration(dur != null ? dur : 0) : '') || '0 秒';
        let stage = status === 'streaming' && !observed
          ? (m.deliveryState === 'preparing' && !m.turnId ? m.preparationPhase || '连接引擎中' : m.deliveryState === 'accepted' || m.turnId ? '引擎处理中' : '')
          : '';
        let stageTip = '';
        if (stage === '引擎处理中' && s) {
          const ctxTok = latestContextTokensFor(s, m);
          if (ctxTok >= 150000 && typeof MH.tokens === 'function') {
            const tokStr = MH.tokens(ctxTok);
            const histImgs = countSessionImages(s, m);
            stage += ' · 上下文 ' + tokStr + (histImgs >= 4 ? ' · ' + histImgs + ' 图' : '');
            stageTip = '当前原生会话已累积 ' + tokStr + ' tokens' + (histImgs >= 4 ? '（含 ' + histImgs + ' 张历史图片）' : '') + '，冷启动预填充耗时较长；本轮结束后可在右下角用量环点击「新开轻会话交接」或「压缩原生会话」提速';
          }
        }
        if (stage) facts.push('<span class="am-stage"' + (stageTip ? ' data-tip="' + esc(stageTip) + '"' : '') + '><span class="spinner spinner-sm" aria-hidden="true"></span>' + esc(stage) + '</span>');
        facts.push('<span class="am-live-dur" data-live-since="' + startDate.getTime() + '">已用时 ' + esc(durText) + '</span>');
      } else if (dur) {
        facts.push('用时 ' + (MH.duration ? MH.duration(dur) : Math.round(dur / 1000) + ' 秒'));
      }
      const promptTok = u ? MH.promptTokens(u) : null;
      const totalTok = u && (Number.isSafeInteger(u.totalTokens) ? u.totalTokens
        : (promptTok != null && Number.isSafeInteger(u.outputTokens) ? promptTok + u.outputTokens : null));
      if (u && totalTok != null && totalTok > 0) {
        const tipParts = [];
        if (promptTok != null) tipParts.push('输入 ' + MH.tokens(promptTok) + (u.cachedInputTokens ? '（缓存 ' + MH.tokens(u.cachedInputTokens) + '）' : ''));
        if (Number.isSafeInteger(u.outputTokens)) tipParts.push('输出 ' + MH.tokens(u.outputTokens) + (u.reasoningOutputTokens ? '（推理 ' + MH.tokens(u.reasoningOutputTokens) + '）' : ''));
        const tipAttr = tipParts.length ? ' data-tip="' + esc(tipParts.join(' · ')) + '"' : '';
        facts.push('<span' + tipAttr + '>' + MH.tokens(totalTok) + ' tokens</span>');
      }
      const source = m.engine === 'pi' && sourceId ? (M.modelSource(sourceId) || {}).name || sourceId : '';
      const modelTip = [source ? '模型来源 ' + source : '', model ? '模型 ' + model : '', effort ? '推理强度 ' + MH.effortLabel(effort) : '', m.executionMode ? MH.modeLabel(m.executionMode) : ''].filter(Boolean).join(' · ');
      const info = (model ? '<span class="am-model" data-tip="' + esc(modelTip) + '">' + esc(model) + '</span>' : '') + replyWhen(m, t) +
        (facts.length ? '<span class="am-facts">' + facts.join('<span class="sep-dot">·</span>') + '</span>' : '');
      const acts = !streaming && replyText(m) ? copyBtn(m.id, '复制回复') : '';
      if (acts || info) {
        html += '<div class="am-foot">' + (acts ? '<span class="am-acts">' + acts + '</span>' : '') +
          (info ? '<span class="am-info">' + info + '</span>' : '') + '</div>';
      }
    }
    html += '</div>';
    const vars = (streaming || settled ? clockVars() : '') + (settled ? ';' + tVar(ph.ms) : '');
    return '<div class="am' + (streaming ? ' is-live' : '') + (pendingStart ? ' is-queued' : '') + (m.status === 'failed' ? ' is-failed' : '') + (st ? ' is-step' : '') + (settled ? ' is-settled' : '') + (ctx.prevWasAgent ? ' is-consecutive' : '') + '" data-mid="' + esc(m.id) + '"' + fileOwnerAttrs(messageProject(m) ? { ...s, project: messageProject(m) } : s) +
      (vars ? ' style="' + vars.replace(/^;/, '') + '"' : '') + '>' + html + '</div>';
  }
  /** 复制按钮：两个图标叠在一起，点了之后 view-thread.js 的 th-copy 给按钮加 is-copied，复制图标缩小淡出、对勾画出来，1.6 秒后换回 */
  function copyBtn(mid, label) {
    return '<button class="icon-btn icon-btn-xs am-copy" type="button" data-action="th-copy" data-mid="' + esc(mid) + '" data-tip="' + esc(label) + '" aria-label="' + esc(label) + '">' +
      '<span class="am-copy-ic">' + MH.icon('copy') + MH.icon('check', 'am-copy-ok') + '</span></button>';
  }

  /* ---------- 用户消息 ---------- */
  function imagePreview(a, binding) {
    if (!a || a.kind !== 'image' || !['image/png', 'image/jpeg', 'image/webp'].includes(a.mime) || typeof a.preview !== 'string' || a.status === 'unavailable') return null;
    if (binding && (a.readonly !== true || a.sourceId !== binding.sourceId || a.sourceRevision !== binding.sourceRevision)) return null;
    const name = typeof a.name === 'string' && a.name ? a.name : '图片';
    if (!binding && typeof a.id === 'string' && /^a_[a-f0-9]{16}$/.test(a.id) && a.preview === '/api/files/' + a.id) return { src: a.preview, name };
    if (!binding && a.preview.startsWith('blob:') && MH.localPreviewUrls && MH.localPreviewUrls.has(a.preview)) return { src: a.preview, name };
    const native = /^\/api\/native-sessions\/(nh_[a-f0-9]{64})\/images\/(ni_[a-f0-9]{64})\?sourceRevision=([a-f0-9]{64})$/.exec(a.preview);
    if (native && a.status === 'available' && a.readonly === true && a.id === native[2] && a.sourceId === native[1] && a.sourceRevision === native[3]) return { src: a.preview, name };
    return null;
  }
  function attachmentSignature(list) {
    return JSON.stringify((Array.isArray(list) ? list : []).map(a => a && [a.id, a.kind, a.name, a.mime, a.bytes, a.preview, a.status, a.sourceId, a.sourceRevision, a.readonly]));
  }
  function isMessageVideo(a) {
    return a?.kind === 'file' && typeof a.id === 'string' && /^a_[a-f0-9]{16}$/.test(a.id)
      && typeof a.name === 'string' && /^[^/\\\x00-\x1f]+\.mp4$/i.test(a.name) && (!a.mime || a.mime === 'video/mp4')
      && Number.isSafeInteger(a.bytes) && a.bytes > 0 && (a.preview == null || a.preview === '/api/files/' + a.id)
      && !a.readonly && !a.sourceId && !a.sourceRevision && a.status !== 'unavailable';
  }
  // Resolve the live message again at click time. Neither the rendered HTML nor
  // an embedded pane supplies a media URL or authoritative attachment metadata.
  function videoAttachmentFor(sid, mid, id) {
    const s = sid && M.session(sid);
    if (!s || s.id !== sid || !mid || !id) return null;
    const messages = M.threadMessages ? M.threadMessages(s) : s.messages;
    const m = messages?.find(row => row?.id === mid && row.role === 'user' && !row.nativeHistoryId);
    const a = Array.isArray(m?.attachments) && m.attachments.find(item => item?.id === id);
    if (!isMessageVideo(a)) return null;
    return { id, kind: 'file', name: a.name, mime: 'video/mp4', bytes: a.bytes, preview: '/api/files/' + id };
  }
  const failedImageSrcs = new Set();
  function markImageFailed(src) {
    if (!src || !/^\/api\/files\/a_[a-f0-9]{16}$/.test(src)) return;
    if (failedImageSrcs.size >= 256) failedImageSrcs.delete(failedImageSrcs.values().next().value);
    failedImageSrcs.add(src);
  }
  function attachmentsHtml(list, binding, sessionId) {
    if (!Array.isArray(list) || !list.length) return '';
    let images = 0;
    return '<div class="um-files">' + list.filter(a => a && typeof a === 'object').slice(0, sessionId && !binding ? 12 : 8).map(a => {
      if (a.kind === 'image' && ++images > 8) return '';
      const image = imagePreview(a, binding), name = typeof a.name === 'string' && a.name ? a.name : a.kind === 'image' ? '图片' : '附件';
      if (image && !failedImageSrcs.has(image.src)) return '<button class="um-img" type="button" data-action="msg-image-preview" data-image-card data-image-id="' + esc(a.id) + '" data-image-src="' + esc(image.src) + '" data-image-name="' + esc(image.name) + '" data-image-mime="' + esc(a.mime) + '"' +
        (a.readonly === true ? ' data-image-readonly="true" data-image-source="' + esc(a.sourceId) + '" data-image-revision="' + esc(a.sourceRevision) + '"' : '') +
        ' aria-label="' + esc('放大查看：' + name) + '"><span class="um-image-error">图片暂不可用</span><img src="' + esc(image.src) + '" alt="' + esc(name) + '" loading="lazy" decoding="async" data-message-image><span class="um-image-name">' + esc(name) + '</span></button>';
      if (sessionId && !binding && isMessageVideo(a)) {
        return '<button type="button" class="um-file um-video" data-action="msg-video-preview" data-video-id="' + esc(a.id) +
          '" data-video-owner="' + esc(sessionId) + '" aria-label="' + esc('预览视频：' + name) + '" data-tip="' + esc('在右栏预览 ' + name) + '">' +
          MH.icon('play', 'ic-sm') + '<span>' + esc(name) + '</span></button>';
      }
      return a.kind === 'image' ? '<span class="um-img um-image-missing" role="img" aria-label="' + esc(name + '，图片暂不可用') + '"><span>图片暂不可用</span><span class="um-image-name">' + esc(name) + '</span></span>' :
        '<span class="um-file">' + MH.icon('file-text', 'ic-sm') + '<span>' + esc(name) + '</span></span>';
    }).join('') + '</div>';
  }
  function bindImagePreviews(host) {
    if (!host || !host.addEventListener) return () => {};
    const failed = event => {
      const image = event.target;
      if (!image || !image.matches) return;
      if (image.matches('[data-tool-image]')) {
        const tile = image.closest('.pr-img-tile');
        if (tile) tile.classList.add('is-unavailable');
        return;
      }
      if (!image.matches('[data-message-image]')) return;
      const card = image.closest('[data-image-card]');
      if (!card) return;
      markImageFailed(card.dataset && card.dataset.imageSrc);
      card.classList.add('is-unavailable');
      if (card.tagName === 'BUTTON') card.disabled = true;
    };
    const onContextMenu = event => {
      if (!MH.imageContextMenu || typeof MH.imageContextMenu.open !== 'function') return;
      const msgBtn = event.target && event.target.closest ? event.target.closest('button.um-img:not(.is-unavailable)') : null;
      if (msgBtn && !msgBtn.disabled) {
        const src = msgBtn.dataset.imageSrc || '';
        const img = msgBtn.querySelector('img');
        const name = msgBtn.dataset.imageName || '图片';
        if (src || img) {
          MH.imageContextMenu.open(event, {
            source: img || src,
            src,
            name,
            allowAttach: true,
            showCopyKbd: false,
          });
        }
        return;
      }
      const toolBtn = event.target && event.target.closest ? event.target.closest('button.pr-img-tile:not(.is-unavailable)') : null;
      if (toolBtn) {
        const src = toolBtn.dataset.src || '';
        if (!SAFE_TOOL_IMAGE_SRC_RE.test(src)) return;
        const img = toolBtn.querySelector('img');
        const name = toolBtn.dataset.name || '图像预览';
        const filePath = toolBtn.dataset.path || '';
        const holder = toolBtn.closest('[data-file-owner]');
        const ownerData = holder && holder.dataset ? holder.dataset : null;
        const canOpenInPanel = !!(filePath && ownerData && ownerData.fileOwner && ownerData.fileProject && MH.panel && typeof MH.panel.openFile === 'function');
        MH.imageContextMenu.open(event, {
          source: img || src,
          src,
          name,
          filePath,
          allowAttach: true,
          showCopyKbd: false,
          onOpenInPanel: canOpenInPanel ? () => {
            MH.panel.openFile({
              ownerSessionId: ownerData.fileOwner,
              project: ownerData.fileProject,
              path: filePath,
              source: 'workspace',
              revision: ownerData.fileRevision || null
            }, { panelSessionId: ownerData.fileOwner });
          } : null,
        });
      }
    };
    host.addEventListener('error', failed, true);
    host.addEventListener('contextmenu', onContextMenu);
    return () => {
      host.removeEventListener('error', failed, true);
      host.removeEventListener('contextmenu', onContextMenu);
    };
  }
  function mountImageModal(dialog, src, onRecovered) {
    const card = dialog && dialog.querySelector ? dialog.querySelector('[data-image-card]') : null;
    const img = card ? card.querySelector('img') : (dialog && dialog.querySelector ? dialog.querySelector('img') : null);
    if (!img) return () => {};
    let timer = 0, closed = false;
    const clearRevealTimer = () => { if (timer) { clearTimeout(timer); timer = 0; } };
    const reveal = () => {
      clearRevealTimer();
      dialog.classList.remove('is-img-loading');
    };
    const markLoaded = () => {
      if (closed) return;
      if (card) card.classList.remove('is-loading', 'is-unavailable');
      reveal();
      if (src) failedImageSrcs.delete(src);
      if (typeof onRecovered === 'function') onRecovered();
    };
    const markFailed = () => {
      if (closed) return;
      if (card) {
        card.classList.remove('is-loading');
        card.classList.add('is-unavailable');
      }
      reveal();
    };
    const onLoad = () => {
      if (img.naturalWidth > 0) markLoaded();
      else markFailed();
    };
    const onError = () => markFailed();
    const onClick = (event) => {
      const retry = event.target && event.target.closest ? event.target.closest('[data-image-retry]') : null;
      if (!retry || !src) return;
      failedImageSrcs.delete(src);
      if (card) {
        card.classList.remove('is-unavailable');
        card.classList.add('is-loading');
      }
      img.removeAttribute('src');
      Promise.resolve().then(() => {
        if (!closed && img.isConnected) img.setAttribute('src', src);
      });
    };
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onError);
    if (card) card.addEventListener('click', onClick);
    if (img.complete) {
      if (img.naturalWidth > 0) markLoaded();
      else markFailed();
    } else {
      if (card) card.classList.add('is-loading');
      dialog.classList.add('is-img-loading');
      timer = setTimeout(reveal, 140);
    }
    return () => {
      closed = true;
      clearRevealTimer();
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onError);
      if (card) card.removeEventListener('click', onClick);
      dialog.classList.remove('is-img-loading');
    };
  }
  function openImage(a) {
    const image = imagePreview(a);
    if (!image || typeof MH.modal !== 'function') return false;
    let cleanupModal, cleanupLightbox;
    const canAnnotate = !!(MH.imageAnnotator && typeof MH.imageAnnotator.open === 'function');
    const canImgActions = !!(MH.imageActions && typeof MH.imageActions.bindLightbox === 'function');
    MH.modal({ title: image.name, className: 'message-image-modal',
      body: '<div class="um-image-full" data-image-card data-image-src="' + esc(image.src) + '">' +
        '<div class="um-image-loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span>正在加载图片…</span></div>' +
        '<div class="um-image-error"><span>图片暂不可用，请关闭后重新读取图片。</span><button class="btn btn-secondary btn-sm um-image-retry" type="button" data-image-retry>重试</button></div>' +
        '<img src="' + esc(image.src) + '" alt="' + esc(image.name) + '" data-message-image></div>',
      foot: (canImgActions
        ? '<button type="button" class="btn btn-plain btn-sm" data-img-copy data-tip="复制图片" data-kbd="Ctrl C">' + MH.icon('copy', 'ic-xs') + '<span>复制图片</span></button>' +
          '<button type="button" class="btn btn-plain btn-sm" data-img-download data-tip="下载图片">' + MH.icon('download', 'ic-xs') + '<span>下载</span></button>'
        : '') +
        (canAnnotate
          ? '<button type="button" class="btn btn-primary btn-sm" data-msg-img-annotate>' + MH.icon('pencil', 'ic-xs') + '圈注 / 添加评论</button>'
          : '') +
        '<button type="button" class="btn btn-plain btn-sm" data-image-modal-close aria-label="关闭预览">' + MH.icon('x', 'ic-xs') + '关闭</button>',
      onMount(dialog, close) {
        const footCloseBtn = dialog.querySelector('[data-image-modal-close]');
        if (footCloseBtn && typeof close === 'function') footCloseBtn.addEventListener('click', close);
        const openAnnotator = () => {
          if (typeof close === 'function') close();
          if (canAnnotate) MH.imageAnnotator.open({ src: image.src, name: image.name, saveLabel: '附带到输入舱', sendLabel: '附带发送' });
        };
        const annBtn = dialog.querySelector('[data-msg-img-annotate]');
        if (annBtn && canAnnotate) annBtn.addEventListener('click', openAnnotator);
        cleanupLightbox = canImgActions
          ? MH.imageActions.bindLightbox(dialog, {
            src: image.src,
            name: image.name,
            allowAttach: true,
            canAnnotate,
            onAnnotate: canAnnotate ? openAnnotator : null,
            closeModal: close,
          })
          : null;
        cleanupModal = mountImageModal(dialog, image.src, () => {
          if (typeof document === 'undefined' || !document.querySelectorAll) return;
          document.querySelectorAll('button.um-img.is-unavailable').forEach((btn) => {
            if (btn.dataset && btn.dataset.imageSrc === image.src) {
              btn.classList.remove('is-unavailable');
              btn.disabled = false;
              const thumb = btn.querySelector('img');
              if (thumb && thumb.naturalWidth === 0) {
                thumb.removeAttribute('src');
                thumb.setAttribute('src', image.src);
              }
            }
          });
        });
      },
      onClose() { if (cleanupLightbox) cleanupLightbox(); if (cleanupModal) cleanupModal(); } });
    return true;
  }
  function openToolImage(src, name, filePath, holder) {
    if (typeof src !== 'string' || !SAFE_TOOL_IMAGE_SRC_RE.test(src) || typeof MH.modal !== 'function') return false;
    const label = String(name || '图像预览').slice(0, 160);
    let cleanupModal, cleanupLightbox;
    const ownerData = holder && holder.dataset ? holder.dataset : null;
    const canOpenInPanel = !!(filePath && ownerData && ownerData.fileOwner && ownerData.fileProject && MH.panel && typeof MH.panel.openFile === 'function');
    const canAnnotate = !!(MH.imageAnnotator && typeof MH.imageAnnotator.open === 'function');
    const canImgActions = !!(MH.imageActions && typeof MH.imageActions.bindLightbox === 'function');
    MH.modal({
      title: label,
      className: 'message-image-modal',
      body: '<div class="um-image-full" data-image-card data-image-src="' + esc(src) + '">' +
        '<div class="um-image-loading" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span>正在加载图片…</span></div>' +
        '<div class="um-image-error"><span>图片暂不可用，请重试或到右栏查看。</span><button class="btn btn-secondary btn-sm um-image-retry" type="button" data-image-retry>重试</button></div>' +
        '<img src="' + esc(src) + '" alt="' + esc(label) + '" data-message-image></div>',
      foot: (canImgActions
        ? '<button type="button" class="btn btn-plain btn-sm" data-img-copy data-tip="复制图片" data-kbd="Ctrl C">' + MH.icon('copy', 'ic-xs') + '<span>复制图片</span></button>' +
          '<button type="button" class="btn btn-plain btn-sm" data-img-download data-tip="下载图片">' + MH.icon('download', 'ic-xs') + '<span>下载</span></button>'
        : '') +
        (canOpenInPanel ? '<button type="button" class="btn btn-plain btn-sm" data-tool-img-open-panel>在右栏打开原文件</button>' : '') +
        (canAnnotate ? '<button type="button" class="btn btn-primary btn-sm" data-tool-img-annotate>' + MH.icon('pencil', 'ic-xs') + '圈注 / 添加评论</button>' : '') +
        '<button type="button" class="btn btn-plain btn-sm" data-image-modal-close aria-label="关闭预览">' + MH.icon('x', 'ic-xs') + '关闭</button>',
      onMount(dialog, close) {
        cleanupModal = mountImageModal(dialog, src);
        const footCloseBtn = dialog.querySelector('[data-image-modal-close]');
        if (footCloseBtn && typeof close === 'function') footCloseBtn.addEventListener('click', close);
        const openAnnotator = () => {
          if (typeof close === 'function') close();
          if (canAnnotate) MH.imageAnnotator.open({ src, name: label, saveLabel: '附带到输入舱', sendLabel: '附带发送' });
        };
        const annBtn = dialog.querySelector('[data-tool-img-annotate]');
        if (annBtn && canAnnotate) annBtn.addEventListener('click', openAnnotator);
        const openInPanel = () => {
          if (typeof close === 'function') close();
          MH.panel.openFile({
            ownerSessionId: ownerData.fileOwner,
            project: ownerData.fileProject,
            path: filePath,
            source: 'workspace',
            revision: ownerData.fileRevision || null
          }, { panelSessionId: ownerData.fileOwner });
        };
        const openBtn = dialog.querySelector('[data-tool-img-open-panel]');
        if (openBtn && canOpenInPanel) openBtn.addEventListener('click', openInPanel);
        cleanupLightbox = canImgActions
          ? MH.imageActions.bindLightbox(dialog, {
            src,
            name: label,
            filePath: filePath || '',
            allowAttach: true,
            canAnnotate,
            onAnnotate: canAnnotate ? openAnnotator : null,
            onOpenInPanel: canOpenInPanel ? openInPanel : null,
            closeModal: close,
          })
          : null;
      },
      onClose() { if (cleanupLightbox) cleanupLightbox(); if (cleanupModal) cleanupModal(); }
    });
    return true;
  }
  if (MH.actions) {
    MH.actions['msg-video-preview'] = el => {
      const route = MH.state.route, sid = route?.name === 'task' && route.params?.id;
      const mid = el.closest('.um[data-mid]')?.dataset.mid;
      const video = sid && sid === el.dataset.videoOwner && videoAttachmentFor(sid, mid, el.dataset.videoId);
      if (!video) { MH.toast('视频附件已变化，请从当前消息重新打开'); return; }
      if (!MH.panel?.openAttachmentVideo?.(video, { panelSessionId: sid, messageId: mid })) MH.toast('暂时无法预览视频，请重新打开会话');
    };
    MH.actions['msg-image-preview'] = el => openImage({ kind: 'image', status: 'available', id: el.dataset.imageId,
      mime: el.dataset.imageMime, name: el.dataset.imageName, preview: el.dataset.imageSrc,
      readonly: el.dataset.imageReadonly === 'true', sourceId: el.dataset.imageSource, sourceRevision: el.dataset.imageRevision });
    MH.actions['th-preview-tool-image'] = el => openToolImage(el.dataset.src, el.dataset.name, el.dataset.path, el.closest && el.closest('[data-file-owner]'));
  }
  function splitMemberBrief(text, s) {
    const raw = String(text || '');
    const SP = MH.spaces;
    if (!raw || !s || !s.spaceId || !SP) return { body: raw, brief: '' };
    const sp = SP.byId(s.spaceId);
    if (!sp || !(sp.members || []).length) return { body: raw, brief: '' };
    const briefs = sp.members.map((mem) => String(mem && mem.brief || '').trim()).filter(Boolean);
    if (!briefs.length) return { body: raw, brief: '' };
    let body = raw;
    let matchedBrief = '';
    let changed = true;
    while (changed) {
      changed = false;
      for (const brief of briefs) {
        const prefix = brief + '\n\n';
        if (body.startsWith(prefix)) {
          if (!matchedBrief) matchedBrief = brief;
          body = body.slice(prefix.length);
          changed = true;
          break;
        }
      }
    }
    return matchedBrief ? { body, brief: matchedBrief } : { body: raw, brief: '' };
  }
  function stripMemberBrief(text, s) {
    return splitMemberBrief(text, s).body;
  }
  function userBubbleHtml(text, id, ui, space) {
    if (!text) return '';
    const renderText = value => MH.spaces?.mentionHtml?.(value, space) || esc(value);
    if (text.length <= 420 && !/^(?:[^\n]*\n){8}/.test(text)) return '<div class="um-bubble">' + renderText(text) + '</div>';
    const key = id + ':user-full';
    const expanded = !!ui?.[key];
    const lineCount = text.split('\n').length;
    const sizeHint = lineCount >= 10
      ? lineCount + ' 行'
      : (text.length >= 1000 ? (text.length / 1000).toFixed(1).replace(/\.0$/, '') + 'k 字' : text.length + ' 字');
    // The preview is display-only. Copy and edit always read the original message.
    const preview = expanded ? text : text.slice(0, 260).split('\n', 6).join('\n').trimEnd().replace(/[\uD800-\uDBFF]$/, '');
    return '<div class="um-bubble is-long' + (expanded ? ' is-expanded' : ' is-collapsed') + '"><div class="um-text">' + renderText(preview) + '</div>' +
      '<button class="um-expand" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + expanded + '">' +
      '<span>' + (expanded ? '收起全文' : '展开全文') + '</span>' +
      (!expanded ? '<span class="um-expand-meta">' + esc(sizeHint) + '</span>' : '') +
      MH.icon(expanded ? 'chevron-up' : 'chevron-down', 'ic-xs') + '</button></div>';
  }
  function userHtml(m, s, deliveryNote, replyId, offerRestore, ui, queuedAction) {
    const when = whenLabel(m.createdAt);
    const split = splitMemberBrief(m.text, s);
    const xrefSplit = MH.crossSessionRef && typeof MH.crossSessionRef.splitPrefix === 'function'
      ? MH.crossSessionRef.splitPrefix(split.body)
      : { refs: [], body: split.body };
    const xrefChips = xrefSplit.refs.length && typeof MH.crossSessionRef.renderMessageChipsHtml === 'function'
      ? MH.crossSessionRef.renderMessageChipsHtml(xrefSplit.refs)
      : '';
    const qa = queuedAction && queuedAction.taskId ? queuedAction : null;
    return '<div class="um" data-mid="' + esc(m.id) + '">' + attachmentsHtml(m.attachments, null, !m.nativeHistoryId && s?.id) +
      xrefChips +
      userBubbleHtml(xrefSplit.body, m.id, ui, mentionSpace(s)) +
      (split.brief ? '<details class="um-brief"><summary>已附带成员工作说明</summary><pre class="um-brief-text">' + esc(split.brief) + '</pre></details>' : '') +
      (deliveryNote ? '<small class="um-when um-delivery" role="' + (m.submissionError ? 'alert' : 'status') + '">' + esc(deliveryNote) +
        (qa && qa.guideMode ? '<button type="button" class="um-delivery-act is-primary" data-action="th-queued-guide" data-task="' + esc(qa.taskId) + '" data-guide-mode="' + esc(qa.guideMode) + '"' + (qa.expectedTurnId ? ' data-turn-id="' + esc(qa.expectedTurnId) + '"' : '') + (qa.busy ? ' disabled' : '') + (qa.guideTip ? ' title="' + esc(qa.guideTip) + '"' : '') + '>' + (qa.busy === 'guide' ? '正在补充…' : '立即补充') + '</button>' : '') +
        (qa && qa.canRecall ? '<button type="button" class="um-delivery-act is-muted" data-action="th-queued-recall" data-task="' + esc(qa.taskId) + '" data-mid="' + esc(m.id) + '"' + (qa.busy ? ' disabled' : '') + ' title="撤回这条待发送消息">' + (qa.busy === 'recall' ? '撤回中…' : '撤回') + '</button>' : '') +
        (replyId ? '<button type="button" data-action="th-steer-reply" data-mid="' + esc(replyId) + '">查看本轮回复</button>' : '') +
        (offerRestore ? '<button type="button" data-action="th-reuse" data-mid="' + esc(m.id) + '">放回输入框</button>' : '') + '</small>' : '') +
      '<div class="um-foot">' + (when ? '<span class="um-when sr-only">' + esc(when) + '</span>' : '') +
      copyBtn(m.id, '复制') +
      '<button class="icon-btn icon-btn-xs" type="button" data-action="th-reuse" data-mid="' + esc(m.id) + '" data-tip="放回输入框重新编辑" aria-label="重新编辑">' + MH.icon('pencil') + '</button></div></div>';
  }
  /* 协作事件（交接、换人接力、团队开始、接下来、撤销记录、日期）用同一种写法：居中的一行小字，
     没有分隔线、没有卡片；小图块说明是谁，粗一点的字说明交给了谁。 */
  /** 交接：用户把一条回复交给另一个智能体时写下的说明（这一轮的「用户消息」），可展开看全文 */
  function handoffHtml(m, ui) {
    const key = m.id + ':handoff';
    const open = !!ui[key];
    const when = whenLabel(m.createdAt);
    return '<div class="relay is-card' + (open ? ' is-open' : '') + '" data-mid="' + esc(m.id) + '" data-key="' + esc(key) + '">' +
      '<div class="relay-line"><span class="relay-event">' + MH.tile(m.fromEngine, 16) + MH.icon('arrow-right', 'relay-arrow') + MH.tile(m.toEngine, 16) +
      '<span class="relay-what">从 <b>' + esc(MH.engineName(m.fromEngine)) + '</b> 交接给 <b>' + esc(MH.engineName(m.toEngine)) + '</b>' + (when ? '<span class="relay-when"> · ' + esc(when) + '</span>' : '') + '</span>' +
      '<button class="relay-toggle" type="button" data-action="th-toggle" data-key="' + esc(key) + '" aria-expanded="' + open + '">' + (open ? '收起交接说明' : '查看交接说明') + MH.icon('chevron-right', 'pr-chev') + '</button></span></div>' +
      (open ? '<pre class="relay-text">' + esc(m.text) + '</pre>' : '') + '</div>';
  }
  /** 换人接力：前一位智能体与这一轮不同（图块只放来源和去向两个，测试按这个顺序读） */
  function relayHtml(from, to, transfer) {
    const n = transfer && transfer.messageCount;
    const omitted = Array.isArray(transfer && transfer.omittedImages) ? transfer.omittedImages : [];
    const omittedNote = omitted.length
      ? ' · 未附带较早图片（' + omitted.length + ' 张）：' + omitted.slice(0, 4).map(f => (f && f.name) || '图片').join('、') + (omitted.length > 4 ? ' 等' : '')
      : '';
    return '<div class="relay">' +
      '<span class="relay-chip">' + MH.tile(from, 16) + MH.icon('arrow-right', 'relay-arrow') + MH.tile(to, 16) +
      '<span class="relay-what">转交给 <b>' + esc(MH.engineName(to)) + '</b>' + (n ? ' · 带上前文 ' + n + ' 条消息' + (transfer.truncated ? '（已截断）' : '') : '') + esc(omittedNote) + '</span></span></div>';
  }
  /** 群聊成员自由分工接力：由前一位成员 @ 交给下一位成员继续 */
  function groupHandoffHtml(m, agent, s, opts) {
    const gt = (m && m.groupTurn) || (agent && agent.groupTurn) || null;
    if (!gt || gt.kind !== 'handoff') return '';
    const SP = MH.spaces;
    const sp = SP && s && s.spaceId ? SP.byId(s.spaceId) : null;
    const fromMem = sp && gt.fromMemberId ? SP.member(sp, gt.fromMemberId) : null;
    // A busy parent lane may have no reply yet, or the next bubble may be a different task.
    if (m?.taskId && agent?.taskId !== m.taskId) agent = null;
    if (gt.targetMemberId && (agent?.memberSnapshot?.memberId || agent?.memberId) !== gt.targetMemberId) agent = null;
    const toMem = agent ? memberOf(agent, s, null) : sp && gt.targetMemberId ? SP.member(sp, gt.targetMemberId) : null;
    const fromName = gt.fromMemberName || (fromMem && fromMem.name) || '队友';
    const toName = (toMem && toMem.name) || (agent && MH.engineName(agent.engine)) || '队友';
    const fromAv = fromMem && SP ? SP.avatar(fromMem, 16) : '';
    const toAv = toMem && SP ? SP.avatar(toMem, 16) : (agent ? MH.tile(agent.engine, 16) : '');
    const queued = Boolean(opts && opts.queued);
    const queuedCount = opts && Number(opts.queuedCount) > 1 ? Math.floor(Number(opts.queuedCount)) : 1;
    if (queued) {
      const qTag = '排队中' + (queuedCount > 1 ? ' · ' + queuedCount + ' 项' : '');
      return '<div class="relay is-group-handoff is-queued">' +
        '<span class="relay-chip">' + fromAv + '<span class="relay-what"><b>' + esc(fromName) + '</b></span>' +
        MH.icon('arrow-right', 'relay-arrow') + toAv +
        '<span class="relay-what">等待 <b>' + esc(toName) + '</b> 接力</span>' +
        '<span class="relay-queue-tag">' + esc(qTag) + '</span></span></div>';
    }
    return '<div class="relay is-group-handoff">' +
      '<span class="relay-chip">' + fromAv + '<span class="relay-what"><b>' + esc(fromName) + '</b></span>' +
      MH.icon('arrow-right', 'relay-arrow') + toAv +
      '<span class="relay-what">交给 <b>' + esc(toName) + '</b> 接力</span></span></div>';
  }
  /** 群聊系统提示（例如达到单轮自动协作上限、某成员无法继续） */
  function groupNoticeHtml(m) {
    return '<div class="th-event is-group-notice" role="status"><span class="relay-event">' +
      MH.icon('info', 'ic-xs') + '<span class="relay-what">' + esc((m && m.text) || '') + '</span></span></div>';
  }
  /** 群聊接下来等待发言的成员提示 */
  function groupNextHtml(gc, s) {
    const pending = gc && Array.isArray(gc.pending) ? gc.pending : [];
    if (!pending.length) return '';
    const SP = MH.spaces;
    const sp = SP && s && s.spaceId ? SP.byId(s.spaceId) : null;
    return '<div class="th-next is-group-next" role="note" aria-label="群聊接下来发言的成员"><span class="th-next-chip"><span class="th-next-label">接下来</span>' +
      pending.map((p) => {
        const mem = sp && p.memberId ? SP.member(sp, p.memberId) : null;
        const name = (mem && mem.name) || p.name || '成员';
        const av = mem && SP ? SP.avatar(mem, 16) : '';
        return '<span class="th-next-step">' + av + '<span>' + esc(name) + (p.kind === 'handoff' && p.fromMemberName ? '（被 ' + esc(p.fromMemberName) + ' @）' : '') + '</span></span>';
      }).join(MH.icon('chevron-right', 'team-sep')) + '</span></div>';
  }
  /** 团队步骤按并行小组归组：相邻、同名 group 的步骤是同时进行的一组 */
  function stepGroups(wf) {
    const out = [];
    (wf.steps || []).forEach((x, i) => {
      const last = out[out.length - 1];
      if (x.group && last && last.group === x.group) last.items.push({ x, i });
      else out.push({ group: x.group || null, items: [{ x, i }] });
    });
    return out;
  }
  const stepName = (x) => x.role || x.title || MH.engineName(x.engine);
  /** 成员链：图块和角色按接力顺序排；同时进行的一组用「+」连起来 */
  function chainOf(wf) {
    return stepGroups(wf).map((g, gi) => (gi ? MH.icon('chevron-right', 'team-sep') : '') +
      (g.items.length > 1 ? '<span class="team-group" data-tip="' + esc((g.group || '并行小组') + '：同时进行') + '">' : '') +
      g.items.map(({ x }, k) => (k ? '<span class="team-plus" aria-hidden="true">+</span>' : '') +
        '<span class="team-member">' + MH.tile(x.engine, 16) + '<span>' + esc(stepName(x)) + '</span></span>').join('') +
      (g.items.length > 1 ? '</span>' : '')).join('');
  }
  /** 团队开始：用户的目标气泡 + 居中两行小字：「协作团队接手」和成员链。
      在并行小组成员自己的页面（子会话）上，第二行换成「和谁同时进行」 */
  function goalHtml(wf, child) {
    const team = wf.teamId ? M.teams().find((t) => t.id === wf.teamId) : null;
    const name = (team && team.name) || wf.name || '协作团队';
    const roles = wf.steps.map((x) => (x.role || x.title ? (x.role || x.title) + ' · ' : '') + MH.engineName(x.engine));
    let banner;
    if (child) {
      const me = wf.steps[child.stepIndex] || {};
      const g = stepGroups(wf).find((x) => x.items.some(({ i }) => i === child.stepIndex));
      const mates = g ? g.items.filter(({ i }) => i !== child.stepIndex) : [];
      banner = '<div class="team-banner" role="group" aria-label="' + esc('并行小组「' + (me.group || '') + '」的成员') + '">' +
        '<span class="team-title">' + MH.tile('team', 16) + '<span class="relay-what">协作团队<b>「' + esc(name) + '」</b>的' + (me.group ? '「' + esc(me.group) + '」' : '并行小组') + '成员</span></span>' +
        (mates.length ? '<span class="team-chain"><span class="t-3">同时进行：</span>' + mates.map(({ x }) => '<span class="team-member">' + MH.tile(x.engine, 16) + '<span>' + esc(stepName(x)) + '</span></span>').join('<span class="team-plus" aria-hidden="true">+</span>') + '</span>' : '') + '</div>';
    } else {
      banner = '<div class="team-banner" role="group" aria-label="' + esc('协作团队「' + name + '」：' + roles.join(' → ')) + '">' +
        '<span class="team-title">' + MH.tile('team', 16) + '<span class="relay-what">由协作团队<b>「' + esc(name) + '」</b>接手</span></span>' +
        '<span class="team-chain">' + chainOf(wf) + '<a class="link-btn team-link" href="#/teams/run/' + esc(wf.id) + '">查看流程</a></span></div>';
    }
    return '<div class="team-start">' + (wf.goal ? '<div class="um"><div class="um-bubble">' + esc(wf.goal) + '</div></div>' : '') + banner + '</div>';
  }
  /** 接下来：还没开始的步骤（只在状态条没有显示这个团队的步骤链时出现，避免重复） */
  function nextHtml(wf, pending) {
    return '<div class="th-next" role="note" aria-label="接下来的步骤"><span class="th-next-chip"><span class="th-next-label">接下来</span>' + pending.map(({ x, i }) =>
      '<span class="th-next-step">' + MH.tile(x.engine, 16) + '<span>第 ' + (i + 1) + ' 步 · ' + esc(stepName(x)) + '</span>' +
      (x.status === 'queued' ? '<span class="th-next-tag">排队中</span>' : '') + '</span>').join(MH.icon('chevron-right', 'team-sep')) + '</span></div>';
  }
  /** 日期分隔：跨天的会话在日期变化处一行很淡的小字 */
  function dayHtml(iso) {
    return '<div class="th-day" role="separator" aria-label="' + esc(dayLabel(iso, true)) + '"><span>' + esc(dayLabel(iso, true)) + '</span></div>';
  }
  /** 第几轮（和审阅区的分组名一致：团队步骤写第几步，其他按回复的顺序写第几轮） */
  function turnName(s, mid) {
    const agents = (s.messages || []).filter((x) => x.role === 'agent');
    const m = agents.find((x) => x.id === mid);
    const t = m && m.taskId ? M.task(m.taskId) : null;
    const wf = t && t.workflowId ? M.workflow(t.workflowId) : null;
    if (wf && t.stepIndex != null) return '第 ' + (t.stepIndex + 1) + ' 步';
    const i = agents.indexOf(m);
    return i >= 0 ? '第 ' + (i + 1) + ' 轮' : '一轮';
  }
  /** 撤销记录：一行安静的事件，点开审阅区的变更页签并定位到那一轮 */
  function revertHtml(m, s) {
    const target = (s.messages || []).find((x) => x.role === 'agent' && m.taskId && x.taskId === m.taskId) || null;
    const files = (m.files || []).filter((f) => f.reverted !== false);
    const n = files.length || (m.files || []).length;
    const who = target ? MH.engineName(target.engine) + ' ' : '';
    const text = '已撤销 ' + who + (target ? turnName(s, target.id) : '这一轮') + '的 ' + (n || '') + (n ? ' 个' : '') + '文件改动';
    const when = whenLabel(m.createdAt);
    const tip = files.map((f) => f.relPath || f.path).filter(Boolean).slice(0, 6).join('、');
    return '<div class="th-event" data-mid="' + esc(m.id) + '"><button class="th-event-btn" type="button" data-action="th-open-revert" data-mid="' + esc(target ? target.id : '') + '"' +
      (tip ? ' data-tip="' + esc(tip) + '"' : '') + '>' + MH.icon('undo', 'th-event-ic') + '<span>' + esc(text.replace(/的 文件/, '的文件')) + '</span>' +
      (when ? '<span class="th-event-when">' + esc(when) + '</span>' : '') + '</button></div>';
  }

  /* ---------- 并行小组 ---------- */
  /** 一个成员现在怎样：优先看子会话本身（审批、运行、失败、完成），子会话没读到时看步骤和小组消息里的状态 */
  function memberState(c, child, step) {
    const last = child ? M.lastAgent(child) : null;
    const t = last && last.taskId ? M.task(last.taskId) : null;
    const first = (x) => String(x || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
    if (child) {
      const st = M.sessionStatus(child);
      if (st.key === 'waiting') {
        if (st.kind === 'userInput') return { key: 'wait', label: '等你回答', line: '打开成员任务，补充所需信息' };
        if (st.kind === 'interaction') return { key: 'wait', label: st.label || '等你确认', line: '打开成员任务，处理工具请求' };
        const ap = M.pendingApprovals(child)[0]; return { key: 'wait', label: '等你审批', line: ap && MH.approvalSummary ? MH.approvalSummary(ap.approval) : '' };
      }
      if (st.key === 'stopping') return { key: 'run', label: '正在停止', line: '' };
      if (st.key === 'running') return { key: 'run', label: '进行中', line: M.liveText(last), live: true };
      if (st.key === 'queued') return { key: 'queue', label: '排队中', line: '排队等待执行' };
      if (st.key === 'failed') return { key: 'err', label: '失败', line: first((last && last.error) || (t && t.error)) || '没有返回原因' };
      if (st.key === 'interrupted') return { key: 'pause', label: '已中断', line: first(t && (t.pausedReason || t.error)) || '在完成前停止了' };
      if (st.key === 'done') return { key: 'done', label: '已完成', line: summaryOf(last && last.text) };
    }
    const k = (step && step.status) || c.status || 'pending';
    if (k === 'completed') return { key: 'done', label: '已完成', line: summaryOf(last && last.text) };
    if (k === 'running') return { key: 'run', label: '进行中', line: '准备中', live: true };
    if (k === 'failed') return { key: 'err', label: '失败', line: '' };
    if (k === 'queued') return { key: 'queue', label: '排队中', line: '排队等待执行' };
    if (k === 'skipped') return { key: 'skip', label: '已跳过', line: '' };
    if (k === 'cancelled') return { key: 'skip', label: '已取消', line: '' };
    if (k === 'paused' || k === 'interrupted') return { key: 'pause', label: '已暂停', line: '' };
    return { key: 'idle', label: '等待开始', line: '' };
  }
  function fanoutMembers(m) {
    const wf = m.workflowId ? M.workflow(m.workflowId) : null;
    return (m.children || []).slice().sort((a, b) => (a.stepIndex || 0) - (b.stepIndex || 0)).map((c) => {
      const child = c.sessionId ? M.session(c.sessionId) : null;
      const step = wf && c.stepIndex != null ? wf.steps[c.stepIndex] || null : null;
      return { c, child, step, state: memberState(c, child, step) };
    });
  }
  /** 小组卡片的签名：成员的状态、实时那一句话、结论长度 */
  function fanoutSig(m) {
    return fanoutMembers(m).map(({ c, child, state }) => {
      const last = child ? M.lastAgent(child) : null;
      return c.sessionId + ':' + state.key + ':' + state.line + ':' + (last ? last.status + (last.text || '').length : '') + ':' + (child ? child.rev || child.updatedAt || '' : '');
    }).join('|') + '|' + (m.group || '') + '|' + (m.children || []).length;
  }
  const MEMBER_BADGE = { wait: 'wait', err: 'err', pause: 'pause', done: 'ok' };
  /** 并行小组标题前的分叉记号：一条线进来，用圆角曲线分成几路（每位成员一路），已完成的路是绿色、进行中的是蓝色 */
  function forkHtml(list) {
    const n = Math.max(2, list.length), h = 24, w = 22, gap = h / (n + 1);
    const tone = (k) => (k === 'done' || k === 'skip' ? 'is-ok' : k === 'run' || k === 'wait' ? 'is-run' : '');
    return '<svg class="fo-fork" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true" focusable="false">' +
      '<path class="fo-fork-in" d="M1 12H8"/>' + list.map((x, i) => {
        const y = Math.round((i + 1) * gap * 10) / 10;
        return '<path class="' + tone(x.state.key) + '" d="M8 12C13 12 13 ' + y + ' 18 ' + y + 'H21"/>';
      }).join('') + '</svg>';
  }
  /** 并行小组：组名、几位智能体同时进行，下面每位成员一张浅灰卡片（品牌图块、角色、状态、最新一句话或结论），点开进入成员自己的任务页 */
  function fanoutHtml(m, s) {
    const list = fanoutMembers(m);
    const wf = m.workflowId ? M.workflow(m.workflowId) : null;
    const n = list.length;
    const cnt = (k) => list.filter((x) => x.state.key === k).length;
    let sum = '';
    if (cnt('wait')) sum = '<span class="fo-sum is-wait">' + cnt('wait') + ' 位在等你审批</span>';
    else if (cnt('run')) sum = '<span class="fo-sum is-run"><span class="fo-sum-dot"></span>' + cnt('run') + ' 位进行中' + (cnt('done') ? ' · ' + cnt('done') + ' 位已完成' : '') + '</span>';
    else if (cnt('err')) sum = '<span class="fo-sum is-err">' + cnt('err') + ' 位失败</span>';
    else if (n && list.every((x) => x.state.key === 'done' || x.state.key === 'skip')) sum = '<span class="fo-sum">' + MH.icon('check', 'ic-xs') + '全部完成</span>';
    else if (cnt('queue')) sum = '<span class="fo-sum">' + cnt('queue') + ' 位排队中</span>';
    const idx = list.map((x) => x.c.stepIndex).filter((i) => i != null);
    const range = wf && idx.length ? '第 ' + (Math.min(...idx) + 1) + (idx.length > 1 ? '–' + (Math.max(...idx) + 1) : '') + '/' + wf.steps.length + ' 步' : '';
    const sp = s && s.spaceId && MH.spaces ? MH.spaces.byId(s.spaceId) : null;
    const cards = list.map(({ c, child, step, state }) => {
      const engine = (child && child.engine) || c.engine;
      const snap = (step && step.memberSnapshot) || c.memberSnapshot || null;
      const mem = snap && snap.name
        ? { id: snap.memberId || c.memberId, name: snap.name, role: snap.role || '', color: snap.color || '#5e5ce6', shape: snap.shape || 'circle', engine }
        : (sp && (step?.memberId || c.memberId || child?.memberId) ? MH.spaces.member(sp, step?.memberId || c.memberId || child?.memberId) : null);
      const badge = MEMBER_BADGE[state.key];
      const avState = state.key === 'run' ? 'work' : state.key === 'wait' ? 'wait' : state.key === 'done' ? 'done' : '';
      const tile = mem && MH.spaces && typeof MH.spaces.avatar === 'function'
        ? MH.spaces.avatar(mem, 34, avState)
        : (state.key === 'run' ? MH.tile(engine, 36, 'is-running') : badge && MH.badgedTile ? MH.badgedTile(engine, 36, badge, state.label).replace('class="tile-badge ', 'class="tile-badge is-still ') : MH.tile(engine, 36));
      const whoName = mem ? mem.name : MH.engineName(engine);
      const role = (mem && mem.role) || (c.role && c.role !== whoName ? c.role : '') || (!mem && child && child.title) || '';
      const href = c.sessionId ? '#/task/' + c.sessionId : '';
      const tag = href ? 'a' : 'div';
      return '<' + tag + ' class="fo-member is-' + state.key + '"' + (href ? ' href="' + esc(href) + '"' : '') + ' data-sid="' + esc(c.sessionId || '') + '" aria-label="' + esc(whoName + (role ? '（' + role + '）' : '') + '：' + state.label + (state.line ? '，' + state.line : '')) + '">' + tile +
        '<span class="fo-main"><span class="fo-top"><span class="fo-name">' + esc(whoName) + '</span>' + (role ? '<span class="fo-role">' + esc(role) + '</span>' : '') +
        '<span class="fo-state">' + (state.key === 'done' ? MH.icon('check', 'ic-xs') : '') + esc(state.label) + '</span></span>' +
        (state.line ? '<span class="fo-line' + (state.live ? ' shimmer-text' : '') + '">' + esc(state.line) + '</span>' : '') + '</span>' +
        (href ? MH.icon('chevron-right', 'fo-go') : '') + '</' + tag + '>';
    }).join('');
    return '<section class="fo" data-mid="' + esc(m.id) + '" aria-label="' + esc('并行小组「' + (m.group || '') + '」') + '">' +
      '<div class="fo-head">' + forkHtml(list) + '<span class="fo-who"><span class="fo-title">' + esc(m.group || '并行小组') + '</span>' +
      '<span class="fo-meta">' + esc([range, n + ' 位智能体同时进行'].filter(Boolean).join(' · ')) + '</span></span>' + sum + '</div>' +
      '<div class="fo-grid" style="--cols:' + (n === 3 ? 3 : n >= 2 ? 2 : 1) + '">' + cards + '</div></section>';
  }

  /** 消息签名：只在会影响显示的字段变化时重绘 */
  const ENDED = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'stopped']);
  function fastHash(str) {
    if (typeof str !== 'string' || !str) return '0';
    const len = str.length;
    if (len <= 64) return len + ':' + str;
    const mid = len >> 1;
    return len + ':' + str.slice(0, 20) + '\x00' + str.slice(mid, mid + 12) + '\x00' + str.slice(len - 32);
  }
  function collabFastSig(c) {
    if (!c) return '';
    let out = (c.source || '') + ':' + (c.tool || '') + ':' + (c.status || '') + ':' + (c.threadId || '') + ':' + (c.toolCallId || '') + ':' + (c.description || '') + ':' + (c.message ? c.message.length : 0) + ':' + (c.observedOrder ?? '');
    if (Array.isArray(c.receiverThreadIds) && c.receiverThreadIds.length) out += '|r:' + c.receiverThreadIds.join(',');
    if (Array.isArray(c.children) && c.children.length) {
      out += '|k:';
      for (let i = 0; i < c.children.length; i++) {
        const ch = c.children[i];
        if (ch) out += (ch.sessionId || '') + ':' + (ch.status || '') + ':' + (ch.taskId || '') + ',';
      }
    }
    if (c.agentsStates && typeof c.agentsStates === 'object') {
      out += '|s:';
      const ks = Object.keys(c.agentsStates);
      for (let i = 0; i < ks.length; i++) {
        const k = ks[i], st = c.agentsStates[k];
        out += k + '=' + (st ? (st.status || '') + ':' + (st.title || '') + ':' + (st.role || '') + ':' + (st.message ? st.message.length : 0) : '') + ',';
      }
    }
    return out;
  }
  const liveItemSigCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function computerUseSig(it) {
    return it?.computerUse ? [it.id, it.status, it.computerUse.op, it.computerUse.issue].join(':') : '';
  }
  function liveItemSig(it) {
    if (!it) return '';
    if (it.computerUse) return computerUseSig(it);
    const cacheable = (it.status === 'completed' || it.status === 'done') && !it.error && !it.isError;
    const outHash = fastHash(it.output);
    const aggHash = fastHash(it.aggregatedOutput);
    const detHash = fastHash(it.detail);
    const progHash = fastHash(it.progress);
    if (cacheable && liveItemSigCache) {
      const hit = liveItemSigCache.get(it);
      if (hit && hit.status === it.status
        && hit.outHash === outHash && hit.aggHash === aggHash && hit.detHash === detHash && hit.progHash === progHash
        && hit.fLen === (it.files ? it.files.length : 0)
        && hit.dLen === (it.diffs ? it.diffs.length : 0)
        && hit.tLen === (it.texts ? it.texts.length : 0)
        && hit.collab === it.collaboration) {
        return hit.sig;
      }
    }
    const fSig = it.files && it.files.length ? it.files.map((f) => f && (f.movePath || f.path || '') + ':' + (f.diff ? fastHash(f.diff) : 0)).join(',') : '';
    const dSig = it.diffs && it.diffs.length ? it.diffs.map((d) => d && (d.path || '') + ':' + fastHash(d.oldText) + ':' + fastHash(d.newText)).join(',') : '';
    let lSig = '';
    if (it.locations && it.locations.length) {
      for (let i = 0; i < it.locations.length; i++) { const l = it.locations[i]; lSig += (l ? (l.path || l.name || '') + ':' + (l.line || '') : '') + ','; }
    }
    if (it.reads && it.reads.length) {
      for (let i = 0; i < it.reads.length; i++) { const l = it.reads[i]; lSig += (l ? (l.path || l.name || '') + ':' + (l.line || '') : '') + ','; }
    }
    const tArr = it.texts;
    let tSig = '';
    if (tArr && tArr.length) {
      let total = 0;
      for (let i = 0; i < tArr.length; i++) total += String(tArr[i] || '').length;
      tSig = tArr.length + ':' + fastHash(tArr[tArr.length - 1]) + ':' + total;
    }
    const cSig = it.collaboration ? collabFastSig(it.collaboration) : '';
    const sig = [it.id || '', it.type || '', it.kind || '', it.name || '', it.title || '', it.status || '', it.error ? (typeof it.error === 'string' ? it.error : JSON.stringify(it.error)) : '',
      it.isError ? 1 : 0, it.outputTruncated ? 1 : 0, it.exitCode ?? '', outHash, aggHash, detHash, progHash,
      it.server || '', it.tool || '', it.cwd || '', it.project || '', it.ownerSessionId || '', it.taskId || '', it.isDirectory ? 1 : 0, it.readBatch ? 1 : 0, fSig, dSig, lSig, tSig, cSig].join(';');
    if (cacheable && liveItemSigCache) {
      liveItemSigCache.set(it, {
        status: it.status, outHash, aggHash, detHash, progHash,
        fLen: it.files ? it.files.length : 0,
        dLen: it.diffs ? it.diffs.length : 0,
        tLen: it.texts ? it.texts.length : 0,
        collab: it.collaboration,
        sig
      });
    }
    return sig;
  }
  function liveItemsSig(items) {
    if (!Array.isArray(items) || !items.length) return '0';
    let out = '';
    for (let i = 0; i < items.length; i++) out += (i ? '~' : '') + liveItemSig(items[i]);
    return out;
  }
  function liveToolsSig(tools) {
    if (!Array.isArray(tools) || !tools.length) return '0';
    return tools.map((it) => {
      if (!it) return '';
      if (it.computerUse) return computerUseSig(it);
      return [it.id || '', it.status || '', it.error || '', it.isError ? 1 : 0, it.type || '', it.kind || '', it.name || '', it.tool || '',
        it.summary || '', it.title || '', fastHash(it.detail), fastHash(it.output), it.cwd || '', it.project || '', it.ownerSessionId || '', it.taskId || '',
        it.isDirectory ? 1 : 0, it.readBatch ? 1 : 0, (it.locations || []).length, (it.reads || []).length, (it.files || []).length, (it.diffs || []).length].join(';');
    }).join('~');
  }
  function webCacheSig(ex) {
    const wr = ex.webResults, co = ex.cacheObservations, cit = ex.citations;
    const wrLen = wr ? wr.length : 0, coLen = co ? co.length : 0, citLen = cit ? cit.length : 0;
    const base = wrLen + ':' + citLen + ':' + (ex.webResultsOmitted ? 1 : 0) + ':' + coLen + ':' + (ex.cacheObservationsOmitted ? 1 : 0) + ':' + (ex.cacheObservationCoverage || '');
    if (!wrLen && !coLen) return base;
    let extra = '';
    if (wrLen) {
      for (let i = 0; i < wrLen; i++) {
        const r = wr[i];
        if (!r) continue;
        extra += '|w:' + (r.callId || '') + ':' + (r.status || '') + ':' + (r.error && r.error.code || '') + ':' + (r.citations ? r.citations.length : 0);
        const rs = r.results;
        if (rs && rs.length) {
          extra += '[' + rs.length;
          for (let j = 0; j < rs.length; j++) {
            const x = rs[j];
            if (x) extra += ',' + (x.id || '') + ':' + (x.title || '') + ':' + (x.url || '');
          }
          extra += ']';
        }
      }
    }
    if (coLen) {
      for (let i = 0; i < coLen; i++) {
        const o = co[i];
        if (!o) continue;
        const u = o.usage, cnt = u && u.counts;
        extra += '|c:' + (o.requestId || '') + ':' + (o.sequence ?? '') + ':' + (o.httpStatus ?? '') + ':' + (o.bodyState || '')
          + ':' + (u ? (u.state || '') + ':' + (u.cacheHitRatio ?? '') + ':' + (cnt ? (cnt.prompt ?? '') + '/' + (cnt.fresh ?? '') + '/' + (cnt.read ?? '') + '/' + (cnt.write ?? '') + '/' + (cnt.output ?? '') : '') : '');
      }
    }
    return base + extra;
  }
  function usageGuardSig(u) {
    if (!u) return '';
    const ca = u.cacheAccounting;
    return (u.totalTokens ?? '') + ':' + (u.usageSource || '') + ':' + (u.usageComplete ? 1 : 0) + ':' + (u.inputIncludesCached ? 1 : 0)
      + ':' + (u.inputTokens ?? '') + ':' + (u.outputTokens ?? '') + ':' + (u.cachedInputTokens ?? '') + ':' + (u.cacheWriteInputTokens ?? '')
      + (ca ? ':' + (ca.version ?? '') + '/' + (ca.basis || '') + '/' + (ca.requestCount ?? '') + '/' + (ca.coverageComplete ? 1 : 0) + '/' + (ca.complete ? 1 : 0)
        + '/' + (ca.promptInputTokens ?? '') + '/' + (ca.cachedInputTokens ?? '') + '/' + (ca.cacheWriteInputTokens ?? '') : '');
  }
  function sigParts(m) {
    const ex = m.execution || {};
    const items = ex.items || [];
    // 只跟踪属于当前轮次的受管/协作子会话，避免群聊兄弟通道或其他会话的 rev 抖动破坏 fastPatch
    let liveChildRev = '';
    if (typeof M !== 'undefined' && M && M.children instanceof Map && M.children.size) {
      let linkedIds = null;
      for (const it of items) {
        const kids = it && it.collaboration && it.collaboration.children;
        if (Array.isArray(kids) && kids.length) {
          if (!linkedIds) linkedIds = new Set();
          for (const raw of kids) if (raw && raw.sessionId) linkedIds.add(raw.sessionId);
        }
      }
      if (m.turnId || linkedIds) {
        const parts = [];
        for (const c of M.children.values()) {
          if (!c || c.groupLane) continue;
          const belongs = (m.turnId && c.managedOrigin && c.managedOrigin.parentTurnId === m.turnId) || (linkedIds && linkedIds.has(c.id));
          if (belongs) parts.push(c.id + ':' + (c.rev || '') + ':' + (c.busy ? 1 : 0));
        }
        if (parts.length) liveChildRev = parts.join(',');
      }
    }
    const thoughts = ex.thoughts || [];
    const thoughtSig = thoughts.length ? thoughts.length + ':' + thoughts.reduce((n, x) => n + String((x && x.text) || x || '').length, 0) + ':' + fastHash(String((thoughts[thoughts.length - 1] && thoughts[thoughts.length - 1].text) || thoughts[thoughts.length - 1] || '')) : '0';
    const planSig = ex.plan ? (ex.plan.explanation || '') + ':' + (ex.plan.steps || []).map(x => (x.step || x.title || '') + ':' + (x.status || '')).join(',') : '';
    const act = Array.isArray(ex.activity) ? ex.activity : [];
    let actStruct = '', tailTextSig = '';
    if (act.length) {
      const last = act[act.length - 1];
      const prefix = act.slice(0, -1).map(row => row ? [row.id || '', row.type || '', row.phase || '', row.itemId || '', row.textTruncated ? 1 : 0, fastHash(row.text)].join(':') : '').join(',');
      if (last && last.type === 'text') {
        const raw = typeof last.text === 'string' ? last.text : '';
        const hasInline = Boolean(raw && splitInlineThinkingUi(raw).hasInlineThinking);
        actStruct = [act.length, prefix, last.id || '', last.type, last.phase || '', last.textTruncated ? 1 : 0, raw ? 1 : 0, hasInline ? 1 : 0,
          JSON.stringify(ex.activityCoverage || null), ex.finalActivityId || '', (ex.finalActivityIds || []).join(',')].join(';');
        tailTextSig = [fastHash(raw), fastHash(ex.finalText), fastHash(ex.partialText), fastHash(m.text), fastHash(m.finalText)].join(':');
      } else {
        actStruct = [act.length, prefix, last ? [last.id || '', last.type || '', last.phase || '', last.itemId || '', last.textTruncated ? 1 : 0, fastHash(last.text)].join(':') : '',
          JSON.stringify(ex.activityCoverage || null), ex.finalActivityId || '', (ex.finalActivityIds || []).join(','), fastHash(ex.finalText), fastHash(ex.partialText)].join(';');
        tailTextSig = [fastHash(m.text), fastHash(m.finalText)].join(':');
      }
    } else {
      const raw = typeof m.text === 'string' ? m.text : '';
      const hasInline = Boolean(raw && splitInlineThinkingUi(raw).hasInlineThinking);
      actStruct = ['noact', raw ? 1 : 0, hasInline ? 1 : 0, fastHash(ex.finalText), fastHash(ex.partialText)].join(':');
      tailTextSig = [fastHash(raw), fastHash(m.finalText)].join(':');
    }
    const webSig = webCacheSig(ex);
    const usageSig = usageGuardSig(m.usage);
    const struct = [
      'live', m.status, m.deliveryState || '', m.preparationPhase || '', m.engine, m.project, m.ownerSessionId || '', m.taskId || '', m.turnId || '',
      m.nativeRun ? (m.nativeRun.project || '') + ':' + (m.nativeRun.ownerSessionId || '') : '',
      m.error || '', m.errorCode || '', m.errorInfo ? JSON.stringify(m.errorInfo) : '',
      m.credentialFailure ? JSON.stringify(m.credentialFailure) : '',
      m.artifactCapture ? JSON.stringify(m.artifactCapture) : '',
      m.model || '', m.confirmedModel || '', m.requestedModel || '',
      m.resolvedModel ? JSON.stringify(m.resolvedModel) : '',
      m.memberSnapshot ? JSON.stringify(m.memberSnapshot) : '', m.memberId || '',
      m.effort || '', m.confirmedEffort || '', m.requestedEffort || '',
      m.executionMode || '', m.showThoughts === false ? 0 : 1,
      usageSig, contextTokensValue(m.contextUsage) || '', m.contextTransfer ? m.contextTransfer.messageCount + ':' + (m.contextTransfer.truncated ? 1 : 0) : '',
      (m.artifacts || []).join(','),
      m.approvals && m.approvals.length ? JSON.stringify(m.approvals) : '',
      m.userInputs && m.userInputs.length ? JSON.stringify(m.userInputs) : '',
      m.interactionRequests && m.interactionRequests.length ? JSON.stringify(m.interactionRequests) : '',
      liveItemsSig(items),
      items.length ? (m.tools || []).length : liveToolsSig(m.tools),
      planSig, thoughtSig, actStruct, webSig,
      liveChildRev,
    ].join('|');
    return { structSig: struct, fullSig: struct + '|T:' + tailTextSig };
  }
  function structSig(m) {
    if (!m || ENDED.has(m.status)) return '';
    return sigParts(m).structSig;
  }
  /** 纯正文流式快路径：只替换末尾 .am-text 里的 Markdown，不销毁重绘整条回复与上百张工具卡 */
  function patchStreamText(el, m, ctx) {
    if (!el || !m || m.status !== 'streaming') return false;
    const s = ctx && ctx.session;
    const ex = m.execution || {};
    const rawItems = Array.isArray(ex.items) ? ex.items : [];
    const items = rawItems.length ? rawItems : ((m.tools && m.tools.length) ? legacyItems(m) : rawItems);
    const activity = activityView(m, items);
    let textBox = null, value = '', scopePart = 'text';
    if (activity) {
      if (!activity.textAtTail || !activity.latestText || activity.latestText.textTruncated) return false;
      const row = activity.latestText;
      const rawValue = activity.textOf(row);
      if (!rawValue) return false;
      const split = splitInlineThinkingUi(rawValue);
      const cleaned = browserNoticeText(m, stripSwarmCliBoilerplate(split.text));
      if (split.hasInlineThinking || !cleaned) return false;
      const phase = activity.finalIds.has(row.id) ? 'final' : row.phase === 'final' ? 'partial' : ['commentary', 'partial'].includes(row.phase) ? row.phase : 'unknown';
      textBox = el.querySelector('.am-text[data-activity-id="' + CSS.escape(row.id) + '"]');
      if (!textBox || textBox.dataset.activityPhase !== phase) return false;
      value = cleaned;
      scopePart = 'activity:' + row.id;
    } else {
      const rawValue = typeof m.text === 'string' ? m.text : '';
      if (!rawValue) return false;
      const split = splitInlineThinkingUi(rawValue);
      const cleaned = browserNoticeText(m, stripSwarmCliBoilerplate(split.text));
      if (split.hasInlineThinking || !cleaned) return false;
      textBox = el.querySelector('.am-text');
      if (!textBox || textBox.hasAttribute('data-activity-id')) return false;
      value = cleaned;
    }
    const needAnim = !!(ctx && ctx.streamAppend && animateStreamTail);
    const proposalScope = JSON.stringify([s && s.id || '', m.id || '', scopePart]);
    const fileScope = messageFileScope(m, s);
    textBox.classList.toggle('is-streaming', !!(ctx && ctx.streamActive === true));
    if (MH.md && typeof MH.md.patchDom === 'function') {
      const info = MH.md.patchDom(textBox, value, { proposalScope, fileScope, mentionSpace: mentionSpace(s), trackTailPlain: needAnim });
      if (needAnim) {
        if (info && info.incremental && info.tailNodes && info.tailNodes.length) {
          animateTailRoots(textBox.ownerDocument, info.tailNodes, info.prevTailPlain || '');
        } else if (info && !info.incremental && info.prevFullPlain) {
          animateStreamTail(el, info.prevFullPlain);
        }
      }
    } else {
      const prevMd = needAnim ? textBox.querySelector('.md') : null;
      const previousPlain = prevMd ? prevMd.textContent : '';
      textBox.innerHTML = md(value, { proposalScope, fileScope, mentionSpace: mentionSpace(s) });
      if (needAnim) animateStreamTail(el, previousPlain);
    }
    return true;
  }
  const endedSigCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function endedItemSnap(items) {
    const n = items.length;
    let nativeActions;
    const refs = new Array(n), projects = new Array(n), owners = new Array(n), cwds = new Array(n), tasks = new Array(n);
    const dirs = new Uint8Array(n), errors = new Array(n), errVals = new Array(n), collabs = new Array(n);
    const fLens = new Int32Array(n), fVals = new Array(n), dLens = new Int32Array(n), dVals = new Array(n);
    for (let i = 0; i < n; i++) {
      const it = items[i];
      refs[i] = it;
      if (!it) continue;
      if (it.computerUse) (nativeActions ||= [])[i] = computerUseSig(it);
      projects[i] = it.project; owners[i] = it.ownerSessionId; cwds[i] = it.cwd; tasks[i] = it.taskId;
      dirs[i] = it.isDirectory ? 1 : 0;
      const err = it.error;
      errors[i] = err;
      if (err && typeof err === 'object') {
        errVals[i] = (err.message || '') + '\x1f' + (err.code || '') + '\x1f' + (err.category || '') + '\x1f' + (err.reason || '') + '\x1f' + (err.httpStatus ?? '') + '\x1f' + (err.attempts ?? '');
      }
      if (it.collaboration) collabs[i] = collabFastSig(it.collaboration);
      const fl = it.files;
      if (fl && fl.length) {
        fLens[i] = fl.length;
        if (fl.length === 1) fVals[i] = fl[0] ? (fl[0].movePath || fl[0].path || '') : '';
        else {
          const arr = new Array(fl.length);
          for (let j = 0; j < fl.length; j++) arr[j] = fl[j] ? (fl[j].movePath || fl[j].path || '') : '';
          fVals[i] = arr;
        }
      }
      const dl = it.diffs;
      if (dl && dl.length) {
        dLens[i] = dl.length;
        if (dl.length === 1) dVals[i] = dl[0] ? (dl[0].path || '') : '';
        else {
          const arr = new Array(dl.length);
          for (let j = 0; j < dl.length; j++) arr[j] = dl[j] ? (dl[j].path || '') : '';
          dVals[i] = arr;
        }
      }
    }
    return { n, refs, projects, owners, cwds, tasks, dirs, errors, errVals, collabs, fLens, fVals, dLens, dVals, nativeActions };
  }
  function endedItemSnapMatches(snap, items) {
    if (!snap || snap.n !== items.length) return false;
    const { n, refs, projects, owners, cwds, tasks, dirs, errors, errVals, collabs, fLens, fVals, dLens, dVals } = snap;
    for (let i = 0; i < n; i++) {
      const it = items[i];
      if (it !== refs[i]) return false;
      if (!it) continue;
      if ((it.computerUse || snap.nativeActions?.[i]) && computerUseSig(it) !== snap.nativeActions?.[i]) return false;
      if (it.project !== projects[i] || it.ownerSessionId !== owners[i] || it.cwd !== cwds[i]
        || it.taskId !== tasks[i] || (it.isDirectory ? 1 : 0) !== dirs[i]) return false;
      const err = it.error;
      if (err !== errors[i]) return false;
      if (err && typeof err === 'object') {
        const ev = (err.message || '') + '\x1f' + (err.code || '') + '\x1f' + (err.category || '') + '\x1f' + (err.reason || '') + '\x1f' + (err.httpStatus ?? '') + '\x1f' + (err.attempts ?? '');
        if (ev !== errVals[i]) return false;
      }
      if (it.collaboration) {
        if (collabFastSig(it.collaboration) !== collabs[i]) return false;
      } else if (collabs[i] !== undefined) return false;
      const fl = it.files;
      const flLen = fl ? fl.length : 0;
      if (flLen !== fLens[i]) return false;
      if (flLen === 1) {
        if ((fl[0] ? (fl[0].movePath || fl[0].path || '') : '') !== fVals[i]) return false;
      } else if (flLen > 1) {
        const arr = fVals[i];
        for (let j = 0; j < flLen; j++) {
          if ((fl[j] ? (fl[j].movePath || fl[j].path || '') : '') !== arr[j]) return false;
        }
      }
      const dl = it.diffs;
      const dlLen = dl ? dl.length : 0;
      if (dlLen !== dLens[i]) return false;
      if (dlLen === 1) {
        if ((dl[0] ? (dl[0].path || '') : '') !== dVals[i]) return false;
      } else if (dlLen > 1) {
        const arr = dVals[i];
        for (let j = 0; j < dlLen; j++) {
          if ((dl[j] ? (dl[j].path || '') : '') !== arr[j]) return false;
        }
      }
    }
    return true;
  }
  function endedActSnap(act) {
    const n = act.length;
    const refs = new Array(n), ids = new Array(n), types = new Array(n), phases = new Array(n), texts = new Array(n), trunc = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const r = act[i];
      refs[i] = r;
      if (!r) continue;
      ids[i] = r.id; types[i] = r.type; phases[i] = r.phase; texts[i] = r.text; trunc[i] = r.textTruncated ? 1 : 0;
    }
    return { n, refs, ids, types, phases, texts, trunc };
  }
  function endedActSnapMatches(snap, act) {
    if (!snap || snap.n !== act.length) return false;
    const { n, refs, ids, types, phases, texts, trunc } = snap;
    for (let i = 0; i < n; i++) {
      const r = act[i];
      if (r !== refs[i]) return false;
      if (!r) continue;
      if (r.id !== ids[i] || r.type !== types[i] || r.phase !== phases[i] || r.text !== texts[i] || (r.textTruncated ? 1 : 0) !== trunc[i]) return false;
    }
    return true;
  }
  function endedScalarGuard(m, ex) {
    const tools = m.tools || [];
    const appr = m.approvals && m.approvals.length ? m.approvals.map((a) => a && (a.id + ':' + a.status + ':' + (a.scope || '') + ':' + (a.decisionReason || ''))).join(',') : '';
    const uin = m.userInputs && m.userInputs.length ? m.userInputs.map((x) => x && (x.id + ':' + x.status + ':' + (x.action || ''))).join(',') : '';
    const ireq = m.interactionRequests && m.interactionRequests.length ? m.interactionRequests.map((x) => x && (x.id + ':' + x.status + ':' + (x.action || '') + ':' + (x.unsupportedReason || ''))).join(',') : '';
    const ac = m.artifactCapture;
    const nr = m.nativeRun;
    const cov = ex.activityCoverage;
    const covGuard = cov ? (cov.omittedEntries || 0) + ':' + (cov.truncatedTextChars || 0) + ':' + (cov.complete ? 1 : 0) + ':' + (cov.answerTextOmitted ? 1 : 0) + ':' + (cov.answerMappingComplete ? 1 : 0) : '';
    const cf = m.credentialFailure;
    return (m.status || '') + '\x1f' + (m.engine || '') + '\x1f' + (m.project || '') + '\x1f' + (m.ownerSessionId || '') + '\x1f' + (m.taskId || '')
      + '\x1f' + (nr ? (nr.project || '') + ':' + (nr.ownerSessionId || '') : '')
      + '\x1f' + (m.error || '') + '\x1f' + (m.errorCode || '')
      + '\x1f' + (cf ? (cf.operation || '') + ':' + (cf.reason || '') : '')
      + '\x1f' + (m.model || '') + '\x1f' + (m.confirmedModel || '') + '\x1f' + (m.requestedModel || '') + '\x1f' + (m.effort || '') + '\x1f' + (m.confirmedEffort || '')
      + '\x1f' + (m.executionMode || '') + '\x1f' + (m.showThoughts === false ? '0' : '1')
      + '\x1f' + usageGuardSig(m.usage) + '\x1f' + (m.artifacts && m.artifacts.length ? m.artifacts.join(',') : '')
      + '\x1f' + tools.length + '\x1f' + covGuard + '\x1f' + (ex.thoughts ? ex.thoughts.length : 0)
      + '\x1f' + webCacheSig(ex)
      + '\x1f' + (ac ? (ac.basis || '') + ':' + (ac.baselineStatus || '') + ':' + (ac.truncated ? 1 : 0) + ':' + (ac.ids ? ac.ids.join(',') : '') : '')
      + '\x1f' + appr + '\x1f' + uin + '\x1f' + ireq;
  }
  function sig(m) {
    const ex = m.execution || {};
    // 已结束的回复内容基本不再变化：用指针/标量快照 + WeakMap 缓存（未变动的历史消息 O(1) 零分配命中，避免每 64ms 重复哈希与 JSON.stringify）
    if (ENDED.has(m.status)) {
      const items = ex.items || [];
      const act = Array.isArray(ex.activity) ? ex.activity : [];
      const legacyTools = !items.length && m.tools?.length ? liveToolsSig(m.tools) : '';
      const guard = endedSigCache ? endedScalarGuard(m, ex) + legacyTools : '';
      const cached = endedSigCache ? endedSigCache.get(m) : null;
      if (cached && cached.ex === ex && cached.items === ex.items && cached.tools === m.tools
        && cached.resolvedModel === m.resolvedModel && cached.memberSnapshot === m.memberSnapshot && cached.errorInfo === m.errorInfo
        && cached.text === m.text && cached.finalText === m.finalText && cached.exFinalText === ex.finalText && cached.exPartialText === ex.partialText
        && cached.guard === guard && endedItemSnapMatches(cached.itemSnap, items) && endedActSnapMatches(cached.actSnap, act)) {
        return cached.sig;
      }
      const fileBinding = [m.ownerSessionId, m.taskId, m.nativeRun && [m.nativeRun.project, m.nativeRun.ownerSessionId],
        items.map(it => [it.type, it.kind, it.name, it.cwd, it.project, it.ownerSessionId, it.taskId, it.isDirectory, it.isError, it.readBatch]),
        (m.tools || []).map(it => [it.status, it.error, it.isError, it.type, it.kind, it.name, it.tool, it.cwd, it.project, it.ownerSessionId, it.taskId, it.isDirectory, it.readBatch, it.locations, it.reads, it.files, it.diffs])];
      const itemSig = items.map((it) => {
        if (!it) return '';
        if (it.computerUse) return computerUseSig(it);
        const fSig = (it.files || []).map((f) => f && (f.movePath || f.path || '') + ':' + (f.diff ? f.diff.length : 0)).join(',');
        const dSig = (it.diffs || []).map((d) => d && (d.path || '') + ':' + (d.newText ? d.newText.length : 0)).join(',');
        const lSig = (it.locations || []).concat(it.reads || []).map((l) => l && (l.path || l.name || '') + ':' + (l.line || '')).join(',');
        const tLen = (it.texts || []).reduce((n, x) => n + String(x || '').length, 0);
        const errSig = it.error ? (typeof it.error === 'string' ? it.error : JSON.stringify(it.error)) : '';
        return [it.id || '', it.status || '', errSig, it.outputTruncated ? 1 : 0, (it.output || '').length, (it.detail || '').length, tLen, it.server || '', it.tool || '', fSig, dSig, lSig].join(';');
      }).join('~');
      const collabSig = items.filter((it) => it && it.collaboration).map((it) => JSON.stringify(it.collaboration)).join(',');
      const thoughtsLen = (ex.thoughts || []).reduce((n, x) => n + String((x && x.text) || x || '').length, 0);
      const actSig = [act.length, act.map((r) => r ? [r.id || '', r.type || '', r.phase || '', r.textTruncated ? 1 : 0, fastHash(r.text)].join(':') : '').join(','), JSON.stringify(ex.activityCoverage || null), fastHash(ex.finalText), fastHash(ex.partialText), ex.finalActivityId || '', (ex.finalActivityIds || []).join(','), fastHash(m.finalText)].join(':');
      const result = ['end', m.status, m.engine, m.project, JSON.stringify(fileBinding), (m.text || '').length, m.error || '', m.errorCode || '', JSON.stringify(m.errorInfo), m.credentialFailure && m.credentialFailure.operation || '', m.credentialFailure && m.credentialFailure.reason || '',
        m.artifactCapture && m.artifactCapture.basis || '', m.artifactCapture && m.artifactCapture.baselineStatus || '', m.artifactCapture && m.artifactCapture.truncated || '', m.artifactCapture && JSON.stringify(m.artifactCapture.ids || []) || '', m.model || m.confirmedModel || m.requestedModel || '',
        JSON.stringify([m.resolvedModel, m.memberSnapshot, m.memberId]), m.effort || m.confirmedEffort || '', m.executionMode || '', m.showThoughts, m.usage ? m.usage.totalTokens : '',
        m.usage ? JSON.stringify([m.usage.usageSource, m.usage.usageComplete, m.usage.inputIncludesCached, m.usage.inputTokens, m.usage.cachedInputTokens, m.usage.cacheWriteInputTokens, m.usage.cacheAccounting]) : '',
        m.contextTransfer ? m.contextTransfer.messageCount : '', JSON.stringify(m.artifacts || []), (m.approvals || []).map((a) => a.id + a.status + (a.scope || '') + (a.decisionReason || '')).join(','),
        (m.tools || []).length, legacyTools, items.length, itemSig, collabSig, ex.plan ? ex.plan.length : 0,
        (ex.thoughts || []).length + ':' + thoughtsLen, actSig,
        webCacheSig(ex),
        (m.userInputs || []).concat(m.interactionRequests || []).map((x) => x.id + ':' + x.status + ':' + (x.action || '') + ':' + (x.unsupportedReason || '')).join(',')].join('|');
      if (endedSigCache) {
        endedSigCache.set(m, {
          ex, items: ex.items, tools: m.tools, resolvedModel: m.resolvedModel, memberSnapshot: m.memberSnapshot, errorInfo: m.errorInfo,
          text: m.text, finalText: m.finalText, exFinalText: ex.finalText, exPartialText: ex.partialText,
          guard, itemSnap: endedItemSnap(items), actSnap: endedActSnap(act), sig: result
        });
      }
      return result;
    }
    return sigParts(m).fullSig;
  }

  function focusSelector(a) {
    if (a && a.dataset && a.dataset.uqControl) {
      const card = a.closest('[data-uq-card]');
      return card ? '[data-uq-card="' + CSS.escape(card.dataset.uqCard) + '"] [data-uq-control="' + CSS.escape(a.dataset.uqControl) + '"]' : null;
    }
    if (!a || !a.dataset || !a.dataset.action) return null;
    let sel = '[data-action="' + CSS.escape(a.dataset.action) + '"]';
    ['key', 'mid', 'approval', 'decision', 'task', 'id', 'op', 'request'].forEach((k) => { if (a.dataset[k] != null) sel += '[data-' + k + '="' + CSS.escape(a.dataset[k]) + '"]'; });
    if (a.dataset.nativeOption != null) sel += '[data-native-option="' + CSS.escape(a.dataset.nativeOption) + '"]';
    return sel;
  }
  function diffKey(f) {
    const g = f.closest('[data-mid]');
    return (g ? g.dataset.mid : '') + '|' + (f.dataset.path || '');
  }
  function captureState(el) {
    const st = { focus: null, scrolls: [], diffs: {}, userInputs: [] };
    const a = document.activeElement;
    if (a && a !== el && el.contains(a)) st.focus = focusSelector(a);
    const cards = el.matches?.('[data-uq-card]') ? [el] : el.querySelectorAll('[data-uq-card]');
    cards.forEach((card) => {
      const error = card.querySelector('[data-ir-error]') || card.querySelector('.uq-error');
      const skipped = [];
      if (typeof card.querySelectorAll === 'function') {
        Array.from(card.querySelectorAll('[data-uq-question]')).forEach((fs) => {
          if (fs && fs.dataset && fs.dataset.uqSkipped === 'true') skipped.push(fs.dataset.uqQuestion);
        });
      }
      st.userInputs.push({ key: card.dataset.uqCard, busy: card.getAttribute('aria-busy') === 'true', unavailable: card.dataset.uqUnavailable === 'true', error: error && !error.hidden ? error.textContent : '',
        step: card.dataset && card.dataset.uqStep != null ? Number(card.dataset.uqStep) : null,
        collapsed: !!(card.classList && card.classList.contains('is-collapsed')),
        skipped,
        controls: Array.from(card.querySelectorAll('[data-uq-control]')).map((field) => ({ key: field.dataset.uqControl, type: field.type, value: field.value, checked: field.checked,
          start: field === a ? field.selectionStart : null, end: field === a ? field.selectionEnd : null })) });
    });
    el.querySelectorAll('.pr-out, .relay-text, .step-text, .art-code, .art-md').forEach((o) => {
      if (o.scrollHeight <= o.clientHeight + 1) return;
      const holder = o.closest('[data-key]');
      st.scrolls.push({ k: holder ? holder.dataset.key : '', cls: o.classList[0], top: o.scrollTop, bottom: o.scrollHeight - o.scrollTop - o.clientHeight < 6 });
    });
    el.querySelectorAll('.diff-file').forEach((f) => {
      st.diffs[diffKey(f)] = { collapsed: f.classList.contains('is-collapsed'), all: !f.querySelector('template.diff-rest') };
    });
    return st;
  }
  function restoreState(el, st) {
    if (!st) return;
    (st.userInputs || []).forEach((saved) => {
      const card = el.querySelector('[data-uq-card="' + CSS.escape(saved.key) + '"]');
      if (!card) return; // 已失效、已回答或不同请求不恢复答案。
      saved.controls.forEach((value) => {
        const field = card.querySelector('[data-uq-control="' + CSS.escape(value.key) + '"]');
        if (!field || field.type !== value.type) return;
        if (field.type === 'radio' || field.type === 'checkbox') { if (field.value === value.value) field.checked = value.checked; }
        else { field.value = value.value; if (value.start != null && field.setSelectionRange) field.setSelectionRange(value.start, value.end); }
      });
      if (saved.busy) card.setAttribute('aria-busy', 'true');
      if (saved.unavailable) card.dataset.uqUnavailable = 'true';
      if (saved.busy || saved.unavailable) card.querySelectorAll('input, select, textarea, button').forEach((field) => { field.disabled = true; });
      if (saved.error) { const error = card.querySelector('[data-ir-error]') || card.querySelector('.uq-error'); error.textContent = saved.error; error.hidden = false; }
      if (Array.isArray(saved.skipped) && saved.skipped.length) {
        saved.skipped.forEach((qid) => {
          const fs = card.querySelector('[data-uq-question="' + CSS.escape(String(qid)) + '"]');
          if (fs && fs.dataset) fs.dataset.uqSkipped = 'true';
        });
      }
      if (card.classList && typeof saved.collapsed === 'boolean') card.classList.toggle('is-collapsed', saved.collapsed);
      if (card.dataset && Number.isInteger(saved.step)) card.dataset.uqStep = String(saved.step);
      if (card.classList && card.classList.contains('ir-card') && typeof card.querySelectorAll === 'function') {
        card.querySelectorAll('.ir-choice-opt').forEach((opt) => {
          const inp = opt.querySelector && opt.querySelector('input');
          if (opt.classList) opt.classList.toggle('is-selected', Boolean(inp && inp.checked));
        });
        card.querySelectorAll('.ir-other-row').forEach((row) => {
          const inp = row.querySelector && row.querySelector('.uq-free');
          if (row.classList) row.classList.toggle('is-selected', Boolean(inp && inp.value.trim()));
        });
      }
    });
    el.querySelectorAll('.diff-file').forEach((f) => {
      const was = st.diffs[diffKey(f)];
      if (!was) return;
      if (was.collapsed !== f.classList.contains('is-collapsed')) { const t = f.querySelector('[data-action="diff-toggle"]'); if (t && MH.actions['diff-toggle']) MH.actions['diff-toggle'](t); }
      if (was.all) { const more = f.querySelector('[data-action="diff-more"]'); if (more && MH.actions['diff-more']) MH.actions['diff-more'](more); }
    });
    st.scrolls.forEach((x) => {
      // 同一个 data-key 可能同时在开关按钮和内容容器上：逐个找，找到含这个滚动区的那一个
      const holders = x.k ? Array.from(el.querySelectorAll('[data-key="' + CSS.escape(x.k) + '"]')) : [el];
      let o = null;
      for (const h of holders) { o = x.cls ? h.querySelector('.' + CSS.escape(x.cls)) : null; if (o) break; }
      if (o) o.scrollTop = x.bottom ? o.scrollHeight : x.top;
    });
    if (st.focus) { const f = el.querySelector(st.focus); if (f) f.focus({ preventScroll: true }); }
  }

  /** Visual frames only: never delay, shorten or mutate the model's source text.
      One completed response is not evidence of streaming. Activate only after
      seeing this same mounted, running message append to already received text. */
  function streamFrame(previous, message, options) {
    const m = message || {}, opts = options || {};
    const activity = activityView(m);
    const frame = { id: m.id || '', taskId: m.taskId || '', turnId: m.turnId || '',
      text: activity ? activity.latestText ? activity.textOf(activity.latestText) : '' : typeof m.text === 'string' ? m.text : '',
      activityId: activity && activity.latestText ? activity.latestText.id : '', status: m.status, active: false, append: false };
    const waiting = ['approvals', 'userInputs', 'interactionRequests'].some(key =>
      (m[key] || []).some(request => request.status === 'pending'));
    if (!opts.painted || opts.reduced || m.status !== 'streaming' || waiting || activity && !activity.textAtTail
      || (opts.task && opts.task.status !== 'running') || !previous
      || previous.id !== frame.id || previous.taskId !== frame.taskId
      || (previous.turnId && frame.turnId && previous.turnId !== frame.turnId)
      || previous.status !== 'streaming' || (previous.activityId || '') !== frame.activityId) return frame;
    const extendsText = previous.text.length > 0 && frame.text.length > previous.text.length
      && frame.text.startsWith(previous.text);
    frame.append = extendsText;
    frame.active = extendsText || (previous.active === true && frame.text === previous.text);
    return frame;
  }

  function animateTailRoots(doc, roots, previousText) {
    if (!doc || !roots || !roots.length) return 0;
    let current = '';
    for (let i = 0; i < roots.length; i++) current += roots[i].textContent || '';
    if (current.length <= previousText.length || (previousText && !current.startsWith(previousText))) return 0;
    let offset = previousText.length;
    if (offset && /[\uD800-\uDBFF]/.test(current[offset - 1]) && /[\uDC00-\uDFFF]/.test(current[offset])) offset--;
    const tails = [];
    let walked = 0;
    for (let i = 0; i < roots.length && tails.length < 24; i++) {
      const root = roots[i];
      if (!root) continue;
      if (root.nodeType === 3) {
        const end = walked + root.data.length;
        if (end > offset && root.data) tails.push({ node: root, start: Math.max(0, offset - walked) });
        walked = end;
        continue;
      }
      const walker = doc.createTreeWalker(root, 4);
      let node;
      while ((node = walker.nextNode())) {
        const end = walked + node.data.length;
        if (end > offset && node.data && !(node.parentElement && node.parentElement.closest('button, script, style'))) {
          tails.push({ node, start: Math.max(0, offset - walked) });
        }
        walked = end;
        if (tails.length >= 24) break;
      }
    }
    tails.forEach((tail) => {
      const text = tail.start ? tail.node.splitText(tail.start) : tail.node;
      const fragment = doc.createElement('span');
      fragment.className = 'am-stream-fragment';
      text.parentNode.insertBefore(fragment, text);
      fragment.appendChild(text);
    });
    return tails.length;
  }

  /** Fade only newly appended rendered text, after Markdown has parsed the full
      received message. Wrapping DOM text cannot break links, fences or tools.
      If Markdown reparses an earlier fragment, show it immediately instead. */
  function animateStreamTail(el, previousText) {
    const body = el && el.querySelector('.am-text.is-streaming .md');
    if (!body || typeof previousText !== 'string' || !previousText) return 0;
    return animateTailRoots(body.ownerDocument, [body], previousText);
  }

  let elapsedTimer = null;
  function scheduleElapsedClock() {
    if (elapsedTimer !== null || typeof document === 'undefined' || document.hidden
      || typeof document.querySelectorAll !== 'function' || typeof setTimeout !== 'function') return;
    elapsedTimer = setTimeout(refreshElapsedClock, 1000);
  }
  function refreshElapsedClock() {
    elapsedTimer = null;
    if (document.hidden) return;
    if (typeof MH !== 'undefined' && MH && typeof MH.typingActive === 'function' && MH.typingActive()) {
      elapsedTimer = setTimeout(refreshElapsedClock, 350);
      return;
    }
    const nodes = document.querySelectorAll('[data-live-since]');
    if (!nodes.length) return;
    const now = Date.now();
    for (const node of nodes) {
      const since = Number(node.dataset.liveSince);
      if (!isFinite(since) || since <= 0) continue;
      const ms = Math.max(0, now - since);
      const seconds = Math.round(ms / 1000);
      const text = node.dataset.thClock !== undefined
        ? String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
        : '已用时 ' + ((MH.duration ? MH.duration(ms) : seconds + ' 秒') || '0 秒');
      if (node.textContent !== text) node.textContent = text;
    }
    scheduleElapsedClock();
  }
  function reconcileElapsedClock() {
    if (elapsedTimer !== null) clearTimeout(elapsedTimer);
    refreshElapsedClock();
  }
  function releaseElapsedClock() {
    if (elapsedTimer !== null) Promise.resolve().then(() => {
      if (elapsedTimer !== null) reconcileElapsedClock();
    });
  }

  /* 复制按钮的反馈：优先由 view-thread.js 的复制结果调用 MH.flashCopied；此处兜底无 MH.flashCopied 的独立场景 */
  if (typeof document !== 'undefined' && document.addEventListener) {
    const timers = new WeakMap();
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.am-copy') : null;
      if (!btn || (typeof MH !== 'undefined' && MH && typeof MH.flashCopied === 'function')) return;
      clearTimeout(timers.get(btn));
      btn.classList.remove('is-copied'); void btn.offsetWidth;
      btn.classList.add('is-copied');
      timers.set(btn, setTimeout(() => btn.classList.remove('is-copied'), 1600));
    });
    if (typeof document.querySelectorAll === 'function' && typeof setTimeout === 'function') {
      document.addEventListener('visibilitychange', reconcileElapsedClock);
    }
  }

  MH.msg = {
    codexModelRejected, lastCodexModelRefusal, stripMemberBrief, stripSwarmCliBoilerplate,
    attachmentsHtml, attachmentSignature, videoAttachmentFor, bindImagePreviews, openImage, isImageFailed: (src) => failedImageSrcs.has(src), markImageFailed, scheduleElapsedClock, releaseElapsedClock,
    memberOf, modelEvidence, modelEvidenceText,
    streamFrame, animateStreamTail, replyText, replyStatus, liveActivityText, computerUseLabel,
    captureState, restoreState, agentHtml, userHtml, handoffHtml, relayHtml, groupHandoffHtml, groupNoticeHtml, groupNextHtml, goalHtml, nextHtml, fanoutHtml, fanoutSig, revertHtml, dayHtml, userInputCard, extractAcpAskQuestionRequest, parseAskQuestionMarkdown, questionnaireFromInteraction, escInlineCode, interactionCard, interactionFields, interactionUrl,
    sig, sigParts, structSig, patchStreamText, uiFor, diagnosticText, latestContextTokensFor, countSessionImages, filesOf, fileFacts, fileOwnerAttrs, relPath, parseFiles, renderFilesDiff, diffStats, legacyItems, STEP_STATE, stepGroups, decisionsOf, decidedLabel, summaryOf, dayKey, dayLabel, whenLabel, highlightCommand, looksLikeShellCommand
  };
})();
