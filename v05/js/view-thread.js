/* 彗心 v05 · 任务线程：标题栏（状态、团队进度胶囊、参与者、变更）+ 消息流（增量重绘）+ 状态条 + 输入舱。
   实时数据来自会话 SSE；只重绘签名变化的块，滚动在底部时跟随最新内容。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;

  let ctx = null; // 当前挂载的线程
  const uiStore = new Map(); // 会话 id → 展开状态，切走再回来保持原样
  const blockDomCache = new Map(); // 会话 id → { epoch, cache }（LRU 最多 6 个最近会话，切回 0ms 复用 DOM）
  const BLOCK_DOM_CACHE_MAX = 6;
  const COLD_TAIL_BLOCKS = 16; // 首次打开长会话时先同步渲染底部可视区，前文历史按帧无感回填
  let blockCacheEpoch = 0;
  function invalidateBlockDomCache() { blockCacheEpoch++; blockDomCache.clear(); }
  if (MH.on) {
    MH.on('settings', invalidateBlockDomCache);
    MH.on('spaces', invalidateBlockDomCache);
    MH.on('models', (engine) => { const c = M.models && M.models[engine]; if (c && c.status === 'ready') invalidateBlockDomCache(); });
  }

  /** 选区落在这一块里时先不重绘（流式输出时也能选中复制），选区收起后再补 */
  function selectingIn(el) {
    const ae = typeof document !== 'undefined' ? document.activeElement : null;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT') && el && typeof el.contains === 'function' && el.contains(ae)) return false;
    const sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    try { return sel.getRangeAt(0).intersectsNode(el); } catch (e) { return false; }
  }

  const STEP_STATE = { completed: '已完成', running: '进行中', queued: '排队中', failed: '失败', paused: '已暂停', skipped: '已跳过', pending: '等待中', cancelled: '已取消', interrupted: '已中断' };
  /** 动效工具（core.js 提供；纯内存测试的替身里没有时退回空操作，展开收起照样工作） */
  const NO_MOTION = { height() {}, turn() {}, reveal() {}, enter() {} };
  const motion = () => MH.motion || NO_MOTION;
  /** 脚本里的平滑滚动不受 CSS 的减少动效约束：减少动效时直接跳到位 */
  const smooth = () => (MH.motion && MH.motion.reduced && MH.motion.reduced() ? 'auto' : 'smooth');
  /** 活跃回复的关注目标：等待审批/提问时优先锚定待处理卡片，否则锚定正文主体（长回复按末尾判断与定位） */
  function liveFocusTarget(el, state) {
    if (!el) return null;
    if (state === 'wait' && typeof el.querySelectorAll === 'function') {
      const cards = el.querySelectorAll('.ap-card:not(.is-done), [data-uq-card]');
      for (let i = cards.length - 1; i >= 0; i--) {
        if (cards[i].offsetParent !== null || cards[i].getBoundingClientRect().height > 0) return cards[i];
      }
    }
    return (typeof el.querySelector === 'function' && el.querySelector('.am-body')) || el;
  }
  function computeScrollTop(sc, el, where) {
    const r = el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
    let top;
    if (where === 'latest') {
      const bottomMargin = Math.min(40, Math.max(24, Math.round(sr.height * 0.06)));
      const topPad = 52;
      top = r.height <= sr.height - topPad - bottomMargin
        ? sc.scrollTop + r.top - sr.top - topPad
        : sc.scrollTop + r.bottom - sr.bottom + bottomMargin;
    } else {
      top = sc.scrollTop + r.top - sr.top - (where === 'center' ? Math.max(0, (sr.height - r.height) / 2) : 16);
    }
    return Math.max(0, Math.min(top, sc.scrollHeight - sc.clientHeight));
  }
  /** 只滚动对话区把某一块放到中间、顶部或最新进展末尾。不用 scrollIntoView：目标在列表末尾放不到中间时，它会连带滚动外层
      （overflow: hidden 的 #view 也会被滚动），整页上移、标题栏被推出视口。 */
  function scrollToEl(el, where) {
    if (!ctx || !el) return 0;
    const sc = ctx.scroll;
    const top = computeScrollTop(sc, el, where);
    sc.scrollTo({ top, behavior: smooth() });
    return top;
  }

  /* ================= 块 ================= */
  const HISTORY_BATCH = 100;
  const threadMessages = (s) => typeof M.threadMessages === 'function' ? M.threadMessages(s) : (s.messages || []);
  const nativeTranscript = (s) => typeof M.nativeTranscript === 'function' ? M.nativeTranscript(s) : null;
  const nativeSources = (s) => typeof M.nativeTranscriptSources === 'function' ? M.nativeTranscriptSources(s) : [];
  const isPureMhSession = (s) => !!(s && !s.hasRelocatedHistory && !s.relocatedHistories?.length && !s.nativeHistory && !Object.keys(s.nativeHistories || {}).length && (s.messages || []).some((m) => m && m.role === 'user' && !m.nativeHistoryId));
  const hasNativeTranscript = (s) => !!(s && !isPureMhSession(s) && (nativeSources(s).length || s.nativeId || Object.values(s.nativeIds || {}).some(Boolean) || s.nativeHistory || Object.keys(s.nativeHistories || {}).length));
  function nativeMessageKey(m) {
    const segment = m.segment;
    return String(m.id) + (segment ? ':' + segment.start + ':' + segment.end : '');
  }
  function nativeNoticeHtml(m, attrs, copy, preview) {
    const n = m.notice, task = n.type === 'task_notification', error = n.type === 'api_error';
    const states = { completed: '已完成', failed: '失败', cancelled: '已取消', killed: '已终止', stopped: '已停止', running: '当时进行中', pending: '当时等待中', paused: '当时已暂停', blocked: '当时受阻' };
    const state = task && (preview ? '历史状态待核对' : states[n.status]);
    const title = n.title || (error ? '原生请求错误' : task ? '后台任务通知' : '来源附带记录');
    const summary = error ? '这是原生历史保存的请求失败，当前没有重新发起请求。' : n.summary || '原生会话附带的记录。';
    return '<details class="th-source-notice' + (error || n.status === 'failed' ? ' is-error' : '') + '"' + attrs + ' data-native-notice="' + esc(n.type) + '">' +
      '<summary class="th-source-notice-head" data-action="th-native-notice-view">' + MH.tile(m.engine, 20) + '<span class="th-source-notice-origin">' + esc(MH.engineName(m.engine)) + (preview ? ' · 缓存预览' : ' · 历史记录') + '</span><span class="th-source-notice-title">' + esc(title) + '</span>' + (state ? '<span class="th-source-notice-state">' + esc(state) + '</span>' : '') + MH.icon('chevron-right') + '</summary>' +
      '<div class="th-source-notice-body"><div class="th-source-notice-summary">' + esc(summary) + '</div>' +
      (n.result ? '<div class="th-source-notice-result">' + esc(n.result) + '</div>' : '') +
      '<details class="th-source-notice-detail"><summary data-action="th-native-notice-view">查看原始记录</summary><pre>' + esc(m.text || '') + '</pre></details>' +
      '<div class="th-source-notice-copy">' + copy + '</div></div></details>';
  }
  function nativeMessageHtml(m, sourceId, preview, sourceRevision, owner, pathsBound, nativeId) {
    const key = nativeMessageKey(m), segment = m.segment;
    const partial = segment && (segment.start > 0 || segment.end < segment.total);
    const attrs = ' data-native-message="' + esc(key) + '" data-native-source="' + esc(sourceId) + '"' + (preview ? ' data-native-preview="true"' : '') +
      (owner && pathsBound && MH.msg.fileOwnerAttrs ? MH.msg.fileOwnerAttrs(owner, { source: 'native-workspace-current', nativeSourceId: sourceId, nativeSourceRevision: sourceRevision, nativeId: nativeId || m.nativeId, revision: sourceRevision }) : '') +
      (segment ? ' data-native-start="' + esc(segment.start) + '" data-native-end="' + esc(segment.end) + '"' : '');
    const copy = '<button class="icon-btn icon-btn-xs" type="button" data-action="th-native-copy" data-native-key="' + esc(key) + '" aria-label="' + (partial ? '复制此段' : '复制') + '">' + MH.icon('copy') + '</button>';
    if (m.kind === 'native_notice' && m.notice && m.notice.origin === 'native_metadata' && m.notice.historical === true && ['task_notification', 'api_error', 'source_record'].includes(m.notice.type)) return nativeNoticeHtml(m, attrs, copy, preview);
    const attachments = MH.msg && MH.msg.attachmentsHtml ? MH.msg.attachmentsHtml(m.attachments, {sourceId, sourceRevision}) : '';
    if (m.role === 'user') return '<div class="um th-native-message' + (segment ? ' th-native-segment' : '') + '"' + attrs + '>' + attachments + (m.text ? '<div class="um-bubble">' + esc(m.text) + '</div>' : '') + '<div class="um-foot">' + copy + '</div></div>';
    const head = !segment || segment.start === 0 ? '<div class="am-head">' + MH.tile(m.engine, 24) + '<span class="am-who"><span class="am-name">' + esc(MH.engineName(m.engine)) + '</span></span></div>' : '';
    // Very large complete records also bypass the Markdown renderer's input cap.
    const literal = partial || (m.text || '').length > 128 * 1024;
    const body = literal ? '<div class="th-native-segment-text">' + esc(m.text || '') + '</div>' :
      MH.md ? MH.md.render(m.text || '', { proposals: false, paths: pathsBound === true }) : '<div class="md">' + MH.rich(m.text || '') + '</div>';
    return '<div class="am th-native-message' + (segment ? ' th-native-segment' : '') + '"' + attrs + '>' + head + '<div class="am-body">' + attachments + '<div class="am-text">' + body + '</div><div class="am-foot"><span class="am-acts">' + copy + '</span></div></div></div>';
  }
  function nativeReferenceBlocks(s) {
    if (isPureMhSession(s)) return [];
    const sources = nativeSources(s), state = nativeTranscript(s);
    if (!hasNativeTranscript(s) && !(state && (state.sourceId || state.loading || state.error))) return [];
    const data = state || {}, source = sources.find((item) => item.id === data.sourceId) || sources[0] || {};
    const sourceId = data.sourceId || source.id || '';
    if (ctx && ctx.id === s.id && ctx.readSourceId !== sourceId) { ctx.readSourceId = sourceId; ctx.nativeReadError = false; }
    const preview = data.preview === true;
    const pathsBound = !source.relocated && !preview && data.loaded === true && !data.loading && !data.stale && !data.error && /^nh_[a-f0-9]{64}$/.test(source.id || '') && source.id === sourceId && typeof source.nativeId === 'string' && !!source.nativeId &&
      typeof data.sourceRevision === 'string' && /^[a-f0-9]{64}$/.test(data.sourceRevision) && !!source.project && !!s.project &&
      String(source.project).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === String(s.project).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const more = !preview && !!(data.hasMore || data.nextCursor), coverage = data.coverage || {};
    const limited = coverage.truncated || coverage.history === 'partial' || (coverage.reasons || []).length || (coverage.unsupported || []).length;
    const noSource = !sourceId && data.loaded && !data.loading;
    const unavailable = noSource ? (data.statuses || []).map((item) => MH.engineName(item.engine) + '：' + (item.status === 'unsupported' ? '尚未接通历史查看' : ['missing', 'empty', 'unavailable', 'not_found'].includes(item.status) ? '未找到可读取的原生记录' : '原生记录暂时无法读取')).join('；') || '未找到可读取的原生记录。' : '';
    const readError = data.error || ctx && ctx.id === s.id && ctx.nativeReadError;
    const previewFailed = preview && readError && !data.loading;
    const status = data.copied ? data.messages.length ? '无法核对旧记录的版本，仅显示已导入的副本。' : '没有可核对的旧记录版本，请在原目录查看。'
      : source.relocated && !preview && data.stale && readError ? '无法核对迁移前的原生记录，请在原目录查看。'
      : preview ? previewFailed ? '原生记录校验失败，显示旧预览（只读）；请重新读取。' : '缓存预览，正在核对原生记录…' : data.stale ? '原生记录已变化，请重新读取。' : unavailable || (readError ? '无法读取原生记录，请重试。' : limited ? '部分原生正文暂不能展示。' : '');
    const toolNote = !preview && coverage.toolDetails === 'not_imported' ? '工具详情尚未接通。' : '';
    const mhMsgs = threadMessages(s);
    const hasMhUser = mhMsgs.some((m) => m && m.role === 'user');
    const mhCounts = new Map();
    if (hasMhUser) {
      mhMsgs.forEach((m) => {
        if (!m || !['user', 'agent'].includes(m.role)) return;
        const k = m.role + '\0' + String(m.text || '').trim();
        mhCounts.set(k, (mhCounts.get(k) || 0) + 1);
      });
    }
    const nativeMsgs = (data.messages || []).filter((m) => {
      if (!m || !['user', 'agent'].includes(m.role)) return false;
      if (hasMhUser && !m.segment && m.kind !== 'native_notice') {
        const k = m.role + '\0' + String(m.text || '').trim();
        const rem = mhCounts.get(k) || 0;
        if (rem > 0) { mhCounts.set(k, rem - 1); return false; }
      }
      return true;
    });
    if (hasMhUser && !nativeMsgs.length && !more && !data.loading && !readError && !data.stale && !noSource && !s.relocatedHistories?.length) return [];
    const label = '<span>' + (preview ? '缓存预览' : source.relocated ? '迁移前的原生记录' : '原生记录') + (source.engine ? ' · ' + esc(MH.engineName(source.engine)) : '') + '</span>';
    const picker = sources.length > 1 ? '<button class="btn btn-ghost btn-sm" type="button" data-action="th-native-source" aria-haspopup="menu">切换记录来源</button>' : '';
    const retry = '<button class="btn btn-ghost btn-sm" type="button" data-action="th-native-refresh">重新读取</button>';
    const action = data.copied ? '<span>只读</span>' : preview ? previewFailed ? retry : '<span>只读预览</span>' : readError || data.stale || noSource ? retry :
      more ? '<button class="btn btn-ghost btn-sm" type="button" data-action="th-native-earlier"' + (data.loading ? ' disabled' : '') + '>' + (data.loading ? '正在读取…' : '加载更早的消息') + '</button>' :
      data.loading || !data.loaded ? '<span role="status">正在读取原生记录…</span>' : '<span class="th-native-start">已到可读记录开头</span>';
    const out = [{ key: 'native:control', historical: true,
      sig: JSON.stringify([sourceId, sources.map((item) => [item.id, item.engine, item.relocated]), !!data.loading, !!data.loaded, !!data.stale, !!data.error, preview, more, status, toolNote]),
      html: () => '<div class="th-native-history" data-native-control><div class="th-native-head">' + label + picker + '</div><div class="th-native-paging">' + action + '</div>' + (status ? '<p class="th-native-note" role="status">' + esc(status) + '</p>' : '') + (toolNote ? '<p class="th-native-note">' + esc(toolNote) + '</p>' : '') + '</div>' }];
    for (const m of nativeMsgs) {
      const key = nativeMessageKey(m);
      out.push({ key: 'native:' + sourceId + ':' + key, historical: true,
        sig: JSON.stringify([data.sourceRevision, preview, pathsBound, m.role, m.engine, key, (m.text || '').length, m.kind, m.notice, MH.msg && MH.msg.attachmentSignature && MH.msg.attachmentSignature(m.attachments)]), html: () => nativeMessageHtml(m, sourceId, preview, data.sourceRevision, s, pathsBound, source.nativeId) });
    }
    if (mhMsgs.length) out.push({ key: 'native:mh-boundary', historical: true, sig: 'MH', html: () => '<div class="th-native-divider">彗心续写</div>' });
    return out;
  }
  // This is a DOM window over the complete local snapshot, not API pagination.
  // Keep older live requests reachable even when their surrounding history is folded.
  function historyWindow(messages, requestedStart) {
    let start = Math.max(0, Math.min(messages.length, requestedStart || 0));
    if (start && messages[start] && messages[start].role === 'agent' && messages[start - 1].role === 'user') start--;
    const retained = new Set();
    for (let i = 0; i < start; i++) {
      const m = messages[i];
      if (M.isLiveMessage(m) && ['approvals', 'userInputs', 'interactionRequests'].some((key) => (m[key] || []).some((r) => r.status === 'pending'))) {
        retained.add(i);
        if (i && messages[i - 1].role === 'user') retained.add(i - 1);
      }
    }
    return { start, hidden: start - retained.size, messages: [...retained].sort((a, b) => a - b).map((i) => messages[i]).concat(messages.slice(start)) };
  }
  const taskBlockMetaCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function taskBlockSig(task) {
    if (!task) return '';
    const qr = task.queueReason;
    const qrCode = qr ? (qr.code || '') : '';
    const qrLim = qr ? (qr.limit || '') : '';
    if (taskBlockMetaCache) {
      const hit = taskBlockMetaCache.get(task);
      if (hit && hit.status === task.status && hit.finishedAt === task.finishedAt && hit.revertedAt === task.revertedAt
        && hit.qrCode === qrCode && hit.qrLim === qrLim && hit.memberId === task.memberId
        && hit.error === task.error && hit.pausedReason === task.pausedReason
        && hit.resumedBy === task.resumedBy
        && hit.memberSnapshot === task.memberSnapshot && hit.resolvedModel === task.resolvedModel
        && hit.errorInfo === task.errorInfo) {
        return hit.sig;
      }
    }
    const extra = (task.memberSnapshot ? JSON.stringify(task.memberSnapshot) : '')
      + '\x1f' + (task.memberId || '')
      + '\x1f' + (task.resolvedModel ? JSON.stringify(task.resolvedModel) : '')
      + '\x1f' + (task.errorInfo ? JSON.stringify(task.errorInfo) : '')
      + '\x1f' + (task.error || '')
      + '\x1f' + (task.pausedReason || '')
      + '\x1f' + (task.resumedBy || '');
    const sig = task.status + task.finishedAt + (task.revertedAt || '') + (qr ? qrCode + ':' + qrLim : '') + extra;
    if (taskBlockMetaCache) {
      taskBlockMetaCache.set(task, {
        status: task.status, finishedAt: task.finishedAt, revertedAt: task.revertedAt,
        qrCode, qrLim, memberId: task.memberId, error: task.error, pausedReason: task.pausedReason,
        resumedBy: task.resumedBy,
        memberSnapshot: task.memberSnapshot, resolvedModel: task.resolvedModel, errorInfo: task.errorInfo,
        sig
      });
    }
    return sig;
  }
  const swarmSignalCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function messageHasSwarmSignalCached(m) {
    if (!MH.swarm || !MH.swarm.messageHasSwarmSignal || !m) return false;
    const live = m.status === 'streaming' || m.status === 'stopping';
    if (!live && swarmSignalCache) {
      const itemsLen = m.execution && m.execution.items ? m.execution.items.length : 0;
      const toolsLen = m.tools ? m.tools.length : 0;
      const hit = swarmSignalCache.get(m);
      if (hit && hit.itemsLen === itemsLen && hit.toolsLen === toolsLen) return hit.val;
      const val = !!MH.swarm.messageHasSwarmSignal(m);
      swarmSignalCache.set(m, { itemsLen, toolsLen, val });
      return val;
    }
    return !!MH.swarm.messageHasSwarmSignal(m);
  }
  // Presentation only. Keep the real message id, approvals and task actions
  // on the latest part. Never mutate the transcript or create a model turn.
  function splitSteerReply(reply, delivery, input) {
    const cut = delivery.steerReplyChars, mark = delivery.steerReplyBoundary;
    const text = reply.text || '', ex = reply.execution || {};
    if (!Number.isSafeInteger(cut) || cut < 0 || cut > text.length) return null;
    const items = ex.items || [];
    const count = mark?.itemCount ?? items.length;
    if (!Number.isSafeInteger(count) || count < 0 || count > items.length) return null;
    const before = { items: items.slice(0, count) };
    const after = { ...ex, items: items.slice(count) };
    if (Array.isArray(ex.activity)) {
      const rows = ex.activity;
      let index = -1, chars = mark?.activityChars || 0;
      if (mark?.activityId != null) {
        index = rows.findIndex(row => row.id === mark.activityId);
        // An evicted or truncated boundary cannot be safely inferred.
        if (index < 0 || rows[index].textTruncated || chars > (rows[index].text || '').length) return null;
      } else if (cut) {
        // Legacy Pi snapshots without a row cursor are only separable when
        // their text projection matches the complete reply exactly.
        if (rows.filter(r => r.type === 'text').map(r => r.text).join('') !== text) return null;
        chars = cut;
        index = rows.findIndex(row => {
          if (row.type !== 'text') return false;
          if (chars <= row.text.length) return true;
          chars -= row.text.length;
          return false;
        });
      }
      before.activity = rows.slice(0, index + 1);
      after.activity = rows.slice(index + 1);
      const tail = rows[index];
      if (tail?.text && chars < tail.text.length) {
        before.activity[index] = { ...tail, text: tail.text.slice(0, chars) };
        after.activity.unshift({ ...tail, text: tail.text.slice(chars) });
      }
      if (!mark) {
        const older = new Set(before.activity.filter(row => row.type === 'tool').map(row => row.itemId));
        before.items = items.filter(item => older.has(item.id));
        after.items = items.filter(item => !older.has(item.id));
      }
    }
    // A fresh receipt can arrive before the first new token. Move the active
    // status immediately, but keep the recovery link for a silent terminal ACK.
    const waiting = mark && (reply.status === 'streaming' || reply.status === 'stopping');
    const finalOnly = mark && cut === text.length && reply.finalText?.length > mark.finalChars && reply.finalText !== text;
    if (cut === text.length && !after.items.length && !after.activity?.length && !waiting && !finalOnly) return null;
    const earlier = {
      id: (reply.sourceReplyId || reply.id) + ':before:' + input.id, role: 'agent',
      sourceReplyId: reply.sourceReplyId || reply.id, steerFragment: true, status: 'completed',
      engine: reply.engine, memberId: reply.memberId, memberSnapshot: reply.memberSnapshot,
      createdAt: reply.createdAt, project: reply.project, showThoughts: reply.showThoughts,
      execution: before, text: text.slice(0, cut)
    };
    const later = { ...reply, execution: after, text: text.slice(cut), createdAt: input.createdAt || reply.createdAt };
    if (finalOnly) later.text = later.finalText = reply.finalText.slice(mark.finalChars);
    if (items.length && !after.items.length) later.tools = [];
    if (cut && later.finalText === text) later.finalText = later.text;
    for (const key of ['finalText', 'partialText']) if (cut && after[key] === text) after[key] = later.text;
    return { earlier, later };
  }

  function projectSteers(s, allMessages, visible) {
    const matches = new Map(), split = new Set(), tails = new Map(), byReply = new Map();
    let replies;
    function steerReply(input) {
      if (!input.steer || !input.expectedTurnId) return null;
      if (!replies) {
        replies = new Map();
        for (const item of allMessages) {
          if (item.role !== 'agent' || !item.turnId) continue;
          const key = JSON.stringify([item.laneSessionId || s.id, item.turnId]);
          replies.set(key, replies.has(key) ? null : item);
        }
      }
      const reply = replies.get(JSON.stringify([input.laneSessionId || s.id, input.expectedTurnId]));
      if (!reply || (input.steerReplyId && input.steerReplyId !== (reply.laneMessageId || reply.id))
        || (input.memberId && reply.memberId && input.memberId !== reply.memberId)) return null;
      return reply;
    }
    for (const input of visible) {
      if (input.role !== 'user' || !input.steer) continue;
      for (const delivery of input.groupSteerDeliveries ? Object.values(input.groupSteerDeliveries) : [input]) {
        const reply = steerReply(delivery);
        if (!reply) continue;
        if (delivery === input) matches.set(input, reply);
        if (!byReply.has(reply)) byReply.set(reply, []);
        byReply.get(reply).push({ input, delivery });
      }
    }
    const fronts = new Map();
    for (const [reply, cuts] of byReply) {
      let part = reply;
      // Offsets are relative to the original message, so cut newest first.
      for (let i = cuts.length - 1; i >= 0; i--) {
        const { input, delivery } = cuts[i];
        const pair = splitSteerReply(part, delivery, input);
        if (!pair) continue;
        split.add(input);
        if (!tails.has(input)) tails.set(input, []);
        tails.get(input).push(pair.later);
        part = pair.earlier;
      }
      if (part !== reply) fronts.set(reply, part);
    }
    if (!fronts.size) return { messages: visible, matches, split };
    const messages = [];
    for (const m of visible) {
      const prefix = fronts.get(m);
      if (!prefix) messages.push(m);
      else if (prefix.text || prefix.execution.items.length || prefix.execution.activity?.length) messages.push(prefix);
      if (tails.has(m)) messages.push(...tails.get(m));
    }
    return { messages, matches, split };
  }

  /* ================= 团队多成员视角：实况摘要、成员筛选、并排双栏、离屏浮标 ================= */
  const LANES_MIN_WIDTH = 720;
  function teamSpaceOf(s) {
    return s && s.spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(s.spaceId) : null;
  }
  function msgMemberId(m, s, sp) {
    if (!m) return null;
    const direct = m.memberId || (m.memberSnapshot && m.memberSnapshot.memberId) || (m.groupTurn && m.groupTurn.targetMemberId) || null;
    if (direct) return direct;
    if (m.role === 'agent' && m.engine && sp && Array.isArray(sp.members)) {
      if (s && s.groupParentMemberId && !m.laneSessionId) {
        const owner = sp.members.find((x) => x && x.id === s.groupParentMemberId && x.engine === m.engine);
        if (owner) return owner.id;
      }
      const sameEng = sp.members.filter((x) => x && x.engine === m.engine);
      if (sameEng.length === 1) return sameEng[0].id;
    }
    return null;
  }
  function queuedMirror(m) {
    // A group placeholder is marked streaming before it has a lane reply.
    if (m.status !== 'streaming' || m.laneMessageId || m.turnId) return false;
    if (m.deliveryState === 'queued') return true;
    return !!(m.laneSessionId && !m.text && !m.asyncQuestions?.length &&
      (m.taskId && M.task?.(m.taskId)?.status === 'queued' || !m.startedAt && !m.execution?.items?.length));
  }
  function msgHasPendingWait(m) {
    if (!m || m.status !== 'streaming' || m.executionEnded) return null;
    if ((m.userInputs || []).some((u) => u && u.status === 'pending' && u.isBlocking !== false)) return '等你回答';
    if ((m.interactionRequests || []).some((r) => r && r.status === 'pending' && r.isBlocking !== false)) return '等你确认';
    if ((m.approvals || []).some((a) => a && a.status === 'pending')) return '等你审批';
    return null;
  }
  function liveActivityLabelOf(m) {
    if (!m) return '准备中';
    if (m.status === 'stopping') return '正在停止';
    const tools = Array.isArray(m.tools) ? m.tools : [];
    const items = Array.isArray(m.execution?.items) && m.execution.items.length ? m.execution.items : tools;
    const n = items.length;
    let cur = null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it && M.isRunningStatus(it.status)) { cur = it; break; }
    }
    if (!cur && items.length) cur = items[items.length - 1];
    const isCurRunning = Boolean(cur && M.isRunningStatus(cur.status));
    const curName = cur ? String(cur.server || '') + ' ' + String(cur.tool || cur.type || cur.kind || cur.title || cur.summary || '') : '';
    const isBrowser = Boolean(cur && (cur.browserAction || /(?:mh_browser|mh_browse|browser_)/i.test(curName)));
    const isSubagent = Boolean(cur && (cur.collaboration || /(?:mh_delegate|mh_spawn|mh_wait|swarm)/i.test(curName)));
    if (isCurRunning) {
      if (cur.computerUse) return '调用 Computer Use';
      if (isBrowser) return n > 1 ? '操作浏览器 · ' + n + '步' : '操作浏览器';
      if (isSubagent) return '子智能体协作';
      if (cur.type === 'commandExecution' || cur.kind === 'commandExecution') return n > 1 ? '运行命令 · ' + n + '步' : '运行命令';
      if (['read', 'edit', 'write', 'patch', 'fileChange'].includes(cur.type || cur.kind)) return n > 1 ? '读写文件 · ' + n + '步' : '读写文件';
      return n > 1 ? '执行中 · ' + n + '步' : '正在执行';
    }
    const latestActivity = m.execution?.activity?.at(-1);
    if (cur?.computerUse?.issue && MH.msg?.computerUseLabel &&
        (!latestActivity || latestActivity.type === 'tool' && latestActivity.itemId === cur.id)) {
      return MH.msg.computerUseLabel(cur, true);
    }
    if (m.text && String(m.text).trim()) return '输出回复中';
    if (n > 0) {
      if (isBrowser) return '浏览器 · ' + n + '步';
      if (isSubagent) return '子智能体 · ' + n + '步';
      return '执行中 · ' + n + '步';
    }
    const hasThought = Boolean((m.thoughts && m.thoughts.length) || (m.execution && Array.isArray(m.execution.activity) && m.execution.activity.some((a) => a && a.type === 'reasoning')));
    return hasThought ? '正在思考' : '思考中';
  }
  function teamMemberLiveInfo(s, member, messages, offers) {
    if (!s || !member) return { member, state: 'idle', label: '未发言', count: 0, latest: null, liveMid: null, elapsedSince: 0, doneKey: '' };
    const sp = teamSpaceOf(s);
    const msgs = Array.isArray(messages) ? messages : threadMessages(s);
    const own = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m && m.role === 'agent' && !m.steerFragment && msgMemberId(m, s, sp) === member.id) own.push(m);
    }
    let waitMsg = null, waitLabel = '', queued = false;
    for (let i = own.length - 1; i >= 0; i--) {
      const wl = msgHasPendingWait(own[i]);
      if (wl) { waitMsg = own[i]; waitLabel = wl; break; }
    }
    if (waitMsg) {
      return {
        member, state: 'wait', label: waitLabel, count: own.length, latest: waitMsg, liveMid: waitMsg.id,
        elapsedSince: 0, doneKey: waitMsg.id + ':wait'
      };
    }
    let liveMsg = null;
    for (let i = own.length - 1; i >= 0; i--) {
      const m = own[i];
      if (!M.isLiveMessage(m) || m.executionEnded) continue;
      if (queuedMirror(m)) { queued = true; continue; }
      liveMsg = m; break;
    }
    if (liveMsg) {
      const offer = liveMsg.asyncQuestions?.length && (offers || codexReplyOffers(s)).find(x => x.message.id === liveMsg.id);
      return {
        member, state: offer ? 'wait' : 'work', label: offer ? '有问题可回答' : liveActivityLabelOf(liveMsg),
        count: own.length, latest: liveMsg, liveMid: liveMsg.id,
        elapsedSince: liveMsg.startedAt || liveMsg.createdAt || 0, doneKey: offer ? offer.request.id : liveMsg.id + ':work'
      };
    }
    const laneSid = s.groupLanes && s.groupLanes[member.id];
    const hasQueued = typeof M.sessionTasks === 'function' && (
      M.sessionTasks(s.id).some((t) => t && (t.status === 'queued' || t.status === 'starting' || t.status === 'running') && (t.memberId === member.id || (laneSid && t.sessionId === laneSid)))
      || (laneSid ? M.sessionTasks(laneSid).some((t) => t && (t.status === 'queued' || t.status === 'starting' || t.status === 'running')) : false)
    );
    const lastOwn = own.length ? own[own.length - 1] : null;
    if (queued || hasQueued) {
      return {
        member, state: 'work', label: '排队中', count: own.length, latest: lastOwn, liveMid: null,
        elapsedSince: 0, doneKey: (lastOwn ? lastOwn.id : '') + ':queued'
      };
    }
    if (lastOwn) {
      return {
        member, state: 'done', label: own.length > 1 ? own.length + ' 条回复' : '已回复', count: own.length, latest: lastOwn, liveMid: lastOwn.id,
        elapsedSince: 0, doneKey: lastOwn.id + ':' + (lastOwn.status || '') + ':' + (lastOwn.finishedAt || '')
      };
    }
    return { member, state: 'idle', label: '未发言', count: 0, latest: null, liveMid: null, elapsedSince: 0, doneKey: '' };
  }
  function teamThreadMembers(s, messages) {
    if (!s || s.parentSessionId) return [];
    const sp = teamSpaceOf(s);
    const lanes = s.groupLanes || {};
    const laneKeys = Object.keys(lanes);
    const list = [];
    const seen = new Set();
    const pushMember = (m) => {
      if (!m || !m.id || seen.has(m.id)) return;
      seen.add(m.id);
      list.push(m);
    };
    if (sp && Array.isArray(sp.members)) sp.members.forEach(pushMember);
    laneKeys.forEach((id) => {
      if (seen.has(id)) return;
      const laneS = M.session(lanes[id]);
      pushMember({ id, name: (laneS && laneS.memberSnapshot && laneS.memberSnapshot.name) || id, engine: (laneS && laneS.engine) || s.engine || '' });
    });
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || m.role !== 'agent') continue;
      const mid = msgMemberId(m, s, sp);
      if (mid && !seen.has(mid)) {
        const snap = m.memberSnapshot || {};
        pushMember({ id: mid, name: snap.name || mid, engine: snap.engine || m.engine || s.engine || '', color: snap.color, avatar: snap.avatar, role: snap.role });
      }
    }
    if (list.length < 2) return [];
    const offers = codexReplyOffers(s);
    const infos = list.map((m) => teamMemberLiveInfo(s, m, messages, offers));
    const hasActivity = messages.some((m) => m && (m.role === 'agent' || m.role === 'user')) || infos.some((x) => x.state === 'work' || x.state === 'wait');
    return hasActivity ? infos : [];
  }
  function filterMessagesForMember(s, sp, msgs, memberId) {
    if (!memberId) return msgs;
    const matchedUserIds = new Set();
    const ownRoundIds = new Set();
    const linkedUsers = new Set();
    const linkedRounds = new Set();
    const handoffExcludedUsers = new Set();
    const handoffExcludedRounds = new Set();
    let lastUser = null;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m) continue;
      if (m.role === 'user') {
        if (m.kind === 'group_turn') {
          const gt = m.groupTurn || {};
          if (gt.kind === 'handoff') {
            const next = msgs[i + 1];
            const nextMid = next && next.role === 'agent' ? msgMemberId(next, s, sp) : null;
            const target = gt.targetMemberId || nextMid;
            if (target === memberId && gt.fromMemberId !== memberId) {
              if (gt.triggerUserMessageId) handoffExcludedUsers.add(gt.triggerUserMessageId);
              if (gt.roundId) handoffExcludedRounds.add(gt.roundId);
            }
          }
          continue;
        }
        lastUser = m;
        continue;
      }
      if (m.role !== 'agent' || m.steerFragment) continue;
      // Parent user bubbles have no recipient. Retry rounds can refer back
      // to an older prompt even when the most recent prompt is unrelated.
      const target = msgMemberId(m, s, sp);
      if (!target) continue;
      const gt = m.groupTurn || {};
      const { triggerUserMessageId: trigger, roundId } = gt;
      if (gt.kind === 'handoff') {
        if (target === memberId && gt.fromMemberId !== memberId) {
          if (trigger) handoffExcludedUsers.add(trigger);
          if (roundId) handoffExcludedRounds.add(roundId);
        }
        continue;
      }
      if (trigger) linkedUsers.add(trigger);
      if (roundId) linkedRounds.add(roundId);
      if (target !== memberId) continue;
      if (trigger) matchedUserIds.add(trigger);
      if (roundId) ownRoundIds.add(roundId);
      if (!trigger && !roundId && lastUser?.id && !lastUser.groupRoundId && !lastUser.memberId && !lastUser.steer) {
        matchedUserIds.add(lastUser.id);
      }
    }
    return msgs.filter((m, idx) => {
      if (!m) return false;
      if (m.role === 'agent') return msgMemberId(m, s, sp) === memberId;
      if (m.role === 'user') {
        if (m.kind === 'group_turn') {
          const gt = m.groupTurn || {};
          const next = msgs[idx + 1];
          const nextMid = next && next.role === 'agent' ? msgMemberId(next, s, sp) : null;
          return gt.kind === 'handoff' && (gt.targetMemberId === memberId || (!gt.targetMemberId && nextMid === memberId));
        }
        if (linkedUsers.has(m.id)) return matchedUserIds.has(m.id);
        if (linkedRounds.has(m.groupRoundId)) return ownRoundIds.has(m.groupRoundId);
        if (m.steer && m.groupSteerDeliveries) return Object.hasOwn(m.groupSteerDeliveries, memberId);
        if (m.groupTargetMode === 'all' || m.mentionAll) return true;
        if (Array.isArray(m.mentionedMemberIds) && m.mentionedMemberIds.includes(memberId)) return true;
        if (m.memberId === memberId) return true;
        if ((handoffExcludedUsers.has(m.id) || (m.groupRoundId && handoffExcludedRounds.has(m.groupRoundId)))
          && !matchedUserIds.has(m.id)
          && !(m.groupRoundId && ownRoundIds.has(m.groupRoundId))) {
          return false;
        }
        const targetsOther = Boolean(
          (m.memberId && m.memberId !== memberId)
          || (Array.isArray(m.mentionedMemberIds) && m.mentionedMemberIds.length && !m.mentionedMemberIds.includes(memberId))
        );
        return !targetsOther && (matchedUserIds.has(m.id) || m.groupTargetMode !== 'single');
      }
      if (m.role === 'handoff' || m.kind === 'handoff') return true;
      return true;
    });
  }
  function memberAvatarHtml(m, size, stateKey) {
    if (MH.spaces && typeof MH.spaces.avatar === 'function') return MH.spaces.avatar(m, size, stateKey || 'idle');
    return MH.tile(m.engine || 'codex', size);
  }
  const LANES_MAX_VISIBLE = 2;
  function canUseLanes(infos) {
    if (!ctx || !infos || infos.length < 2) return false;
    const w = ctx.threadEl ? ctx.threadEl.clientWidth : 0;
    return !w || w >= LANES_MIN_WIDTH;
  }
  function defaultLanePairIds(infos) {
    if (!Array.isArray(infos) || !infos.length) return [];
    if (infos.length <= LANES_MAX_VISIBLE) return infos.map((x) => x.member.id);
    const picked = [];
    const seen = new Set();
    const take = (pred) => {
      for (let i = 0; i < infos.length && picked.length < LANES_MAX_VISIBLE; i++) {
        const x = infos[i];
        const id = x && x.member && x.member.id;
        if (!id || seen.has(id) || !pred(x)) continue;
        seen.add(id);
        picked.push(id);
      }
    };
    take((x) => x.state === 'work' || x.state === 'wait');
    take((x) => x.count > 0);
    take(() => true);
    const pickedSet = new Set(picked);
    return infos.filter((x) => pickedSet.has(x.member.id)).map((x) => x.member.id);
  }
  function resolveLanePair(infos, ui) {
    if (!Array.isArray(infos) || !infos.length) return [];
    if (infos.length <= LANES_MAX_VISIBLE) {
      if (ui) {
        ui.lanePair = infos.map((x) => x.member.id);
        ui.laneSingleIntent = false;
      }
      return infos.slice();
    }
    const validSet = new Set(infos.map((x) => x.member.id));
    const raw = ui && Array.isArray(ui.lanePair) ? ui.lanePair : [];
    const kept = [];
    const seen = new Set();
    for (let i = 0; i < raw.length && kept.length < LANES_MAX_VISIBLE; i++) {
      const id = String(raw[i] || '');
      if (!id || seen.has(id) || !validSet.has(id)) continue;
      seen.add(id);
      kept.push(id);
    }
    if (!kept.length) {
      const defs = defaultLanePairIds(infos);
      defs.forEach((id) => kept.push(id));
      if (ui) ui.laneSingleIntent = false;
    } else if (kept.length === 1 && !(ui && ui.laneSingleIntent)) {
      const defs = defaultLanePairIds(infos);
      for (let i = 0; i < defs.length && kept.length < LANES_MAX_VISIBLE; i++) {
        if (!kept.includes(defs[i])) kept.push(defs[i]);
      }
      for (let i = 0; i < infos.length && kept.length < LANES_MAX_VISIBLE; i++) {
        const id = infos[i].member.id;
        if (!kept.includes(id)) kept.push(id);
      }
    }
    if (ui) ui.lanePair = kept.slice();
    const chosenSet = new Set(kept);
    return infos.filter((x) => chosenSet.has(x.member.id));
  }
  function computeSteppedStart(total, indices, first, last, canPrev, canNext, dir) {
    if (total < 3) return -1;
    if (dir > 0) {
      if (!canNext) return -1;
      if (indices.length === 1) return Math.min(total - 2, first);
      if (last === first + 1) return Math.min(total - 2, first + 1);
      return last < total - 1 ? last : total - 2;
    }
    if (dir < 0) {
      if (!canPrev) return -1;
      if (indices.length === 1) return Math.max(0, first - 1);
      if (last === first + 1) return Math.max(0, first - 1);
      return first > 0 ? first - 1 : 0;
    }
    return -1;
  }
  function lanePairNavState(infos, chosen) {
    const list = Array.isArray(infos) ? infos : [];
    const shown = Array.isArray(chosen) ? chosen : [];
    const chosenIds = new Set(shown.map((x) => x.member.id));
    const indices = [];
    for (let i = 0; i < list.length; i++) {
      if (chosenIds.has(list[i].member.id)) indices.push(i);
    }
    const total = list.length;
    const firstIdx = indices.length ? indices[0] : 0;
    const lastIdx = indices.length ? indices[indices.length - 1] : 0;
    let indexText = '0 / ' + total;
    if (indices.length === 2) {
      indexText = indices[1] === indices[0] + 1
        ? (indices[0] + 1) + '–' + (indices[1] + 1) + ' / ' + total
        : (indices[0] + 1) + '·' + (indices[1] + 1) + ' / ' + total;
    } else if (indices.length === 1) {
      indexText = (indices[0] + 1) + ' / ' + total;
    }
    const leftHidden = [];
    const rightHidden = [];
    for (let i = 0; i < list.length; i++) {
      if (chosenIds.has(list[i].member.id)) continue;
      if (i < lastIdx) leftHidden.push(list[i]);
      if (i > firstIdx) rightHidden.push(list[i]);
    }
    const canPrev = leftHidden.length > 0;
    const canNext = rightHidden.length > 0;
    const prevStart = computeSteppedStart(total, indices, firstIdx, lastIdx, canPrev, canNext, -1);
    const nextStart = computeSteppedStart(total, indices, firstIdx, lastIdx, canPrev, canNext, 1);
    const revealFrom = (start, preferRight) => {
      if (start < 0 || start + 1 >= total) return null;
      const pair = [list[start], list[start + 1]];
      const fresh = pair.filter((x) => x && !chosenIds.has(x.member.id));
      if (!fresh.length) return preferRight ? pair[1] : pair[0];
      return preferRight ? fresh[fresh.length - 1] : fresh[0];
    };
    return {
      indices,
      total,
      firstIdx,
      lastIdx,
      indexText,
      leftHidden,
      rightHidden,
      canPrev,
      canNext,
      prevStart,
      nextStart,
      prevTarget: revealFrom(prevStart, false) || (leftHidden.length ? leftHidden[leftHidden.length - 1] : null),
      nextTarget: revealFrom(nextStart, true) || (rightHidden.length ? rightHidden[0] : null),
      leftHasWait: leftHidden.some((x) => x.state === 'wait'),
      leftHasWork: leftHidden.some((x) => x.state === 'work'),
      rightHasWait: rightHidden.some((x) => x.state === 'wait'),
      rightHasWork: rightHidden.some((x) => x.state === 'work')
    };
  }
  function stepLanePairInUi(infos, ui, dir) {
    if (!Array.isArray(infos) || infos.length < 3 || !ui) return false;
    const chosen = resolveLanePair(infos, ui);
    const nav = lanePairNavState(infos, chosen);
    const nextStart = dir > 0 ? nav.nextStart : dir < 0 ? nav.prevStart : -1;
    if (nextStart < 0 || nextStart + 1 >= infos.length) return false;
    ui.lanePair = [infos[nextStart].member.id, infos[nextStart + 1].member.id];
    ui.laneSingleIntent = false;
    return true;
  }
  function toggleLaneMemberInUi(infos, ui, memberId) {
    if (!Array.isArray(infos) || infos.length < 3 || !ui || !memberId) return false;
    const id = String(memberId);
    if (!infos.some((x) => x.member.id === id)) return false;
    resolveLanePair(infos, ui);
    const recency = Array.isArray(ui.lanePair) ? ui.lanePair.slice() : [];
    const pos = recency.indexOf(id);
    if (pos >= 0) {
      if (recency.length <= 1) return false;
      recency.splice(pos, 1);
      ui.lanePair = recency;
      ui.laneSingleIntent = true;
      return true;
    }
    ui.laneSingleIntent = false;
    if (recency.length < LANES_MAX_VISIBLE) {
      ui.lanePair = recency.concat(id);
    } else {
      ui.lanePair = [recency[recency.length - 1], id];
    }
    return true;
  }
  function laneMembersOf(infos, ui) {
    return resolveLanePair(infos, ui || (ctx ? ctx.ui : null));
  }
  MH.teamMemberLiveInfo = (s, member) => teamMemberLiveInfo(s, member);

  function blocks(s, ui, allMessages = threadMessages(s), activeDock = ctx?.dock ? activeDockedQuestion(s, allMessages) : null, memberFilter = null) {
    const out = memberFilter ? [] : nativeReferenceBlocks(s);
    const window = historyWindow(allMessages, memberFilter ? 0 : (ctx ? ctx.historyStart : 0));
    const projected = projectSteers(s, allMessages, window.messages);
    const sp = memberFilter ? teamSpaceOf(s) : null;
    const msgs = memberFilter ? filterMessagesForMember(s, sp, projected.messages, memberFilter) : projected.messages;
    const matches = projected.matches, split = projected.split;
    if (!memberFilter && s && s._tailWindow === true && s.historyWindow && s.historyWindow.hasMore && s.historyWindow.start > 0) {
      const load = typeof M.sessionLoadState === 'function' ? M.sessionLoadState(s.id) : {};
      const backfilling = Boolean(load.loading && !load.error);
      const hiddenCount = Number(s.historyWindow.start) || 0;
      out.push({
        key: 'history:tail-backfill',
        sig: hiddenCount + ':' + (backfilling ? '1' : '0') + ':' + (load.error ? 'e' : ''),
        html: () => backfilling
          ? '<div class="th-history th-tail-backfill is-loading" role="status"><span class="spinner spinner-xs" aria-hidden="true"></span><span>正在后台补齐更早的 ' + hiddenCount + ' 条历史记录…</span></div>'
          : '<div class="th-history th-tail-backfill"><button class="btn btn-ghost btn-sm" type="button" data-action="th-tail-load-full">加载更早的 ' + hiddenCount + ' 条历史</button></div>'
      });
    }
    if (!memberFilter && window.hidden) out.push({ key: 'history:earlier', sig: String(window.hidden), html: () => '<div class="th-history"><button class="btn btn-ghost btn-sm" type="button" data-action="th-load-earlier">显示更早的消息（还有 ' + window.hidden + ' 条）</button></div>' });
    const goals = new Set();
    let prevEngine = null;
    // 团队步骤的指令消息不单独成块：收进这一步回复的头部（「查看指令」），一步只有一层标题
    let stepUser = null;
    // 打开任务时第一次绘制：已有的状态徽标不弹入
    const quiet = () => !(ctx && ctx.painted);
    const day = MH.msg.dayLabel;
    let invocationsByTurn;
    const folded = new Set();
    const waitingUsers = new Set();
    const queuedHandoffs = new Set();
    const qState = typeof M.composerQueueState === 'function' ? M.composerQueueState(s) : null;
    const allQueuedTaskIds = qState && qState.queuedTaskIds ? qState.queuedTaskIds : null;
    // Keep each follow-up in chronological order, even before its member starts replying.
    if (s && s.groupLanes && Object.keys(s.groupLanes).length) {
      const queuedIds = qState && qState.showTray ? qState.queuedTaskIds : null;
      if (qState && !qState.showTray && qState.queuedTaskIds?.size) {
        for (const m of msgs) {
          if (m.role === 'agent' && m.groupTurn?.kind !== 'handoff' && qState.queuedTaskIds.has(m.taskId) && m.groupTurn?.triggerUserMessageId) {
            waitingUsers.add(m.groupTurn.triggerUserMessageId);
          }
        }
      }
      if (qState?.pendingPreview?.acceptedUserId) {
        waitingUsers.add(qState.pendingPreview.acceptedUserId);
        for (const id of qState.pendingPreview.mirrorIds) folded.add(id);
      }
      const hiddenAgents = new Set();
      for (const m of msgs) {
        if (!m || m.role !== 'agent' || m.laneMessageId || !m.taskId) continue;
        const isHandoffPlaceholder = Boolean(m.groupTurn && m.groupTurn.kind === 'handoff');
        if (!m.laneSessionId && !isHandoffPlaceholder) continue;
        const tk = typeof M.task === 'function' ? M.task(m.taskId) : null;
        const inQueueTray = Boolean(queuedIds && queuedIds.has(m.taskId));
        const unstartedQueuedHandoff = Boolean(
          isHandoffPlaceholder
          && !m.text && !(m.execution && m.execution.items && m.execution.items.length) && !m.startedAt
          && ((tk && tk.status === 'queued') || (allQueuedTaskIds && allQueuedTaskIds.has(m.taskId)))
        );
        const unstartedGhost = Boolean(
          !m.text && !(m.execution && m.execution.items && m.execution.items.length) && !m.startedAt
          && (m.deliveryState === 'not-sent'
            || (tk && tk.status === 'cancelled' && !tk.startedAt)
            || (tk && tk.steerDelivery && tk.steerDelivery.state === 'accepted'))
        );
        if (inQueueTray || unstartedQueuedHandoff || unstartedGhost) {
          hiddenAgents.add(m.id);
          folded.add(m.id);
        }
      }
      if (hiddenAgents.size) {
        const byRound = new Map(), byTrigger = new Map(), byTask = new Map();
        const addBucket = (map, k, v) => { let b = map.get(k); if (!b) { b = []; map.set(k, b); } b.push(v); };
        for (let i = 0; i < msgs.length; i++) {
          const a = msgs[i];
          if (!a || a.role !== 'agent') continue;
          if (a.groupTurn?.kind !== 'handoff') {
            if (a.groupTurn && a.groupTurn.roundId) addBucket(byRound, a.groupTurn.roundId, a);
            if (a.groupTurn && a.groupTurn.triggerUserMessageId) addBucket(byTrigger, a.groupTurn.triggerUserMessageId, a);
          }
          if (a.taskId) addBucket(byTask, a.taskId, a);
        }
        for (let i = 0; i < msgs.length; i++) {
          const u = msgs[i];
          if (!u || u.role !== 'user' || u.steer || (!u.groupRoundId && !u.taskId)) continue;
          let matched = false, allHidden = true, anyQueued = false;
          const check = (bucket) => {
            if (!bucket) return;
            for (let j = 0; j < bucket.length; j++) {
              if (u.kind !== 'group_turn' && bucket[j].groupTurn?.kind === 'handoff') continue;
              matched = true;
              const btid = bucket[j].taskId;
              const btk = btid && typeof M.task === 'function' ? M.task(btid) : null;
              if (queuedIds?.has(btid) || allQueuedTaskIds?.has(btid) || (btk && btk.status === 'queued')) anyQueued = true;
              if (!hiddenAgents.has(bucket[j].id)) { allHidden = false; return; }
            }
          };
          if (u.groupRoundId) check(byRound.get(u.groupRoundId));
          if (allHidden) check(byTrigger.get(u.id));
          if (allHidden && u.taskId) check(byTask.get(u.taskId));
          if (matched && allHidden) {
            if (u.kind === 'group_turn') {
              if (anyQueued) queuedHandoffs.add(u.id);
              else folded.add(u.id);
            } else if (anyQueued || waitingUsers.has(u.id)) {
              waitingUsers.add(u.id);
            } else {
              folded.add(u.id);
            }
          }
        }
      }
    }
    // Fold cancelled/unstarted ghost handoff receipts and mark queued handoffs with no visible reply
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || folded.has(m.id) || m.role !== 'user' || m.kind !== 'group_turn') continue;
      if (!m.groupTurn || m.groupTurn.kind !== 'handoff') continue;
      const next = msgs[i + 1];
      const hasVisibleReply = Boolean(
        next && next.role === 'agent' && !folded.has(next.id)
        && (!m.taskId || !next.taskId || next.taskId === m.taskId)
        && (!m.groupTurn.targetMemberId || (next.memberSnapshot?.memberId || next.memberId) === m.groupTurn.targetMemberId)
      );
      if (hasVisibleReply) continue;
      const tk = m.taskId && typeof M.task === 'function' ? M.task(m.taskId) : null;
      const isDead = Boolean(
        m.deliveryState === 'not-sent'
        || (tk && tk.status === 'cancelled' && !tk.startedAt)
        || (tk && tk.steerDelivery && tk.steerDelivery.state === 'accepted')
      );
      if (isDead) {
        folded.add(m.id);
        continue;
      }
      if ((tk && tk.status === 'queued') || (allQueuedTaskIds && m.taskId && allQueuedTaskIds.has(m.taskId))) {
        queuedHandoffs.add(m.id);
      }
    }
    // 跨天的会话：在日期变化处加一条很淡的日期分隔（第一天也标出来，往回翻时知道是哪天）
    const dayKey = (m) => MH.msg.dayKey(m.createdAt || m.startedAt);
    let firstDay = '', multiDay = false;
    for (let i = 0; i < msgs.length; i++) {
      const dk = dayKey(msgs[i]);
      if (!dk) continue;
      if (!firstDay) firstDay = dk;
      else if (dk !== firstDay) { multiDay = true; break; }
    }
    const reducedMotion = !!((MH.motion && MH.motion.reduced && MH.motion.reduced())
      || (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches));
    let lastDay = '';
    let prevWasAgent = false;
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (folded.has(m.id)) continue;
      if (multiDay) {
        const dk = dayKey(m);
        if (dk && dk !== lastDay) {
          const at = m.createdAt || m.startedAt;
          out.push({ key: 'day:' + dk, sig: 'd' + day(at, true), html: () => MH.msg.dayHtml(at) });
          lastDay = dk;
          prevWasAgent = false;
        }
      }
      if (m.role === 'user') {
        stepUser = null;
        const next = msgs[i + 1];
        const agent = next && next.role === 'agent' && !folded.has(next.id) ? next : null;
        if (m.kind === 'group_turn') {
          if (m.groupTurn && m.groupTurn.kind === 'handoff' && MH.msg.groupHandoffHtml) {
            const gt = m.groupTurn;
            const matchedAgent = agent
              && (!m.taskId || agent.taskId === m.taskId)
              && (!gt.targetMemberId || (agent.memberSnapshot?.memberId || agent.memberId) === gt.targetMemberId)
              ? agent : null;
            const queued = !matchedAgent && queuedHandoffs.has(m.id);
            const fromKey = gt.fromMemberId || gt.fromMemberName || '';
            const toKey = gt.targetMemberId || (matchedAgent ? (matchedAgent.memberId || matchedAgent.engine || '') : '');
            const prevBlock = out.length ? out[out.length - 1] : null;
            if (prevBlock && prevBlock._ghMeta
                && prevBlock._ghMeta.fromKey === fromKey
                && prevBlock._ghMeta.toKey === toKey
                && prevBlock._ghMeta.queued === queued) {
              if (queued) {
                prevBlock._ghMeta.queuedCount += 1;
                const meta = prevBlock._ghMeta;
                prevBlock.sig = 'gh|' + meta.fromKey + '|' + meta.fromName + '|' + meta.toKey + '|q:' + meta.queuedCount;
                prevBlock.html = () => MH.msg.groupHandoffHtml(meta.m, meta.agent, s, { queued: true, queuedCount: meta.queuedCount });
              }
              prevWasAgent = false;
              continue;
            }
            const meta = {
              m, agent: matchedAgent,
              fromKey, fromName: gt.fromMemberName || '', toKey,
              queued, queuedCount: queued ? 1 : 0
            };
            const sig = 'gh|' + fromKey + '|' + meta.fromName + '|' + toKey + (queued ? '|q:1' : '');
            out.push({
              key: 'gh:' + m.id,
              sig,
              _ghMeta: meta,
              html: () => queued
                ? MH.msg.groupHandoffHtml(m, matchedAgent, s, { queued: true, queuedCount: meta.queuedCount })
                : MH.msg.groupHandoffHtml(m, matchedAgent, s)
            });
            prevWasAgent = false;
          }
          continue;
        }
        const task = agent && agent.taskId ? M.task(agent.taskId) : null;
        const wf = task && task.workflowId ? M.workflow(task.workflowId) : null;
        if (!m.steer && wf && task.stepIndex != null) {
          if (!goals.has(wf.id)) {
            goals.add(wf.id);
            const team = wf.teamId ? M.teams().find((t) => t.id === wf.teamId) : null;
            // 并行小组成员自己的页面（子会话）：第二行写「和谁同时进行」
            const child = s.parentSessionId && s.stepIndex != null ? { stepIndex: s.stepIndex } : null;
            const rail = !child && MH.teamRun && MH.teamRun.railHtml;
            out.push({
              key: 'goal:' + wf.id, sig: [wf.status, (wf.goal || '').length, wf.name, team ? team.name : '', child ? 'c' + child.stepIndex : '', rail ? 'rail' : '', wf.steps.map((x) => x.engine + '/' + (x.role || x.title || '') + '/' + (x.group || '')).join(',')].join('|'),
              html: () => rail ? goalBubbleHtml(wf) : MH.msg.goalHtml(wf, child)
            });
            // 团队接力轨道卡：紧跟在目标后面，实时反映每一步（团队结束后收成一行，可展开）
            if (rail) {
              const railKey = 'rail:' + wf.id;
              out.push({ key: railKey, sig: 'tr|' + MH.teamRun.railSig(wf) + '|' + (ui[railKey] == null ? '' : ui[railKey] ? 1 : 0),
                html: () => MH.teamRun.railHtml(wf, { key: railKey, open: ui[railKey] }) });
            }
            prevWasAgent = false;
          }
          stepUser = m;
          continue;
        }
        if (!m.steer && agent && prevEngine && agent.engine && agent.engine !== prevEngine && !agent.groupTurn) {
          const ct = agent.contextTransfer;
          const fromEngine = prevEngine;
          out.push({ key: 'relay:' + m.id, sig: 'r|' + fromEngine + '|' + agent.engine + '|' + (ct ? ct.messageCount + '/' + !!ct.truncated : ''), html: () => MH.msg.relayHtml(fromEngine, agent.engine, ct) });
        }
        const reply = matches.get(m);
        let offerRestore = false;
        let queuedAction = null;
        let isWaitingBubble = !m.submissionError && !m.submissionPending && (m.waitingForTurn || waitingUsers.has(m.id));
        if (isWaitingBubble && memberFilter) {
          const ownQueued = waitingTaskOf(m, s, memberFilter);
          const anyQueued = ownQueued || waitingTaskOf(m, s, null);
          if (!ownQueued && (anyQueued || (m.memberId && m.memberId !== memberFilter))) isWaitingBubble = false;
        }
        let note = m.submissionError || (m.submissionPending ? '发送中…' : isWaitingBubble ? waitingDeliveryNote(m, s, memberFilter) : '');
        if (isWaitingBubble) queuedAction = waitingQueuedAction(m, s, memberFilter);
        if (!note && m.steer && m.steerRequestId && (!split.has(m) ||
          (reply && !['streaming', 'stopping'].includes(reply.status) && !reply.finalText && (reply.text || '').length === m.steerReplyChars))) {
          const who = m.memberSnapshot?.name || reply?.memberSnapshot?.name || '引擎';
          note = who + ' 已受理';
          if (reply) {
            if (['streaming', 'stopping'].includes(reply.status)) note += ' · 已追加到本轮';
            else if (!reply.finalText && (!reply.text || reply.text.length === m.steerReplyChars)) {
              note += ' · 本轮已结束，未见后续回复';
              offerRestore = true;
            }
            else if (Number.isSafeInteger(m.steerReplyChars) && reply.text) note += ' · 本轮回复已更新';
            else note += ' · 本轮已结束';
          }
        }
        const qaSig = queuedAction ? queuedAction.taskId + ':' + (queuedAction.guideMode || '') + ':' + (queuedAction.expectedTurnId || '') + ':' + (queuedAction.busy || '') : '';
        out.push({ key: m.id, sig: 'u' + (m.text || '').length + '|' + (MH.msg.attachmentSignature ? MH.msg.attachmentSignature(m.attachments) : (m.attachments || []).length) + '|' + day(m.createdAt) + '|' + note + '|' + (reply?.id || '') + '|' + (ui[m.id + ':user-full'] ? 1 : 0) + '|' + qaSig,
          html: () => MH.msg.userHtml(m, s, note, split.has(m) ? null : reply?.id, offerRestore, ui, queuedAction) });
        prevWasAgent = false;
      } else if (m.role === 'handoff' || m.kind === 'handoff') {
        stepUser = null;
        out.push({ key: m.id, sig: 'h' + (ui[m.id + ':handoff'] ? 1 : 0) + '|' + m.fromEngine + '|' + m.toEngine + '|' + (m.text || '').length + '|' + day(m.createdAt), html: () => MH.msg.handoffHtml(m, ui) });
        prevEngine = m.toEngine || prevEngine;
        prevWasAgent = false;
      } else if (m.role === 'fanout') {
        // 并行小组：签名里带上每位成员的状态和最新一句话，成员有进展就重绘这一张卡片
        stepUser = null;
        out.push({ key: m.id, sig: 'fo|' + MH.msg.fanoutSig(m), html: () => MH.msg.fanoutHtml(m, s) });
        prevEngine = null;
        prevWasAgent = false;
      } else if (m.role === 'system' && m.kind === 'revert') {
        const rt = m.taskId ? M.task(m.taskId) : null;
        out.push({ key: m.id, sig: 'rv|' + (m.files || []).length + '|' + (rt ? rt.stepIndex : '') + '|' + day(m.createdAt), html: () => MH.msg.revertHtml(m, s) });
        prevWasAgent = false;
      } else if (m.role === 'system' && m.kind === 'group_notice') {
        out.push({ key: m.id, sig: 'gn|' + (m.text || '').length + '|' + day(m.createdAt), html: () => MH.msg.groupNoticeHtml ? MH.msg.groupNoticeHtml(m) : '' });
        prevWasAgent = false;
      } else if (m.role === 'agent') {
        const task = m.taskId ? M.task(m.taskId) : null;
        const previous = ctx && ctx.cache && ctx.cache.get(m.id);
        // Only a running reply can append animated text. Building a frame for
        // a finished reply re-sorts its entire activity timeline on each update.
        const stream = m.status === 'streaming' && MH.msg.streamFrame ? MH.msg.streamFrame(previous && previous.stream, m, {
          painted: !!(ctx && ctx.painted), task,
          reduced: reducedMotion
        }) : null;
        const wf = task && task.workflowId ? M.workflow(task.workflowId) : null;
        const user = stepUser;
        stepUser = null;
        const step = wf && task.stepIndex != null ? { workflow: wf, index: task.stepIndex, step: wf.steps[task.stepIndex], user } : null;
        const rowStatus = MH.msg.replyStatus ? MH.msg.replyStatus(m, s, task) : m.status;
        const isLiveRow = rowStatus === 'streaming' || rowStatus === 'stopping';
        // 快照读到后底部的改动统计会变：把它放进签名，读完就重绘这一条（流式进行中不展示底部改动卡，跳过昂贵快照聚合）
        const ts0 = !isLiveRow && MH.panel && MH.panel.turnStat ? MH.panel.turnStat(s.id, m.id) : null;
        const tsSig = (ts0
          ? ts0.files + (MH.panel.canRevert && MH.panel.canRevert(s.id, m.id) ? 'r' : '') + (ui[m.id + ':files'] ? 'a' : '') + '/' + ts0.adds + '/' + ts0.dels
          : (ui[m.id + ':files'] ? 'a/0/0' : '')) + (ui[m.id + ':attempts'] ? '|att' : '');
        // 团队步骤的头部还取决于步骤状态、角色、总步数和「查看指令」是否展开
        const ws = step ? step.step || {} : null;
        const stepSig = step ? '|st' + step.index + '/' + wf.steps.length + '|' + wf.status + '@' + wf.currentStep + '|' + (ws.status || '') + '|' + (ws.taskId || '') + '|' + (ws.role || ws.title || '') +
          '|' + (user ? user.id + ':' + (ui[user.id + ':step'] ? 1 : 0) + ':' + (user.text || '').length : '') : '';
        if (!invocationsByTurn && s.managedInvocations && m.turnId) {
          invocationsByTurn = new Map();
          for (const rec of Object.values(s.managedInvocations)) {
            if (!rec || !rec.parentTurnId) continue;
            if (!invocationsByTurn.has(rec.parentTurnId)) invocationsByTurn.set(rec.parentTurnId, []);
            invocationsByTurn.get(rec.parentTurnId).push(rec);
          }
        }
        const invList = invocationsByTurn && invocationsByTurn.get(m.turnId);
        const subagentSig = invList ? '|sa' + invList.map(rec => rec.id + ':' + rec.state + ':' + (rec.children || []).map(ref => {
          const cs = ref.sessionId && M.session(ref.sessionId);
          const ct = ref.taskId && M.task(ref.taskId);
          const cl = cs && M.lastAgent ? M.lastAgent(cs) : null;
          return [ref.sessionId || '', ref.taskId || '', ct && ct.status || '', ct && ct.queueReason && ct.queueReason.code || '',
            cs && cs.stopState || '', cl && cl.status || '', cl && (cl.text || '').length || 0, cl && (cl.confirmedModel || cl.model) || ''].join(':');
        }).join(',')).join(';') : '';
        const dockedUserInputId = activeDock && activeDock.request && activeDock.request.mode !== 'reply' && activeDock.request.mode !== 'interaction' && activeDock.message && activeDock.message.id === m.id ? activeDock.request.id : '';
        const dockedInteractionId = activeDock && activeDock.request && activeDock.request.mode === 'interaction' && activeDock.message && activeDock.message.id === m.id ? activeDock.request.id : '';
        const swarmSig = messageHasSwarmSignalCached(m) ? '|sw:' + MH.swarm.sig(s.id) : '';
        // s.stopState === 'stopping' 只影响活跃中的回复；历史已完成消息不随停止切换整页重建 DOM（消除点击暂停卡顿）
        const stopMeta = s.stopState === 'unconfirmed' ? 'unconfirmed' : (isLiveRow ? (s.stopState || '') : '');
        const isConsecutive = prevWasAgent;
        prevWasAgent = true;
        const blockMeta = rowStatus + '|' + taskBlockSig(task) + '|' + stopMeta + '|' + (s.project || '') + '|' + tsSig + stepSig + subagentSig + swarmSig +
          '|' + dockedUserInputId + '|' + dockedInteractionId + '|' + day(m.finishedAt || m.startedAt || m.createdAt) + (isConsecutive ? '|ca' : '');
        const liveParts = rowStatus === 'streaming' && MH.msg.sigParts ? MH.msg.sigParts(m) : null;
        const msgStruct = liveParts ? liveParts.structSig : '';
        // Completed tool histories can be expensive to sign. During cold opening
        // wait until this row's frame, then keep that exact signature.
        let msgFull = liveParts ? liveParts.fullSig : ctx?.coldDefer && !ctx.painted ? null : MH.msg.sig(m);
        out.push({
          key: m.id, historical: !!m.steerFragment,
          get sig() { return (msgFull ??= MH.msg.sig(m)) + '|' + blockMeta; },
          structSig: msgStruct ? msgStruct + '|' + blockMeta : '',
          stream,
          hasReplyText: !!m.text,
          hasInlineQuestion: isLiveRow && m.userInputs?.some(q => q.status === 'pending' && q.id !== dockedUserInputId),
          fastPatch: msgStruct && MH.msg.patchStreamText
            ? (el) => MH.msg.patchStreamText(el, m, { session: s, streamActive: !!(stream && stream.active), streamAppend: !!(stream && stream.append) })
            : null,
          html: () => MH.msg.agentHtml(m, { session: s, ui, step, quiet: quiet(), streamActive: !!(stream && stream.active), dockedUserInputId, dockedInteractionId, prevWasAgent: isConsecutive })
        });
        prevEngine = m.engine || prevEngine;
      }
    }
    // 工作流里还没开始的步骤：状态条正在显示这个团队的步骤链（运行中、暂停）时，步骤链已经列出接下来的步骤，
    // 对话里不再重复；团队还没启动时状态条没有步骤链，才在对话末尾预告接下来由谁接手
    const prog = M.workflowProgress(s);
    const wf = M.sessionWorkflows(s.id).filter((w) => w.status === 'running' || w.status === 'paused' || w.status === 'idle').slice(-1)[0];
    if (wf && !(prog && prog.workflow.id === wf.id)) {
      const pending = wf.steps.map((x, i) => ({ x, i })).filter(({ x }) => x.status === 'pending' || x.status === 'queued');
      // 团队建好了还没开始：给一张「就绪卡」，写清每位成员、执行方式，以及唯一的主操作「开始」
      if (wf.status === 'idle' && pending.length === wf.steps.length) {
        out.push({
          key: 'ready:' + wf.id, sig: 'rd|' + (M.noModelCalls ? 1 : 0) + '|' + wf.steps.map((x) => x.engine + (x.role || x.title || '') + (x.executionMode || '') + JSON.stringify(x.memberSnapshot) + (M.agentUsable(x.engine) ? 1 : 0)).join(','),
          html: () => readyHtml(wf)
        });
      } else if (pending.length) {
        out.push({
          key: 'next:' + wf.id, sig: pending.map(({ x, i }) => i + x.status + x.engine + (x.role || x.title || '')).join(','),
          html: () => MH.msg.nextHtml(wf, pending)
        });
      }
    }
    if (s.groupChat && s.groupChat.status === 'active' && Array.isArray(s.groupChat.pending) && s.groupChat.pending.length && MH.msg.groupNextHtml) {
      out.push({
        key: 'gnext:' + (s.groupChat.roundId || s.id),
        sig: 'gnx|' + s.groupChat.pending.map((p) => (p.memberId || '') + ':' + (p.kind || '') + ':' + (p.fromMemberName || '')).join(','),
        html: () => MH.msg.groupNextHtml(s.groupChat, s)
      });
    }
    return out;
  }

  /** 团队开始（有接力轨道卡时）：只放用户的目标气泡，团队和成员由下面的轨道卡表达 */
  function goalBubbleHtml(wf) {
    return wf.goal ? '<div class="team-start"><div class="um"><div class="um-bubble">' + esc(wf.goal) + '</div></div></div>' : '<div class="team-start" hidden></div>';
  }
  /** 当前会话里最近或进行中的团队工作流 */
  function threadWorkflow(s) {
    if (!s || s.parentSessionId || typeof M.sessionWorkflows !== 'function') return null;
    const prog = M.workflowProgress(s);
    return prog ? prog.workflow : M.sessionWorkflows(s.id).slice(-1)[0] || null;
  }

  /** 团队就绪卡：成员行（图块 + 角色 + 智能体 · 执行方式）+ 开始；仅界面模式下开始不可用并说明原因 */
  function readyHtml(wf) {
    const team = wf.teamId ? M.teams().find((x) => x.id === wf.teamId) : null;
    const name = wf.name || (team && team.name) || '协作团队';
    const blocked = wf.steps.filter((x) => !M.agentUsable(x.engine)).map((x) => MH.engineName(x.engine));
    const noModel = !!M.noModelCalls;
    const rows = wf.steps.map((x, i) => {
      const ok = M.agentUsable(x.engine);
      return '<li class="wr-row">' + (ok ? MH.tile(x.engine, 28) : MH.badgedTile(x.engine, 28, 'err', '不可用')) +
        '<span class="wr-main"><span class="wr-role">' + esc(x.memberSnapshot && x.memberSnapshot.name || x.role || x.title || ('第 ' + (i + 1) + ' 步')) + '</span>' +
        '<span class="wr-sub">' + esc(MH.engineName(x.engine)) + ' · ' + esc(MH.modeLabel(x.executionMode)) + (x.model ? ' · ' + esc(x.model) : '') + '</span></span>' +
        '<span class="wr-idx mono">' + (i + 1) + '/' + wf.steps.length + '</span></li>';
    }).join('');
    const why = noModel ? '服务以仅界面模式运行（--no-model-calls），开始会被后端拒绝。'
      : blocked.length ? blocked.join('、') + ' 还不能用，运行到那一步会失败。' : '';
    return '<section class="wr-card" aria-label="' + esc('协作团队「' + name + '」已就绪') + '">' +
      '<header class="wr-head">' + MH.tile('team', 32) + '<span class="wr-title"><b>' + esc(name) + '</b><span>' + wf.steps.length + ' 位成员依次接力，失败会自动暂停</span></span></header>' +
      (wf.goal ? '<p class="wr-goal"><span class="t-3">任务</span>' + esc(wf.goal) + '</p>' : '') +
      '<ol class="wr-list">' + rows + '</ol>' +
      '<footer class="wr-foot">' + (why ? '<span class="wr-why">' + MH.icon('info', 'ic-xs') + esc(why) + '</span>' : '<span class="wr-why">开始后每一步的过程、交接和审批都会出现在这里。</span>') +
      '<span class="wr-actions"><button class="btn btn-ghost btn-sm" type="button" data-action="th-wf" data-op="cancel" data-id="' + esc(wf.id) + '">取消</button>' +
      '<button class="btn btn-primary btn-sm" type="button" data-action="th-wf" data-op="start" data-id="' + esc(wf.id) + '"' + (noModel ? ' disabled aria-disabled="true" data-tip="仅界面模式下不会调用模型"' : '') + '>' + MH.icon('play', 'ic-sm') + '开始</button></span></footer></section>';
  }

  let sharedBlockTpl = null;
  function htmlToEl(html) {
    if (!sharedBlockTpl) sharedBlockTpl = document.createElement('template');
    sharedBlockTpl.innerHTML = html.trim();
    return sharedBlockTpl.content.firstElementChild || document.createElement('div');
  }

  /* ================= 标题栏 ================= */
  function changedFiles(s) {
    if (MH.panel && MH.panel.changeCount) return MH.panel.changeCount(s);
    const set = new Set();
    (s.messages || []).forEach((m) => {
      if (m.role !== 'agent') return;
      ((m.execution && m.execution.items) || []).forEach((it) => MH.msg.filesOf(it).forEach((f) => set.add(f.path)));
    });
    return set.size;
  }
  /** 并行小组成员（子会话）的标题：「审查 · Claude Code」（后端生成的标题是整条团队流程名，太长） */
  function childTitle(s) {
    const wf = s.workflowId ? M.workflow(s.workflowId) : null;
    const step = wf && s.stepIndex != null ? wf.steps[s.stepIndex] : null;
    const role = step ? step.role || step.title : '';
    return (role ? role + ' · ' : '') + MH.engineName(s.engine);
  }
  /** 顶部智能体栏：只显示当前对话（含父/子并行兄弟与工作流）以及所属团队里实际用到的智能体 */
  function topbarEngines(s) {
    const out = [];
    const add = (id) => { if (id && !out.includes(id)) out.push(id); };
    if (s) {
      if (typeof M.sessionEngines === 'function') (M.sessionEngines(s) || []).forEach(add);
      else if (s.engine) add(s.engine);
      const rootId = s.parentSessionId || s.id;
      const root = s.parentSessionId && typeof M.session === 'function' ? M.session(s.parentSessionId) : s;
      if (root && root !== s && typeof M.sessionEngines === 'function') (M.sessionEngines(root) || []).forEach(add);
      if (rootId && typeof M.childrenOf === 'function') {
        (M.childrenOf(rootId) || []).forEach((c) => { if (c && c.engine) add(c.engine); });
      }
      const wf = root ? threadWorkflow(root) : null;
      if (wf && Array.isArray(wf.steps)) {
        wf.steps.forEach((step) => { if (step && step.engine) add(step.engine); });
      }
      const spaceId = (s && s.spaceId) || (root && root.spaceId) || null;
      const sp = spaceId && MH.spaces && typeof MH.spaces.byId === 'function' ? MH.spaces.byId(spaceId) : null;
      if (sp && Array.isArray(sp.members)) {
        sp.members.forEach((m) => { if (m && m.engine) add(m.engine); });
      }
    }
    return out;
  }
  const queuedActionBusy = new Map();
  function queuedTaskMemberId(t, s) {
    if (!t) return null;
    const direct = t.memberId
      || (t.input && (t.input.memberId || (t.input.groupTurn && t.input.groupTurn.targetMemberId)))
      || (t.groupTurn && t.groupTurn.targetMemberId)
      || null;
    if (direct) return direct;
    if (s && s.groupLanes && t.sessionId) {
      const lanes = s.groupLanes;
      for (const k of Object.keys(lanes)) {
        if (lanes[k] === t.sessionId) return k;
      }
    }
    return null;
  }
  function waitingTaskOf(m, s, memberFilter = null) {
    if (!m) return null;
    const matchesMember = (t) => !memberFilter || queuedTaskMemberId(t, s) === memberFilter;
    const isHandoffTask = (t) => Boolean(t && ((t.input && t.input.groupTurn && t.input.groupTurn.kind) || (t.groupTurn && t.groupTurn.kind)) === 'handoff');
    const canMatch = (t) => Boolean(t && t.status === 'queued' && matchesMember(t) && (m.kind === 'group_turn' || !isHandoffTask(t)));
    const direct = m.taskId && typeof M.task === 'function' ? M.task(m.taskId) : null;
    if (canMatch(direct)) return direct;
    if (s && typeof M.queueOf === 'function') {
      const queued = M.queueOf(s.id);
      const hit = queued.find((t) => {
        if (!canMatch(t)) return false;
        const gt = (t.input && t.input.groupTurn) || t.groupTurn || null;
        return t.id === m.taskId
          || ('task-user:' + t.id) === m.id
          || (m.groupRoundId && gt && gt.roundId === m.groupRoundId)
          || (gt && gt.triggerUserMessageId === m.id);
      });
      if (hit) return hit;
    }
    if (s && typeof M.sessionTasks === 'function') {
      const hit = M.sessionTasks(s.id).find((t) => canMatch(t) && (t.id === m.taskId || ('task-user:' + t.id) === m.id));
      if (hit) return hit;
    }
    return null;
  }
  function liveAgentForQueuedTask(s, t) {
    if (!s || !t) return null;
    const targetSid = t.sessionId || s.id;
    const target = targetSid && targetSid !== s.id && typeof M.session === 'function' ? M.session(targetSid) : s;
    const checkList = (list, filterLane) => {
      if (!Array.isArray(list)) return null;
      for (let i = list.length - 1; i >= 0; i--) {
        const a = list[i];
        if (!a || a.role !== 'agent' || a.steerFragment) continue;
        if (filterLane && a.laneSessionId && a.laneSessionId !== targetSid) continue;
        if (t.memberId && a.memberId && a.memberId !== t.memberId) continue;
        if (a.status === 'streaming' && !a.executionEnded) return a;
      }
      return null;
    };
    const direct = target && checkList(target.messages, false);
    if (direct) return direct;
    return checkList(threadMessages(s), targetSid !== s.id);
  }
  function waitingQueuedAction(m, s, memberFilter = null) {
    const t = waitingTaskOf(m, s, memberFilter);
    if (!t || t.status !== 'queued' || t.workflowId) return null;
    if (typeof M.queueSteerBlocked === 'function' && M.queueSteerBlocked(t)) return null;
    const busy = queuedActionBusy.get(t.id) || '';
    const inp = t.input || {};
    const hasBody = Boolean(String(inp.text || m.text || '').trim() || (inp.attachments || []).length || (inp.references || []).length || (m.attachments || []).length);
    const live = liveAgentForQueuedTask(s, t);
    const engine = t.engine || inp.engine || (s && s.engine) || '';
    let guideMode = null;
    let expectedTurnId = '';
    let guideTip = '';
    const isLaneTask = Boolean(t.sessionId && s && t.sessionId !== s.id);
    const targetSession = isLaneTask && typeof M.session === 'function' ? M.session(t.sessionId) : s;
    const targetStopping = Boolean(targetSession && (targetSession.stopState === 'stopping' || targetSession.stopState === 'unconfirmed'));
    const sessionRunning = !targetStopping && (isLaneTask
      ? Boolean(live)
      : Boolean(live && (typeof M.sessionStatus !== 'function' || M.sessionStatus(s).key === 'running')));
    if (sessionRunning && hasBody && !inp.command && live && live.status === 'streaming' && !['native_command', 'native_review'].includes(live.kind)) {
      if (!live.engine || !engine || live.engine === engine) {
        const supportsNative = Boolean(engine && typeof M.canSteer === 'function' && M.canSteer(engine));
        if (supportsNative) {
          if (!((inp.skillNames || []).length || (inp.mcpServerNames || []).length) && live.turnId) {
            guideMode = 'native';
            expectedTurnId = live.turnId;
            guideTip = '不中断当前轮，直接把这条补充发送给引擎';
          }
        } else {
          guideMode = 'checkpoint';
          guideTip = '暂停当前步骤并保留已完成改动，立即带着这条补充继续';
        }
      }
    }
    return {
      taskId: t.id,
      guideMode,
      expectedTurnId,
      guideTip,
      canRecall: true,
      busy
    };
  }
  function waitingDeliveryNote(m, s, memberFilter = null) {
    const task = waitingTaskOf(m, s, memberFilter);
    const phase = m.executionPhase || (task && task.executionPhase) || '';
    if (phase === 'preparing') return '待处理 · 引擎准备中';
    const r = m.queueReason || (task && task.queueReason) || null;
    if (!r || typeof r !== 'object' || !r.code) return '待处理';
    if (r.code === 'session-busy') return '待处理 · 本轮结束后处理';
    if (r.code === 'global-limit') return '待处理 · 并发任务已满';
    if (r.code === 'engine-limit') return '待处理 · ' + (r.engine ? MH.engineName(r.engine) + ' ' : '') + '并发已满';
    if (r.code === 'source-limit') return '待处理 · 模型来源并发已满';
    if (r.code === 'account-limit') return '待处理 · 账号并发已满';
    if (r.code === 'project-write') return '待处理 · 同项目写入中';
    if (r.code === 'unconfirmed-session') return '待处理 · 前次停止待核对';
    return '待处理';
  }
  function headHtml(s, st = M.sessionStatus(s)) {
    const engines = topbarEngines(s);
    const git = M.gitOf(s.project);
    const prog = M.workflowProgress(s) || lastWorkflowProgress(s);
    const n = changedFiles(s);
    let capsule = '';
    if (prog) {
      const wf = prog.workflow;
      const done = wf.steps.filter((x) => x.status === 'completed' || x.status === 'skipped').length;
      const live = wf.status === 'running';
      // 并行小组进行中：写成「第 2–3/4 步 · 并行检查」
      const grp = groupAt(wf, prog.index);
      const label = wf.status === 'completed' ? '团队已完成 ' + wf.steps.length + '/' + wf.steps.length
        : wf.status === 'cancelled' ? '团队已取消 · 完成 ' + done + '/' + wf.steps.length
        : grp ? '第 ' + (grp.idx[0] + 1) + '–' + (grp.idx[grp.idx.length - 1] + 1) + '/' + prog.total + ' 步 · ' + grp.name
        : '第 ' + (prog.index + 1) + '/' + prog.total + ' 步 · ' + (M.stepLabel(prog.step) || '');
      capsule = '<button class="th-capsule' + (live ? ' is-live' : wf.status === 'paused' ? ' is-wait' : wf.status === 'completed' ? ' is-done' : '') + '" type="button" data-action="th-steps" aria-haspopup="menu" data-tip="团队进度：已完成 ' + done + ' 步">' +
        '<span class="th-capsule-dot"></span>' + esc(label) + MH.icon('chevron-down', 'chev') + '</button>';
    }
    // 并行小组成员的页面：标题前是回到主任务的入口
    const parent = s.parentSessionId ? M.session(s.parentSessionId) : null;
    const rawTitle = s.title && s.title !== '新会话' ? s.title : (() => {
      const qt = typeof M.sessionTasks === 'function' ? M.sessionTasks(s.id).find((t) => t && t.status === 'queued' && t.input && t.input.text) : null;
      return qt ? String(qt.input.text).split('\n')[0].slice(0, 40).trim() : '';
    })();
    const title = s.parentSessionId
      ? '<a class="th-back" href="#/task/' + esc(s.parentSessionId) + '" data-tip="回到主任务">' + MH.icon('chevron-left', 'ic-sm') + '<span>' + esc(parent ? parent.title || '主任务' : '主任务') + '</span></a>' +
        '<span class="th-crumb-sep" aria-hidden="true">/</span><span class="th-title is-static">' + esc(childTitle(s)) + '</span>'
      : '<button class="th-title" type="button" data-action="rename-session" data-id="' + esc(s.id) + '" data-tip="重命名">' + esc(rawTitle || s.title || '新任务') + '</button>';
    return '<div class="th-head-main">' + title +
      (st.key === 'queued' ? '' : '<span class="th-pill is-' + esc(st.key || 'idle') + '">' + MH.statusPill(st) + '</span>') + capsule + '</div>' +
      '<div class="th-head-sub">' +
      '<span class="th-meta-item is-proj" title="' + esc(s.project) + '">' + MH.icon('folder', 'ic-xs') + '<span class="th-meta-txt">' + esc(M.projectLabel(s.project)) + '</span></span>' +
      (s.engine === 'pi' && s.sourceConnectionId ? '<span class="th-sep" aria-hidden="true">·</span><span class="th-meta-item is-source" title="' + esc(s.sourceConnectionId) + '">来源：' + esc((M.modelSource(s.sourceConnectionId) || {}).name || s.sourceConnectionId) + '</span>' : '') +
      (git && git.isRepo && git.branch
        ? '<span class="th-sep" aria-hidden="true">·</span><span class="th-meta-item th-git-chip' + (git.dirty ? ' is-dirty' : '') + '" data-tip="' + esc(git.dirty ? 'Git 分支 ' + git.branch + ' · 工作区有未提交的改动' : 'Git 分支 ' + git.branch) + '">' +
          MH.icon('branch', 'ic-xs') + '<span class="th-git-branch mono">' + esc(git.branch) + '</span>' +
          (git.dirty ? '<span class="th-git-dirty" aria-label="有未提交的改动">未提交</span>' : '') + '</span>'
        : '') +
      '</div>' +
      '<div class="th-actions">' +
      peopleHtml(engines) +
      '<div class="th-util-group">' +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="th-more" aria-label="更多操作" aria-haspopup="menu" data-tip="更多操作（置顶、重命名等）">' + MH.icon('more') + '</button>' +
      '<button class="icon-btn icon-btn-sm th-ov-btn' + (MH.overview && MH.overview.isOn() ? ' is-on' : '') + '" type="button" data-action="ov-toggle" aria-haspopup="dialog" aria-expanded="' + !!(MH.overview && MH.overview.isOn()) + '" aria-pressed="' + !!(MH.overview && MH.overview.isOn()) + '" aria-label="任务概览" data-tip="任务概览（变更、任务、子智能体、来源）">' + MH.icon('list') + '</button>' +
      '<span class="th-act-sep" aria-hidden="true"></span>' +
      '<button class="icon-btn icon-btn-sm th-changes-btn th-dock-btn' + (MH.state.panel.open ? ' is-on' : '') + '" type="button" data-action="th-panel" aria-pressed="' + !!MH.state.panel.open + '" aria-label="侧边面板" data-tip="' + esc('侧边面板（预览、文件、变更、浏览器、任务）' + (n ? ' · ' + n + ' 个文件改动' : '')) + '">' + MH.icon('panel-right') + (n ? '<span class="th-dock-dot" aria-hidden="true"></span>' : '') + '</button>' +
      '</div></div>';
  }
  /* ================= 顶部智能体账号凭证与额度浮层 ================= */
  const CRED_QUOTA_ENGINES = new Set(['codex', 'antigravity', 'grok', 'dsh']);
  let credPop = null, credEngine = null, credAnchor = null, credChecking = {}, credRechecking = false, credAuthPromise = null, credOffs = [], credBindTimer = 0;
  function isAuthUnprobed(detail) {
    return /未读取本机登录文件|认证由原生引擎自行处理/.test(String(detail || ''));
  }
  function quotaAccountFor(engine) {
    const qSnap = MH.usagePeek && typeof MH.usagePeek.quota === 'function' ? MH.usagePeek.quota() : null;
    return qSnap && Array.isArray(qSnap.accounts) ? qSnap.accounts.find((x) => x && x.engine === engine) || null : null;
  }
  function ensureLocalAuthLoaded() {
    if (M.harnessesAuthLoaded || typeof M.refreshHarnesses !== 'function') return Promise.resolve();
    if (credAuthPromise) return credAuthPromise;
    credAuthPromise = Promise.resolve(M.refreshHarnesses(false, { auth: true }))
      .catch(() => {})
      .finally(() => {
        credAuthPromise = null;
        paintCredPop();
        if (ctx) { ctx.headCache = ''; patch(); }
      });
    return credAuthPromise;
  }
  function agentRecord(engine) {
    const ag = (typeof M.agents === 'function' ? M.agents() : []).find((x) => x && x.id === engine) || null;
    const h = (M.harnesses || []).find((x) => x && x.id === engine) || null;
    const c = typeof M.connection === 'function' ? M.connection(engine) : null;
    const enabled = ag ? ag.enabled !== false : (c ? c.enabled !== false : true) && (h ? h.enabled !== false : true);
    const found = ag ? ag.state !== 'missing' : !!(h ? h.found : c && c.found);
    const auth = (h && h.auth && h.auth.status && h.auth.status !== 'unknown' ? h.auth : null)
      || (c && c.auth && c.auth.status && c.auth.status !== 'unknown' ? c.auth : null)
      || (ag && ag.auth && ag.auth.status && ag.auth.status !== 'unknown' ? ag.auth : null)
      || (h && h.auth) || (c && c.auth) || (ag && ag.auth) || null;
    const authSt = auth && auth.status ? String(auth.status) : '';
    const state = !found ? 'missing'
      : authSt === 'ok' ? 'ok'
      : /needs_login|logged_out|revoked|unauth/i.test(authSt) ? 'login'
      : authSt === 'error' ? 'error'
      : authSt === 'unknown' ? 'unknown'
      : (ag ? ag.state : 'unknown');
    const vInfo = typeof M.cliVersionOf === 'function' ? M.cliVersionOf(engine, c) : null;
    const verRaw = (vInfo && vInfo.installed) || (ag && ag.version) || (typeof M.cliVersion === 'function' && M.cliVersion(engine)) || (h && (h.versionText || h.version)) || (c && (c.versionText || c.version)) || '';
    const verMatch = String(verRaw || '').match(/\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/);
    return {
      id: engine, name: MH.engineName(engine) || (ag && ag.name) || engine, found, enabled, state, auth,
      version: verMatch ? 'v' + verMatch[0] : '',
      loginCmd: (h && h.loginCmd) || '',
      installCmd: (h && h.installCmd) || '',
      note: (ag && ag.note) || ''
    };
  }
  function agentChipState(engine) {
    if (engine === 'pi') {
      const enabled = (M.modelSources || []).filter((x) => x && x.enabled !== false);
      return enabled.length ? { tone: 'ok', label: enabled.length + ' 个 API 来源' } : { tone: 'wait', label: '未配置来源' };
    }
    const a = agentRecord(engine);
    if (!a.found) return { tone: 'err', label: '未安装' };
    if (!a.enabled) return { tone: 'dim', label: '已停用' };
    const qAcc = quotaAccountFor(engine);
    if (a.state === 'ok' || (qAcc && qAcc.available)) return { tone: 'ok', label: '已登录' };
    if (a.state === 'login') return { tone: 'wait', label: '需要登录' };
    if (a.state === 'error') return { tone: 'err', label: '登录异常' };
    return { tone: 'dim', label: '已安装' };
  }
  function peopleHtml(engines) {
    if (!engines || !engines.length) return '';
    return '<div class="th-people' + (engines.length >= 5 ? ' is-compact' : '') + '" role="group" aria-label="智能体与账号凭证">' +
      engines.slice(0, 6).map((e) => {
        const stInfo = agentChipState(e);
        const name = MH.engineName(e);
        const active = !!(credPop && credEngine === e);
        return '<button class="th-agent-btn' + (active ? ' is-open' : '') + '" type="button" data-action="th-agent-cred" data-engine="' + esc(e) + '"' +
          ' aria-haspopup="dialog" aria-expanded="' + active + '"' +
          ' data-tip="' + esc(name + ' · ' + stInfo.label + '（点击查看账号凭证与额度）') + '">' +
          '<span class="th-agent-ic">' + MH.tile(e, 24) + '<span class="th-agent-dot is-' + stInfo.tone + '" aria-hidden="true"></span></span>' +
          '<span class="th-agent-name">' + esc(name) + '</span></button>';
      }).join('') + '</div>';
  }
  function credAnchorLive() {
    if (credAnchor && credAnchor.isConnected) return credAnchor;
    if (ctx && ctx.head && credEngine) {
      const sel = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(credEngine) : credEngine;
      const found = ctx.head.querySelector('.th-agent-btn[data-engine="' + sel + '"]');
      if (found) { credAnchor = found; return found; }
    }
    return null;
  }
  function credPopHtml(engine) {
    const a = agentRecord(engine);
    const stInfo = agentChipState(engine);
    const qh = MH.usagePeek && MH.usagePeek.quotaHelpers;
    const qAcc = quotaAccountFor(engine);
    const rawAuth = a.auth && a.auth.detail ? String(a.auth.detail).trim() : '';
    const unprobed = isAuthUnprobed(rawAuth);
    const parsed = !unprobed && qh && qh.parseAuthDetail ? qh.parseAuthDetail(rawAuth) : { email: '', source: unprobed ? '' : rawAuth, raw: unprobed ? '' : rawAuth };
    const head = '<div class="th-cp-head">' + MH.tile(engine, 32) +
      '<div class="th-cp-id"><b>' + esc(a.name) + '</b>' + (a.version ? '<span class="th-cp-ver">' + esc(a.version) + '</span>' : '') + '</div>' +
      '<span class="th-cp-pill is-' + stInfo.tone + '">' + esc(stInfo.label) + '</span>' +
      '<button class="icon-btn icon-btn-xs" type="button" data-cp="recheck" data-tip="重新检测登录态与额度" aria-label="重新检测"' + (credRechecking ? ' disabled' : '') + '>' +
      (credRechecking ? '<span class="spinner spinner-sm"></span>' : MH.icon('refresh', 'ic-sm')) + '</button></div>';

    let credSec = '';
    if (engine === 'pi') {
      const sources = (M.modelSources || []).filter((x) => x && x.enabled !== false);
      const list = sources.length
        ? '<div class="th-cp-chips">' + sources.slice(0, 6).map((src) => '<span class="th-cp-chip is-acct">' + MH.icon('key', 'ic-xs') + '<span>' + esc(src.name || src.provider || src.id) + '</span></span>').join('') + '</div>'
        : '<p class="th-cp-note">尚未配置启用的 API 模型来源，可点击下方「完整设置」添加。</p>';
      credSec = '<div class="th-cp-sec"><div class="th-cp-sec-h"><span>API 模型来源与凭证</span><span>' + esc(sources.length + ' 个已启用') + '</span></div>' + list + '</div>';
    } else if (!a.found) {
      credSec = '<div class="th-cp-sec"><div class="th-cp-sec-h"><span>安装状态</span></div><p class="th-cp-note">这台电脑上未检测到 ' + esc(a.name) + ' 命令行工具。</p>' +
        (a.installCmd ? '<div class="th-cp-cmd"><span class="th-cp-cmd-lbl">安装</span><code title="' + esc(a.installCmd) + '">' + esc(a.installCmd) + '</code><button class="btn btn-plain btn-sm" type="button" data-cp="copy" data-cmd="' + esc(a.installCmd) + '">复制</button></div>' : '') + '</div>';
    } else {
      const agySnap = engine === 'antigravity' && MH.agyAccounts ? MH.agyAccounts.snapshot() : null;
      const agyList = agySnap && Array.isArray(agySnap.accounts) ? agySnap.accounts : [];
      const qAccountId = qAcc && qAcc.accountId ? String(qAcc.accountId).trim() : '';
      const explicitEmail = parsed.email || (qAcc && qAcc.email) || (agySnap && agySnap.activeCli && agySnap.activeCli.signedIn && agySnap.activeCli.email) || '';
      const explicitEmailLc = explicitEmail ? String(explicitEmail).trim().toLowerCase() : '';
      let agyMatched = null;
      if (engine === 'antigravity') {
        if (qAccountId) agyMatched = agyList.find((x) => x && x.id === qAccountId) || null;
        if (!agyMatched && explicitEmailLc) agyMatched = agyList.find((x) => x && x.email && String(x.email).trim().toLowerCase() === explicitEmailLc) || null;
      }
      const activeEmail = explicitEmail || (agyMatched && agyMatched.email) || '';
      const tierTarget = engine === 'antigravity'
        ? (agyMatched ? Object.assign({}, qAcc || {}, agyMatched) : (qAcc || null))
        : qAcc;
      const planBadgeHtml = (tierTarget && MH.planBadge && typeof MH.planBadge.render === 'function')
        ? MH.planBadge.render(tierTarget, { compact: true })
        : (qAcc && qAcc.planLabel && engine === 'antigravity' ? '<span class="th-cp-chip"><span>' + esc(qAcc.planLabel) + '</span></span>' : '');
      const liveAuthChip = (!activeEmail && !parsed.source && qAcc && qAcc.available)
        ? '<span class="th-cp-chip is-acct">' + MH.icon('user', 'ic-xs') + '<span>' + esc(qAcc.auth === 'google' ? 'Google 账号已认证' : (qAcc.planLabel ? 'ChatGPT · ' + qAcc.planLabel : '官方账号已认证')) + '</span></span>'
        : '';
      const chips = (activeEmail ? '<span class="th-cp-chip is-acct">' + MH.icon('user', 'ic-xs') + '<span>' + esc(activeEmail) + '</span></span>' : '') +
        planBadgeHtml +
        (parsed.source ? '<span class="th-cp-chip">' + MH.icon('key', 'ic-xs') + '<span>' + esc(parsed.source) + '</span></span>' : '') +
        liveAuthChip;
      const cmdLbl = stInfo.tone === 'ok' ? '切换/重登' : '登录命令';
      const fallbackNote = credAuthPromise
        ? '<span class="spinner spinner-sm"></span> 正在读取本机脱敏登录凭证…'
        : unprobed
          ? '后端尚未开启按需凭证读取，请点击右上角「更新重启」后即可显示本机脱敏凭证。'
          : a.state === 'login' ? '未检测到本机登录凭证，请先在终端登录。' : '由本机命令行管理登录状态。';
      credSec = '<div class="th-cp-sec"><div class="th-cp-sec-h"><span>账号与登录凭证</span><span>本机脱敏信息</span></div>' +
        (chips ? '<div class="th-cp-chips">' + chips + '</div>' : '<p class="th-cp-note">' + fallbackNote + '</p>') +
        (a.loginCmd ? '<div class="th-cp-cmd"><span class="th-cp-cmd-lbl">' + cmdLbl + '</span><code title="' + esc(a.loginCmd) + '">' + esc(a.loginCmd) + '</code><button class="btn btn-plain btn-sm" type="button" data-cp="copy" data-cmd="' + esc(a.loginCmd) + '">复制</button></div>' : '') +
        '</div>';
    }

    let quotaSec = '';
    const qBusy = !!(MH.usagePeek && typeof MH.usagePeek.quotaStatus === 'function' && MH.usagePeek.quotaStatus(engine).loading);
    if (CRED_QUOTA_ENGINES.has(engine) || qAcc) {
      let qBody = '';
      let qSub = '';
      if (qAcc && qAcc.available && Array.isArray(qAcc.windows) && qAcc.windows.length) {
        qSub = qh && qh.sourceTitle ? qh.sourceTitle(qAcc) : (qAcc.planLabel ? '你的 ' + qAcc.planLabel + ' 套餐' : '官方账户');
        const names = new Set(qAcc.windows.map((w) => w.name));
        const rows = qAcc.windows.map((w) => {
          const baseTitle = qh && qh.windowTitle ? qh.windowTitle(w) : (w.windowLabel === '7d' ? '每周限额' : '限额');
          const title = (names.size > 1 && w.name ? w.name + ' · ' : '') + baseTitle;
          const info = qh && qh.remainingInfo ? qh.remainingInfo(w) : { rem: w.remainingPercent, reached: !!w.reached, text: w.remainingPercent != null ? '剩余 ' + w.remainingPercent + '%' : '未知' };
          const reset = qh && qh.resetLabel ? qh.resetLabel(w) : (w.resetsIn || '');
          const low = info.rem != null && info.rem <= 15;
          const pct = info.rem == null ? 0 : Math.max(info.rem > 0 ? 2 : 0, Math.min(100, info.rem));
          return '<div class="th-cp-qrow"><div class="th-cp-qtop"><span>' + esc(title) + '</span><b class="' + (info.reached ? 'is-full' : low ? 'is-low' : '') + '">' + esc(info.text) + '</b></div>' +
            '<div class="th-cp-qsub"><span class="th-cp-qbar' + (info.reached ? ' is-full' : low ? ' is-low' : '') + '"><i style="width:' + pct + '%"></i></span>' +
            (reset ? '<span class="th-cp-qreset">' + esc(reset) + '</span>' : '') + '</div></div>';
        }).join('');
        const credTxt = qh && qh.creditsLabel ? qh.creditsLabel(qAcc) : null;
        const resetHtml = qh && typeof qh.resetCreditsHtml === 'function' ? qh.resetCreditsHtml(qAcc) : '';
        const resetCnt = !resetHtml && qAcc.resetCredits && Number(qAcc.resetCredits.availableCount) > 0 ? Number(qAcc.resetCredits.availableCount) : 0;
        qBody = '<div class="th-cp-qrows">' + rows +
          (credTxt ? '<div class="th-cp-qmeta"><span>额外额度</span><b>' + esc(credTxt) + '</b></div>' : '') +
          (resetCnt ? '<div class="th-cp-qmeta"><span>可用重置</span><b>' + esc(resetCnt + ' 次') + '</b></div>' : '') +
          resetHtml + '</div>';
      } else if (qBusy) {
        qBody = '<p class="th-cp-note"><span class="spinner spinner-sm"></span> 正在读取实时账户额度…</p>';
      } else {
        qBody = '<p class="th-cp-note">' + esc((qAcc && qAcc.error && qAcc.error.message) || '尚未读取到该账户的额度信息，可点击刷新重试。') + '</p>';
      }
      quotaSec = '<div class="th-cp-sec"><div class="th-cp-sec-h"><span>' + esc(qSub ? '额度来源：' + qSub : '账户实时额度') + '</span>' +
        '<button class="icon-btn icon-btn-xs' + (qBusy ? ' is-loading' : '') + '" type="button" data-cp="quota-refresh" data-tip="' + (qBusy ? '正在刷新额度…' : '刷新额度') + '" aria-label="刷新额度"' + (qBusy ? ' disabled' : '') + '>' + (qBusy ? '<span class="spinner spinner-xs" aria-hidden="true"></span>' : MH.icon('refresh', 'ic-sm')) + '</button></div>' + qBody + '</div>';
    }

    const chk = credChecking[engine];
    const checkHtml = chk
      ? '<div class="th-cp-check' + (chk.status === 'ok' ? ' is-ok' : chk.status === 'err' ? ' is-err' : '') + '" role="status">' + esc(chk.text) + '</div>'
      : '';

    const foot = '<div class="th-cp-foot">' +
      (engine !== 'pi' ? '<button class="btn btn-plain btn-sm" type="button" data-cp="check"' + (!a.found || !a.enabled || (chk && chk.status === 'loading') ? ' disabled' : '') + '>' + (chk && chk.status === 'loading' ? '检查中…' : '检查连接') + '</button>' : '') +
      '<button class="btn btn-plain btn-sm" type="button" data-cp="recheck"' + (credRechecking ? ' disabled' : '') + '>' + (credRechecking ? '检测中…' : '重新检测') + '</button>' +
      '<a class="th-cp-more" href="#/settings/agents/' + encodeURIComponent(engine) + '">完整设置 ›</a></div>';

    const agySwitchSec = engine === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.renderPopoverSection === 'function'
      ? MH.agyAccounts.renderPopoverSection()
      : '';

    return head + credSec + agySwitchSec + quotaSec + checkHtml + foot;
  }
  function positionCredPop() {
    if (!credPop) return;
    const anchor = credAnchorLive();
    if (!anchor) return;
    if (MH.placePopover) {
      const side = MH.placePopover(credPop, anchor, { side: 'bottom', align: 'end', gap: 6, maxH: 620 });
      if (!credPop.style.getPropertyValue('--pop-y')) credPop.style.setProperty('--pop-y', side === 'top' ? '10px' : '-10px');
    } else if (typeof anchor.getBoundingClientRect === 'function') {
      const a = anchor.getBoundingClientRect();
      credPop.style.top = Math.round(a.bottom + 6) + 'px';
      credPop.style.left = Math.max(8, Math.round(a.right - credPop.offsetWidth)) + 'px';
      credPop.style.setProperty('--origin', 'top right');
      credPop.style.setProperty('--pop-x', '0px');
      credPop.style.setProperty('--pop-y', '-10px');
      credPop.dataset.side = 'bottom';
    }
  }
  function paintCredPop() {
    if (!credPop || !credEngine) return;
    const prevTop = credPop.scrollTop || 0;
    const prevBottomGap = Math.max(0, credPop.scrollHeight - prevTop - credPop.clientHeight);
    const wasNearBottom = prevTop > 0 && prevBottomGap <= 28;
    const prevInner = credPop.querySelector('.agy-pop-list');
    const prevInnerTop = prevInner ? (prevInner.scrollTop || 0) : 0;
    credPop.innerHTML = credPopHtml(credEngine);
    if (credEngine === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.hydrateAvatars === 'function') {
      MH.agyAccounts.hydrateAvatars(credPop);
    }
    positionCredPop();
    const restoreScroll = () => {
      if (!credPop || !credPop.isConnected) return;
      const maxScroll = Math.max(0, credPop.scrollHeight - credPop.clientHeight);
      if (wasNearBottom) credPop.scrollTop = Math.max(0, Math.min(maxScroll, maxScroll - prevBottomGap));
      else if (prevTop > 0) credPop.scrollTop = Math.min(prevTop, maxScroll);
      if (prevInnerTop > 0) {
        const nextInner = credPop.querySelector('.agy-pop-list');
        if (nextInner) nextInner.scrollTop = Math.min(prevInnerTop, Math.max(0, nextInner.scrollHeight - nextInner.clientHeight));
      }
    };
    restoreScroll();
    const appliedTop = credPop.scrollTop;
    const appliedInner = credPop.querySelector('.agy-pop-list');
    const appliedInnerTop = appliedInner ? appliedInner.scrollTop : 0;
    if (prevTop > 0 || prevInnerTop > 0) {
      requestAnimationFrame(() => {
        if (!credPop || !credPop.isConnected) return;
        if (prevTop > 0 && (credPop.scrollTop === 0 || credPop.scrollTop === appliedTop)) {
          const maxScroll = Math.max(0, credPop.scrollHeight - credPop.clientHeight);
          if (wasNearBottom) credPop.scrollTop = Math.max(0, Math.min(maxScroll, maxScroll - prevBottomGap));
          else credPop.scrollTop = Math.min(prevTop, maxScroll);
        }
        if (prevInnerTop > 0) {
          const nextInner = credPop.querySelector('.agy-pop-list');
          if (nextInner && (nextInner.scrollTop === 0 || nextInner.scrollTop === appliedInnerTop)) {
            nextInner.scrollTop = Math.min(prevInnerTop, Math.max(0, nextInner.scrollHeight - nextInner.clientHeight));
          }
        }
      });
    }
  }
  function closeAgentCredPop() {
    if (credBindTimer) { clearTimeout(credBindTimer); credBindTimer = 0; }
    if (!credPop) return;
    const p = credPop;
    credPop = null; credEngine = null; credAnchor = null;
    credOffs.forEach((f) => f()); credOffs = [];
    document.removeEventListener('pointerdown', credOutside, true);
    document.removeEventListener('keydown', credKey, true);
    const ms = (MH.motion && MH.motion.reduced && MH.motion.reduced()) ? 0 : 180;
    p.setAttribute('aria-hidden', 'true');
    p.inert = true;
    p.style.pointerEvents = 'none';
    if (ms) {
      p.classList.remove('is-in');
      p.classList.add('is-out', 'is-leaving');
      setTimeout(() => { if (p.isConnected) p.remove(); }, ms);
    } else p.remove();
    if (ctx) { ctx.headCache = ''; patch(); }
  }
  function credOutside(e) {
    if (e && e.target && e.target.closest && e.target.closest('.backdrop, .modal-backdrop, .modal')) return;
    const anchor = credAnchorLive();
    if (credPop && !credPop.contains(e.target) && !(anchor && anchor.contains(e.target))) closeAgentCredPop();
  }
  function credKey(e) {
    if (e.key === 'Escape' && credPop) { e.preventDefault(); e.stopPropagation(); const a = credAnchorLive(); closeAgentCredPop(); if (a) a.focus(); }
  }
  function openAgentCredPop(el, engine) {
    if (!engine) return;
    if (credPop && credEngine === engine) { closeAgentCredPop(); return; }
    closeAgentCredPop();
    credEngine = engine;
    credAnchor = el;
    credPop = document.createElement('div');
    credPop.className = 'qpop th-cred-pop';
    credPop.setAttribute('role', 'dialog');
    credPop.setAttribute('aria-label', MH.engineName(engine) + ' 账号凭证与额度');
    if (credPop.dataset) credPop.dataset.engine = engine;
    document.body.appendChild(credPop);
    if (CRED_QUOTA_ENGINES.has(engine) && MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') {
      MH.usagePeek.loadQuota(false, engine).catch(() => {});
    }
    if (engine === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.load === 'function') {
      MH.agyAccounts.load({ detect: true }).catch(() => {});
    }
    const curRec = agentRecord(engine);
    if (!M.harnessesAuthLoaded || isAuthUnprobed(curRec.auth && curRec.auth.detail)) ensureLocalAuthLoaded();
    paintCredPop();
    requestAnimationFrame(() => credPop && credPop.classList.add('is-in'));
    if (ctx) { ctx.headCache = ''; patch(); }
    credPop.addEventListener('keydown', (e) => {
      if (engine === 'antigravity' && MH.agyAccounts && typeof MH.agyAccounts.handleKeydown === 'function') {
        MH.agyAccounts.handleKeydown(e);
      }
    });
    credPop.addEventListener('click', (e) => {
      if (e.target.closest('a')) { closeAgentCredPop(); return; }
      if (engine === 'antigravity' && MH.agyAccounts && MH.agyAccounts.handleClick(e)) return;
      const act = e.target.closest('[data-cp]');
      if (!act) return;
      const k = act.dataset.cp;
      if (k === 'copy') {
        const cmd = act.dataset.cmd || '';
        copyText(cmd).then(() => {
          act.textContent = '已复制';
          MH.toast('已复制命令，在终端运行即可', { icon: 'check-circle' });
          setTimeout(() => { if (act.isConnected) act.textContent = '复制'; }, 1400);
        }, () => MH.toast('复制失败，请手动复制'));
      } else if (k === 'quota-refresh') {
        if (MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') MH.usagePeek.loadQuota(true, engine).catch(() => {});
      } else if (k === 'recheck') {
        if (credRechecking) return;
        credRechecking = true; paintCredPop();
        Promise.all([
          typeof M.refreshConnections === 'function' ? M.refreshConnections(true, { auth: true }).catch(() => {}) : null,
          typeof M.refreshHarnesses === 'function' ? M.refreshHarnesses(true, { auth: true }).catch(() => {}) : null,
          CRED_QUOTA_ENGINES.has(engine) && MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function' ? MH.usagePeek.loadQuota(true, engine).catch(() => {}) : null
        ]).finally(() => { credRechecking = false; paintCredPop(); if (ctx) { ctx.headCache = ''; patch(); } });
      } else if (k === 'check') {
        credChecking[engine] = { status: 'loading', text: '正在检查本机连接…' }; paintCredPop();
        MH.api.post('/api/connections/' + encodeURIComponent(engine) + '/check', {}).then((r) => {
          const ok = r && r.ok !== false;
          const ms = r && Number.isFinite(r.durationMs) ? ' · ' + r.durationMs + 'ms' : '';
          credChecking[engine] = { status: ok ? 'ok' : 'err', text: ok ? '连接正常' + ms : ((r && (r.error || r.message)) || '连接检查未通过') };
        }, (err) => {
          credChecking[engine] = { status: 'err', text: (err && err.message) || '连接检查失败' };
        }).finally(() => paintCredPop());
      }
    });
    ['harnesses', 'connections', 'modelSources', 'quota:loading', 'quota:updated', 'quota:error', 'agy-accounts:updated'].forEach((ev) => credOffs.push(MH.on(ev, paintCredPop)));
    const onResize = () => positionCredPop();
    window.addEventListener('resize', onResize, { passive: true });
    credOffs.push(() => window.removeEventListener('resize', onResize));
    const activePop = credPop;
    credBindTimer = setTimeout(() => {
      credBindTimer = 0;
      if (credPop !== activePop) return;
      document.addEventListener('pointerdown', credOutside, true);
      document.addEventListener('keydown', credKey, true);
    }, 0);
  }
  MH.actions['th-agent-cred'] = (el) => openAgentCredPop(el, el && el.dataset.engine);

  function lastWorkflowProgress(s) {
    const wf = M.sessionWorkflows(s.id).slice(-1)[0];
    if (!wf) return null;
    const index = M.focusStep(wf);
    return { workflow: wf, index, total: wf.steps.length, step: wf.steps[index] };
  }

  /* ================= 状态条 ================= */
  function statusClockHtml(t) {
    const since = t && t.startedAt ? new Date(t.startedAt).getTime() : 0;
    if (!(since > 0)) return '<span class="th-clock mono" data-th-clock></span>';
    const s = Math.max(0, Math.round((Date.now() - since) / 1000));
    const time = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    return '<span class="th-clock mono" data-th-clock data-live-since="' + since + '">' + time + '</span>';
  }
  /** 步骤链：完成的带绿点，当前的带脉动圈（等你处理时是橙圈），还没开始的变淡；
      对话里不再单独列“接下来”，所以第一个没开始的步骤在提示里写明“接下来” */
  function chainHtml(wf, cur, curKind) {
    // 对话里已经有接力轨道卡：状态条只放当前这一步的品牌图块（运行中是旋转光环，等审批、失败挂形状不同的徽标），不再画一串直线链
    if (MH.teamRun && MH.teamRun.railHtml && MH.badgedTile) {
      const x = wf.steps[cur] || {};
      const kid = x.sessionId ? M.session(x.sessionId) : null;
      const kind = kid && M.pendingApprovals(kid).length ? 'wait' : curKind || (x.status === 'failed' ? 'err' : wf.status === 'paused' ? 'pause' : 'run');
      const tip = '第 ' + (cur + 1) + ' 步 · ' + (x.role || x.title ? (x.role || x.title) + ' · ' : '') + MH.engineName(x.engine) + ' · ' + (STEP_STATE[x.status] || x.status || '');
      return '<span class="sb-chain sb-focus" data-tip="' + esc(tip) + '">' + (kind === 'run' ? MH.tile(x.engine, 22, 'is-running') : MH.badgedTile(x.engine, 22, kind, STEP_STATE[x.status] || '')) + '</span>';
    }
    let nextShown = false;
    return '<span class="sb-chain">' + wf.steps.map((x, i) => {
      // 并行小组里同时有几步在跑：每个在跑的成员都是当前；成员在等审批的显示橙圈
      const kid = x.sessionId ? M.session(x.sessionId) : null;
      const waiting = !!(kid && M.pendingApprovals(kid).length);
      const k = x.status === 'skipped' ? 'skip'
        : x.status === 'completed' ? 'done'
        : waiting ? 'wait'
        : i === cur ? (curKind || (wf.status === 'paused' ? 'wait' : 'live'))
        : x.status === 'running' ? 'live'
        : x.status === 'failed' ? 'err' : 'todo';
      const isNext = k === 'todo' && i > cur && !nextShown;
      if (isNext) nextShown = true;
      const tip = (isNext ? '接下来 · ' : '') + '第 ' + (i + 1) + ' 步 · ' + (x.role || x.title ? (x.role || x.title) + ' · ' : '') + MH.engineName(x.engine) + ' · ' + (STEP_STATE[x.status] || x.status);
      return (i ? '<i class="sb-link' + (k === 'done' || i <= cur ? ' is-on' : '') + '"></i>' : '') + '<span class="sb-node is-' + k + '" data-tip="' + esc(tip) + '">' + MH.tile(x.engine, 18) + '</span>';
    }).join('') + '</span>';
  }
  /** 跳过当前步骤之后由谁接手（写在「跳过此步」的提示里） */
  function afterSkipTip(wf, index) {
    const nx = wf.steps.slice(index + 1).find((x) => x.status !== 'completed' && x.status !== 'skipped');
    return nx ? '跳过后交给 ' + MH.engineName(nx.engine) + (nx.role || nx.title ? '（' + (nx.role || nx.title) + '）' : '') : '跳过后团队任务结束';
  }
  /** 当前步骤所在的并行小组：相邻、同名 group 的步骤下标（单独一步时返回 null） */
  function groupAt(wf, index) {
    const g = wf.steps[index] && wf.steps[index].group;
    if (!g) return null;
    let a = index, b = index;
    while (a > 0 && wf.steps[a - 1].group === g) a--;
    while (b < wf.steps.length - 1 && wf.steps[b + 1].group === g) b++;
    if (a === b) return null;
    const idx = [];
    for (let i = a; i <= b; i++) idx.push(i);
    return { name: g, idx };
  }
  /** 等你审批的那一项：先看这个会话自己，再看它的并行小组成员（审批卡在成员自己的页面上） */
  function firstApproval(s) {
    const own = M.pendingApprovals(s)[0];
    if (own || s.parentSessionId) return own || null;
    for (const c of M.childrenOf(s.id)) { const x = M.pendingApprovals(c)[0]; if (x) return x; }
    return null;
  }
  function gotoApprovalBtn(ap) {
    return '<button class="btn btn-primary btn-sm" type="button" data-action="th-goto-approval" data-id="' + esc(ap ? ap.approval.id : '') + '"' +
      (ap && ctx && ap.session.id !== ctx.id ? ' data-sid="' + esc(ap.session.id) + '"' : '') + '>去审批</button>';
  }
  /** 「确认已结束」按钮：list 是停在「结束待核对」的会话（团队暂停时可能是多位并行成员） */
  function confirmEndedBtn(list, cls) {
    return '<button class="btn ' + cls + ' btn-sm" type="button" data-action="th-confirm-ended" data-sids="' + esc(list.map((x) => x.id).join(',')) + '">确认已结束</button>';
  }
  function firstUserInput(s) {
    const own = M.pendingUserInputs ? M.pendingUserInputs(s)[0] : null;
    if (own || s.parentSessionId) return own || null;
    for (const child of M.childrenOf(s.id)) {
      const request = M.pendingUserInputs ? M.pendingUserInputs(child)[0] : null;
      if (request) return request;
    }
    return null;
  }
  function codexReplyOffers(s) {
    // Only native, structured questions can open a card. Another group
    // member's progress must not steal a question or its reply target.
    const seen = new Set();
    const followedUp = new Set(), offers = [];
    const replyKey = (m, reply, item) => JSON.stringify([m.laneSessionId || s.id, reply, item]);
    const msgs = s.messages || [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === 'user') {
        if (m.steer || m.groupSteerDeliveries) {
          for (const input of m.groupSteerDeliveries ? Object.values(m.groupSteerDeliveries) : [m]) {
            if (input?.steerReplyId && input.steerQuestionItemId)
              followedUp.add(replyKey(input, input.steerReplyId, input.steerQuestionItemId));
          }
        } else if (!m.groupRoundId) break;
        continue;
      }
      if (m.role !== 'agent' || queuedMirror(m)) continue;
      const member = m.memberId || m.laneSessionId || '';
      if (seen.has(member)) continue;
      seen.add(member);
      if (m.engine !== 'codex' || !['streaming', 'completed'].includes(m.status)
        || !Array.isArray(m.asyncQuestions) || !m.asyncQuestions.length || m.nativeHistoryId) continue;
      if (m.asyncQuestionItemId && followedUp.has(replyKey(m, m.laneMessageId || m.id, m.asyncQuestionItemId))) continue;
      const id = 'codex-ask:' + m.id + ':' + (m.asyncQuestionItemId || '');
      if (ctx?.ui?.['uqAnswered:' + id]) continue;
      offers.push({ session: s, message: m, request: { id, mode: 'reply', source: 'codex_async',
        replyLabel: '回复给 ' + (m.memberSnapshot?.name || MH.engineName(m.engine)) +
          (m.status === 'streaming' && !m.executionEnded ? ' · 提交后送入当前轮次' : ' · 提交后开启下一轮'),
        status: 'pending', isBlocking: false, questions: m.asyncQuestions } });
    }
    return offers;
  }
  function codexReplyFor(s) {
    const offers = codexReplyOffers(s);
    if (offers.length < 2) return offers[0] || null;
    // A concurrent question must not replace the mounted form mid-answer.
    // After submission or dismissal, prefer another live turn over a follow-up.
    const available = offers.filter(x => !ctx?.ui?.['uqDismiss:' + x.request.id]);
    const docked = ctx?.dockActive;
    return (docked?.session.id === s.id && available.find(x => x.request.id === docked.request.id))
      || available.find(x => x.message.status === 'streaming' && !x.message.executionEnded)
      || available[0] || offers[0];
  }
  function replyQuestionFor(s, projected) {
    if (!s) return null;
    const asyncReply = codexReplyFor(s);
    if (asyncReply) return asyncReply;
    if (!MH.msg || typeof MH.msg.extractAcpAskQuestionRequest !== 'function') return null;
    if (M.sessionTasks && M.sessionTasks(s.id).some((t) => ['running', 'starting', 'stopping', 'queued'].includes(t.status))) return null;
    const msgs = projected || threadMessages(s);
    const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
    if (!lastMsg || lastMsg.role !== 'agent' || lastMsg.status !== 'completed') return null;
    const req = MH.msg.extractAcpAskQuestionRequest(lastMsg);
    if (!req) return null;
    if (ctx && ctx.ui && ctx.ui['uqAnswered:' + req.id]) return null;
    return { session: s, message: lastMsg, request: req };
  }
  function activeDockedQuestion(s, projected) {
    if (!s || firstApproval(s)) return null;
    const own = M.pendingUserInputs ? M.pendingUserInputs(s)[0] : null;
    if (own && own.message && own.message.status !== 'stopping') return own;
    const ownIr = M.pendingInteractions ? M.pendingInteractions(s)[0] : null;
    if (ownIr && ownIr.message && ownIr.message.status !== 'stopping' && MH.msg && typeof MH.msg.questionnaireFromInteraction === 'function') {
      const qReq = MH.msg.questionnaireFromInteraction(ownIr.request);
      if (qReq) return { session: ownIr.session, message: ownIr.message, request: qReq, interaction: ownIr.request };
    }
    const reply = replyQuestionFor(s, projected);
    if (reply && !(ctx && ctx.ui && ctx.ui['uqDismiss:' + reply.request.id])) return reply;
    return null;
  }
  function firstInteraction(s) {
    const own = M.pendingInteractions ? M.pendingInteractions(s)[0] : null;
    if (own || s.parentSessionId) return own || null;
    for (const child of M.childrenOf(s.id)) {
      const request = M.pendingInteractions ? M.pendingInteractions(child)[0] : null;
      if (request) return request;
    }
    return null;
  }
  function statusHtml(s, st = M.sessionStatus(s), projected, activeDock = ctx?.dock ? activeDockedQuestion(s, projected) : null) {
    const prog = M.workflowProgress(s);
    const cancelTeam = prog && ['running', 'paused', 'queued', 'waiting'].includes(prog.workflow.status)
      ? '<button class="btn btn-ghost btn-sm" type="button" data-action="th-wf" data-op="cancel" data-id="' + esc(prog.workflow.id) + '">取消团队任务</button>' : '';
    const last = M.lastAgent(s);
    const tasks = M.sessionTasks(s.id);
    const runningTask = tasks.find((t) => t.status === 'running' || t.status === 'stopping');
    const question = firstUserInput(s);
    const dockedSelf = Boolean(activeDock);
    const dockedInteractionSelf = Boolean(activeDock && activeDock.request && activeDock.request.mode === 'interaction');
    if (question && question.message.status !== 'stopping' && !firstApproval(s) && (!dockedSelf || question.session.id !== s.id)) {
      return '<div class="th-bar is-wait">' + MH.sym('wait', 22, 'message') +
        '<span class="th-bar-text"><b>' + esc(MH.engineName(question.message.engine)) + (question.request.isBlocking === false ? ' 有问题待回答' : ' 在等你回答') + '</b></span>' +
        '<span class="th-bar-actions"><button class="btn btn-primary btn-sm" type="button" data-action="th-goto-user-input" data-request="' + esc(question.request.id) + '" data-sid="' + esc(question.session.id) + '">去回答</button>' + cancelTeam + '</span></div>';
    }
    const dismissedReply = !dockedSelf && !firstApproval(s) ? replyQuestionFor(s, projected) : null;
    if (dismissedReply && ctx && ctx.ui && ctx.ui['uqDismiss:' + dismissedReply.request.id]) {
      return '<div class="th-bar">' + MH.icon('help-circle', 'ic-sm') +
        '<span class="th-bar-text"><b>' + esc(MH.engineName(dismissedReply.message.engine)) + ' 提出了 ' + dismissedReply.request.questions.length + ' 个问题</b> · 已暂时收起</span>' +
        '<span class="th-bar-actions"><button class="btn btn-secondary btn-sm" type="button" data-action="th-uq-reopen" data-request="' + esc(dismissedReply.request.id) + '">展开问答卡</button></span></div>';
    }
    const interaction = firstInteraction(s);
    if (interaction && interaction.message.status !== 'stopping' && !firstApproval(s) && (!dockedInteractionSelf || interaction.session.id !== s.id)) {
      const info = M.interactionInfo ? M.interactionInfo(interaction.request) : { label: '等你确认工具请求', action: '查看请求' };
      return '<div class="th-bar is-wait">' + MH.sym('wait', 22) + '<span class="th-bar-text"><b>' + esc(info.label) + '</b></span>' +
        '<span class="th-bar-actions"><button class="btn btn-primary btn-sm" type="button" data-action="th-goto-interaction" data-request="' + esc(interaction.request.id) + '" data-sid="' + esc(interaction.session.id) + '">' + esc(info.action) + '</button>' + cancelTeam + '</span></div>';
    }
    if (prog) {
      const wf = prog.workflow;
      const grp = groupAt(wf, prog.index);
      // 并行小组暂停时，失败的那位成员才是要处理的「这一步」
      const failedAt = grp && wf.status === 'paused' ? grp.idx.find((i) => wf.steps[i].status === 'failed') : undefined;
      const at = failedAt === undefined ? prog.index : failedAt;
      const step = wf.steps[at] || prog.step || {};
      // 团队步骤在等审批：最需要用户处理，状态条给「去审批」（步骤链保留，等审批的那一步显示橙圈）。
      // 审批在并行小组成员的页面上时，「去审批」打开那个成员
      if (st.key === 'waiting') {
        const ap = firstApproval(s);
        const inKid = !!(ap && ap.session.id !== s.id);
        const apSum = ap ? MH.approvalSummary(ap.approval) : '第 ' + (prog.index + 1) + ' 步';
        const apSumHtml = ap && MH.msg && MH.msg.looksLikeShellCommand && MH.msg.looksLikeShellCommand(apSum)
          ? '<code class="cmd-hl mono">' + MH.msg.highlightCommand(apSum) + '</code>'
          : esc(apSum);
        return '<div class="th-bar is-wait">' + chainHtml(wf, prog.index, inKid ? null : 'wait') +
          '<span class="th-bar-text"><b>' + esc(MH.engineName(ap ? ap.message.engine : step.engine)) + ' 在等你审批</b> · ' + apSumHtml + '</span>' +
          '<span class="th-bar-actions">' + gotoApprovalBtn(ap) + cancelTeam + '</span></div>';
      }
      if (wf.status === 'paused') {
        const t = step.taskId ? M.task(step.taskId) : null;
        const failed = step.status === 'failed' || (t && t.status === 'failed');
        const reason = String(wf.error || '').split('\n')[0].trim();
        const head = '第 ' + (at + 1) + ' 步' + (step.role || step.title ? '「' + esc(step.role || step.title) + '」' : '') + (failed ? '失败' : '');
        const extra = !reason || reason === '已暂停' || reason.indexOf('第 ' + (at + 1) + ' 步') === 0 ? '' : '：' + esc(reason);
        // 服务重启或引擎进程丢失后，成员上一轮是否结束没有记录：先确认，再继续（否则「继续」只会被后端拒绝）
        const pend = M.unconfirmedSessions ? M.unconfirmedSessions(s) : [];
        if (pend.length) {
          return '<div class="th-bar is-wait">' + chainHtml(wf, prog.index) +
            '<span class="th-bar-text"><b>已暂停</b> · ' + head + '：' + (pend.length > 1 ? pend.length + ' 位成员的' : '') + '上一轮是否结束待核对</span>' +
            '<span class="th-bar-actions">' + confirmEndedBtn(pend, 'btn-primary') +
            '<button class="btn btn-ghost btn-sm" type="button" data-action="th-wf" data-op="cancel" data-id="' + esc(wf.id) + '">取消团队任务</button></span></div>';
        }
        return '<div class="th-bar is-wait">' + chainHtml(wf, prog.index) +
          '<span class="th-bar-text"><b>已暂停</b> · ' + head + extra + '</span>' +
          '<span class="th-bar-actions">' +
          '<button class="btn btn-primary btn-sm" type="button" data-action="th-wf" data-op="resume" data-id="' + esc(wf.id) + '"' + (M.noModelCalls ? ' disabled data-tip="仅界面模式（--no-model-calls）不能派发任务"' : grp ? ' data-tip="重新运行这一组里没有完成的成员，已完成的保留"' : '') + '>' + (failed ? '重试此步' : '继续') + '</button>' +
          '<button class="btn btn-plain btn-sm" type="button" data-action="th-wf" data-op="skip" data-id="' + esc(wf.id) + '" data-index="' + at + '" data-tip="' + esc(afterSkipTip(wf, at)) + '">跳过此步</button>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-action="th-wf" data-op="cancel" data-id="' + esc(wf.id) + '">取消团队任务</button></span></div>';
      }
      // 并行小组进行中：写组名、谁在同时进行、完成了几位；计时从最早开始的成员算
      if (grp) {
        const steps = grp.idx.map((i) => wf.steps[i]);
        const done = steps.filter((x) => x.status === 'completed' || x.status === 'skipped').length;
        const ts = steps.map((x) => (x.taskId ? M.task(x.taskId) : null)).filter(Boolean);
        const t0 = ts.filter((t) => t.startedAt).sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))[0] || null;
        return '<div class="th-bar is-run">' + chainHtml(wf, prog.index) +
          '<span class="th-bar-text"><b>' + esc(grp.name) + '</b> · ' + esc(steps.map((x) => MH.engineName(x.engine)).join('、')) + ' 同时进行 <span class="t-3">已完成 ' + done + '/' + steps.length + '</span></span>' +
          '<span class="th-bar-actions">' + statusClockHtml(t0) +
          '<button class="btn btn-plain btn-sm" type="button" data-action="th-wf" data-op="pause" data-id="' + esc(wf.id) + '" data-tip="这一组完成后暂停">暂停</button></span></div>';
      }
      const t = step.taskId ? M.task(step.taskId) : null;
      const orderedLive = last && MH.msg.liveActivityText ? MH.msg.liveActivityText(last) : null;
      const live = last && last.status === 'streaming' ? (orderedLive == null ? M.liveText(last) : orderedLive) : (t && t.status === 'queued' ? '排队等待执行' : '准备中');
      return '<div class="th-bar is-run">' + chainHtml(wf, prog.index) +
        '<span class="th-bar-text"><b>第 ' + (prog.index + 1) + '/' + prog.total + ' 步 · ' + esc(M.stepLabel(step)) + '</b> · ' + esc(MH.engineName(step.engine)) + ' <span class="t-3" data-th-live>' + esc(live) + '</span></span>' +
        '<span class="th-bar-actions">' + statusClockHtml(t) +
        '<button class="btn btn-plain btn-sm" type="button" data-action="th-wf" data-op="pause" data-id="' + esc(wf.id) + '" data-tip="当前这一步完成后暂停">暂停</button></span></div>';
    }
    if (s.stopState === 'unconfirmed') {
      const engine = (last && last.engine) || s.engine;
      // s.busy：这一轮还由本次服务持有，可以再发一次中断；服务重启后没有可停的对象，只剩「确认已结束」
      return '<div class="th-bar is-wait">' + MH.tile(engine, 18) +
        '<span class="th-bar-text"><b>上一轮是否结束待核对</b> · ' + esc(s.busy ? '没有收到引擎的结束确认，暂不能继续发送' : '服务重启前这一轮没有执行完，暂不能继续发送') + '</span>' +
        '<span class="th-bar-actions">' +
        (s.busy ? '<button class="btn btn-plain btn-sm" type="button" data-action="th-stop" data-tip="再向引擎发一次停止">再试停止</button>' : '') +
        confirmEndedBtn([s], 'btn-primary') + '</span></div>';
    }
    if (st.key === 'running' || st.key === 'stopping') {
      // The composer already owns Stop; normal execution needs no duplicate bar.
      return '';
    }
    if (st.key === 'waiting') {
      const ap = firstApproval(s);
      if (!ap && dockedSelf) return '';
      const apSum = ap ? MH.approvalSummary(ap.approval) : '';
      const apSumHtml = ap && MH.msg && MH.msg.looksLikeShellCommand && MH.msg.looksLikeShellCommand(apSum)
        ? '<code class="cmd-hl mono">' + MH.msg.highlightCommand(apSum) + '</code>'
        : esc(apSum);
      return '<div class="th-bar is-wait">' + MH.sym('wait', 22) +
        '<span class="th-bar-text"><b>' + esc(MH.engineName(ap ? ap.message.engine : s.engine)) + ' 在等你审批</b> · ' + apSumHtml + '</span>' +
        '<span class="th-bar-actions">' + gotoApprovalBtn(ap) + '</span></div>';
    }
    if (st.key === 'queued') {
      const q = M.queuedTasks();
      const mine = q.find((t) => t.sessionId === s.id);
      // 名额被另一段「结束待核对」的对话占着：它不会自己空出来，直接给出去那段对话的入口
      const held = mine && M.unconfirmedBlock ? M.unconfirmedBlock(mine.queueReason, s.id) : null;
      if (held && !held.own) {
        return '<div class="th-bar is-wait">' + MH.sym('queue', 22) +
          '<span class="th-bar-text"><b>上一轮结束待核对</b> · ' + esc(held.text) + '</span>' +
          '<span class="th-bar-actions"><a class="btn btn-primary btn-sm" href="#/task/' + esc(held.sid) + '">去确认</a>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-action="th-cancel" data-task="' + esc(mine.id) + '">取消消息</button></span></div>';
      }
      return '';
    }
    return '';
  }

  function shouldRefreshNativeHistory(s) {
    const page = s && typeof M.nativeTranscript === 'function' ? M.nativeTranscript(s) : null;
    if (!page || !page.loaded) return true;
    return Boolean(page.stale || page.preview || (Date.now() - (page.checkedAt || 0) >= 30000));
  }

  /* ================= 挂载与刷新 ================= */
  function mountProjectLocation(host, owner) {
    const notice = host.querySelector('[data-project-location]');
    if (!notice || typeof M.relocateProject !== 'function' ||
        !['localhost', '127.0.0.1', '[::1]'].includes(window.location?.hostname)) return;
    const check = async () => {
      const path = M.session(owner.id)?.project;
      if (typeof path !== 'string' || !path.trim() || ctx !== owner) return;
      const token = owner.locationCheck = {};
      const current = () => ctx === owner && token === owner.locationCheck && M.session(owner.id)?.project === path;
      let message;
      try {
        const result = await M.relocateProject(path);
        if (!current()) return;
        if (result.status === 'missing') message = '找不到原项目文件夹';
        else if (result.status === 'replaced') message = '原位置已换成另一个文件夹';
        else { notice.hidden = true; return; }
      } catch (err) {
        if (!current() || err.status === 404) return;
        message = err.message || '无法核对项目文件夹';
      }
      notice.innerHTML = '<div class="th-bar is-wait">' + MH.icon('folder', 'ic-sm') +
        '<span class="th-bar-text" title="' + esc(message + ' · ' + path) + '"><b>' + esc(message) + '</b> · ' + esc(path) + '</span>' +
        '<span class="th-bar-actions"><button type="button" class="btn btn-secondary btn-sm" data-recheck>重新检查</button>' +
        '<button type="button" class="btn btn-primary btn-sm" data-action="relocate-project" data-sid="' + esc(owner.id) + '" data-path="' + esc(path) + '">重新关联文件夹</button></span></div>';
      notice.hidden = false;
      const retry = notice.querySelector('[data-recheck]');
      retry.addEventListener('click', async () => {
        retry.disabled = true; retry.textContent = '检查中…';
        try { await check(); }
        finally { retry.disabled = false; retry.textContent = '重新检查'; }
      });
    };
    owner.offs.push(MH.on('project:unavailable', ({ sid, path }) => {
      if (sid === owner.id && M.session(sid)?.project === path) check();
    }));
    owner.offs.push(MH.on('project:available', ({ expectedPath }) => {
      if (ctx !== owner || M.nativeFolderPath(M.session(owner.id)?.project) !== M.nativeFolderPath(expectedPath)) return;
      owner.locationCheck = null;
      notice.hidden = true;
    }));
    owner.offs.push(MH.on('project:relocated', ({ project }) => {
      const s = M.session(owner.id);
      if (ctx !== owner || s?.project !== project.path) return;
      owner.locationCheck = null;
      notice.hidden = true;
      if (s.relocatedHistories?.length) loadNativeHistory({ refresh: true });
      schedule();
    }));
    check();
  }
  function clearSummaryStallTimer(owner) {
    if (owner && owner.summaryStallTimer) { clearTimeout(owner.summaryStallTimer); owner.summaryStallTimer = 0; }
  }
  function armSummaryStallTimer(owner) {
    clearSummaryStallTimer(owner);
    if (!owner) return;
    const delay = (typeof M.HYDRATE_STALL_MS === 'number' && M.HYDRATE_STALL_MS > 0 ? M.HYDRATE_STALL_MS : 8000) + 50;
    owner.summaryStallTimer = setTimeout(() => {
      owner.summaryStallTimer = 0;
      if (ctx !== owner) return;
      const cur = M.session(owner.id);
      if (cur && cur._summary) schedule({ urgent: true });
    }, delay);
  }
  function syncHistoryComposer(s) {
    if (s._summary) {
      // A failed read emits session-load and repaints the same summary.
      // Only start hydration on entry. The retry button and stream can recover.
      if (ctx.summaryPending) return;
      ctx.summaryPending = true;
      if (typeof armSummaryStallTimer === 'function') armSummaryStallTimer(ctx);
      if (typeof M.hydrateSession === 'function') M.hydrateSession(s.id).catch(() => {});
      if (ctx.composer) { ctx.composer.destroy(); ctx.composer = null; }
      if (ctx.composerHost) {
        ctx.composerHost.innerHTML = '<div class="cmp is-hydrating" aria-busy="true"><div class="cmp-card"><div class="cmp-hydrating-placeholder">正在加载对话…</div></div></div>';
      }
      ctx.composerReadOnly = undefined;
      return;
    }
    if (typeof clearSummaryStallTimer === 'function') clearSummaryStallTimer(ctx);
    if (ctx.summaryPending) {
      ctx.summaryPending = false;
      if (hasNativeTranscript(s)) loadNativeHistory(shouldRefreshNativeHistory(s) ? { refresh: true } : undefined);
    }
    const readOnly = !!((s.nativeHistory || s.nativeHistories && Object.keys(s.nativeHistories).length) && !String(s.project || '').trim());
    if (!ctx.composerHost || ctx.composerReadOnly === readOnly) return;
    if (ctx.composer) ctx.composer.destroy();
    // 摘要会话补全后先移除「正在加载对话」占位，否则占位卡会和真正的输入框叠在一起
    const hydratingPlaceholder = ctx.composerHost.querySelector && ctx.composerHost.querySelector('.cmp.is-hydrating');
    if (hydratingPlaceholder) hydratingPlaceholder.remove();
    ctx.composerReadOnly = readOnly;
    ctx.composer = MH.composer.create(ctx.composerHost, { mode: 'thread', sessionId: s.id,
      onSent: () => { ctx && (ctx.stick = true); } });
  }
  function followsLatest(current) { return current.follow !== false && !current.holdHistory && !current.nativePaging; }
  const ANCHOR_SKIP = new Set(['history:earlier', 'history:tail-backfill', 'native:control', 'native:mh-boundary']);
  function captureThreadAnchor(current) {
    const children = current.list && current.list.children;
    const len = children ? children.length : 0;
    if (!len) return null;
    const viewport = current.scroll.getBoundingClientRect();
    // 二分查找首条进入视口的消息块（O(log N)），避免长会话向上滚动时每 64ms 线性触发数十次 getBoundingClientRect
    let lo = 0, hi = len - 1, idx = len;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (children[mid].getBoundingClientRect().bottom > viewport.top) {
        idx = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    while (idx < len && ANCHOR_SKIP.has(children[idx].dataset && children[idx].dataset.block)) idx++;
    if (idx >= len) return null;
    const el = children[idx];
    const rect = el.getBoundingClientRect();
    return { key: el.dataset.block, top: rect.top, contentTop: rect.top - viewport.top + current.scroll.scrollTop };
  }
  function restoreThreadAnchor(current, anchor) {
    const rec = anchor && current.cache.get(anchor.key);
    if (!rec) return;
    const rect = rec.el.getBoundingClientRect(), viewport = current.scroll.getBoundingClientRect();
    // A wheel animation may progress during rendering. Do not treat viewport motion as a layout shift.
    const contentTop = rect.top - viewport.top + current.scroll.scrollTop;
    if (Math.abs(contentTop - anchor.contentTop) > .5) {
      const delta = rect.top - anchor.top;
      if (Math.abs(delta) > .5) current.scroll.scrollTop += delta;
    }
  }
  function loadNativeHistory(options) {
    if (!ctx || typeof M.loadNativeTranscript !== 'function') return Promise.resolve();
    options = options || {};
    const owner = ctx, s = M.session(owner.id), state = nativeTranscript(s);
    if (options.more && state && state.preview) return Promise.resolve();
    if (owner.nativePaging || state && state.loading && !options.refresh && !options.reset) return Promise.resolve();
    if (options.more) { owner.holdHistory = true; owner.follow = false; owner.stick = false; }
    if (options.reset) { owner.holdHistory = false; owner.follow = true; owner.stick = false; }
    const previousRevision = state && state.sourceRevision;
    owner.nativeReadError = false;
    owner.nativePaging = !!options.more;
    return Promise.resolve(M.loadNativeTranscript(owner.id, options)).catch(() => { if (ctx === owner) owner.nativeReadError = true; }).finally(() => {
      if (ctx !== owner) return;
      const fresh = nativeTranscript(M.session(owner.id));
      if (options.refresh && previousRevision && fresh && fresh.loaded && fresh.sourceRevision !== previousRevision) { owner.holdHistory = false; owner.follow = true; owner.stick = true; }
      owner.nativePaging = false; schedule();
    });
  }
  function scheduleBackfill(owner) {
    if (!owner || owner.backfillRaf || !(owner.backfillEnd > 0)) return;
    if (typingInProgress()) {
      MH.afterTyping(() => { if (ctx === owner) scheduleBackfill(owner); });
      return;
    }
    owner.backfillRaf = requestAnimationFrame(() => {
      owner.backfillRaf = 0;
      if (ctx !== owner || !(owner.backfillEnd > 0)) return;
      if (typingInProgress()) return scheduleBackfill(owner);
      owner.backfillEnd = Math.max(0, owner.backfillEnd - COLD_TAIL_BLOCKS);
      patch(false, null, true);
      if (ctx === owner) scheduleBackfill(owner);
    });
  }
  function threadRelevantSig(sid) {
    const cur = M.session(sid);
    if (!cur) return 'missing';
    const rootId = cur.parentSessionId || cur.id;
    const root = rootId === cur.id ? cur : M.session(rootId);
    const kids = typeof M.childrenOf === 'function' ? M.childrenOf(rootId) : [];
    const msgs = cur.messages || [];
    const last = msgs.length ? msgs[msgs.length - 1] : null;
    const lastKey = last ? (last.id || '') + ':' + (last.status || '') + ':' + (typeof last.text === 'string' ? last.text.length : 0) + ':' + (last.approvals ? last.approvals.length : 0) + ':' + (last.userInputs ? last.userInputs.length : 0) + ':' + (last.interactionRequests ? last.interactionRequests.length : 0) + ':' + (last.errorInfo ? JSON.stringify(last.errorInfo) : '') : '';
    const tailLoad = cur._tailWindow && typeof M.sessionLoadState === 'function' ? M.sessionLoadState(cur.id) : null;
    let out = cur.id + ':' + (cur.rev ?? '') + ':' + (cur.updatedAt || '') + ':' + (cur.busy ? 1 : 0) + ':' + (cur.stopState || '') + ':' + (cur._summary ? 1 : 0) + ':' + (cur._staleBody ? 1 : 0) + ':' + (cur._tailWindow ? (cur.historyWindow?.start || 1) + ':' + (tailLoad?.loading ? 1 : 0) + ':' + (tailLoad?.error ? 1 : 0) : 0) + ':' + (cur.title || '') + ':' + (cur.project || '') + ':' + msgs.length + ':' + lastKey;
    if (root && root !== cur) out += '|R:' + (root.rev ?? '') + ':' + (root.busy ? 1 : 0) + ':' + (root.stopState || '') + ':' + (root.title || '');
    const sids = [sid];
    if (rootId !== sid) sids.push(rootId);
    if (cur.groupLanes && typeof cur.groupLanes === 'object') {
      for (const lid of Object.values(cur.groupLanes)) {
        if (typeof lid === 'string' && lid && !sids.includes(lid)) sids.push(lid);
      }
    }
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (!c) continue;
      sids.push(c.id);
      out += '|C:' + c.id + ':' + (c.rev ?? '') + ':' + (c.busy ? 1 : 0) + ':' + (c.stopState || '');
    }
    const seenT = new Set();
    let hasQueued = false;
    if (typeof M.sessionTasks === 'function') {
      for (let i = 0; i < sids.length; i++) {
        const ts = M.sessionTasks(sids[i]);
        for (let j = 0; j < ts.length; j++) {
          const t = ts[j];
          if (!t || seenT.has(t.id)) continue;
          seenT.add(t.id);
          if (t.status === 'queued') hasQueued = true;
          out += '|T:' + t.id + ':' + (t.status || '') + ':' + (t.executionPhase || '') + ':' + (t.editedAt || '') + ':' + (t.error || '') + ':' + (t.pausedReason || '') + ':' + (t.resumedBy || '') + ':' + (t.errorInfo ? JSON.stringify(t.errorInfo) : '') + ':' + (t.queueRank ?? '') + ':' + (t.priority ?? '') + ':' + (t.steerDelivery?.state || '') + ':' + (t.queueReason?.code || '') + ':' + (t.revertedAt || '');
        }
      }
    }
    if (hasQueued && Array.isArray(M.sessions)) {
      for (let i = 0; i < M.sessions.length; i++) {
        const sx = M.sessions[i];
        if (sx && sx.stopState === 'unconfirmed') out += '|U:' + sx.id + ':' + (sx.busy ? 1 : 0);
      }
    }
    if (typeof M.sessionWorkflows === 'function') {
      const wfs = M.sessionWorkflows(rootId);
      for (let i = 0; i < wfs.length; i++) {
        const w = wfs[i];
        if (!w) continue;
        out += '|W:' + w.id + ':' + (w.rev ?? '') + ':' + (w.status || '') + ':' + (w.currentStep ?? '') + ':' + (w.updatedAt || '');
        const steps = w.steps || [];
        for (let j = 0; j < steps.length; j++) out += ',' + (steps[j] && steps[j].status || '');
      }
    }
    if (typeof M.pendingUserMessages === 'function') {
      const pending = M.pendingUserMessages(cur, msgs);
      if (pending && pending.length) {
        for (let i = 0; i < pending.length; i++) {
          const pm = pending[i];
          if (!pm) continue;
          out += '|P:' + (pm.id || '') + ':' + (pm.submissionPending ? 1 : 0) + ':' + (pm.waitingForTurn ? 1 : 0) + ':' + (pm.submissionError || '') + ':' + (pm.executionPhase || '') + ':' + ((pm.queueReason && pm.queueReason.code) || '') + ':' + ((pm.attachments && pm.attachments.length) || 0);
        }
      }
    }
    return out;
  }
  /* ================= 块后处理：消息操作增强、长代码块折叠、对话目录 ================= */
  const LONG_CODE_LINES = 35;
  const OUTLINE_MIN_TURNS = 4;
  function extractReplyText(m, s) {
    if (!m) return '';
    const ex = m.execution || {};
    const rawText = Object.prototype.hasOwnProperty.call(ex, 'finalText') ? ex.finalText
      : Object.prototype.hasOwnProperty.call(ex, 'partialText') ? ex.partialText
        : Object.prototype.hasOwnProperty.call(m, 'finalText') ? m.finalText : m.text;
    return m.role === 'user' && typeof rawText === 'string' && MH.msg && typeof MH.msg.stripMemberBrief === 'function'
      ? MH.msg.stripMemberBrief(rawText, s) : rawText;
  }
  function formatReplyQuote(m, s, rawText) {
    let text = String(rawText || '').trim();
    if (!text) return '';
    text = text.replace(/```[^\n]*\n[\s\S]*?```/g, '[代码块]');
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const picked = [];
    let total = 0;
    for (let i = 0; i < lines.length && picked.length < 3 && total < 200; i++) {
      let line = lines[i].replace(/^#+\s+/, '').replace(/\s+/g, ' ');
      if (!line) continue;
      if (total + line.length > 200) {
        const remain = Math.max(24, 200 - total);
        line = line.slice(0, remain).trimEnd() + '…';
        picked.push(line);
        break;
      }
      picked.push(line);
      total += line.length;
    }
    if (!picked.length) return '';
    let speaker = '';
    if (s && s.spaceId && MH.spaces && m.memberId) {
      const sp = MH.spaces.byId(s.spaceId);
      const mem = sp && MH.spaces.member(sp, m.memberId);
      speaker = (mem && mem.name) || (m.memberSnapshot && m.memberSnapshot.name) || '';
    }
    if (speaker) picked[0] = speaker + '：' + picked[0];
    return picked.map((l) => '> ' + l).join('\n');
  }
  function enhanceMessageBlock(el, ui) {
    if (!el || !el.classList || !el.classList.contains('am') || el.classList.contains('is-live')) return;
    const mid = el.dataset.mid || el.dataset.block || '';
    const acts = el.querySelector(':scope > .am-body > .am-foot > .am-acts') || el.querySelector('.am-foot > .am-acts');
    if (acts && mid) {
      const copyBtn = acts.querySelector('[data-action="th-copy"]');
      if (copyBtn && !copyBtn.classList.contains('am-act-btn')) {
        copyBtn.classList.remove('icon-btn', 'icon-btn-xs');
        copyBtn.classList.add('am-act-btn');
        copyBtn.setAttribute('data-tip', '复制全文');
        copyBtn.setAttribute('aria-label', '复制全文');
        const lbl = document.createElement('span');
        lbl.className = 'am-act-lbl';
        lbl.textContent = '复制全文';
        copyBtn.appendChild(lbl);
      }
      if (copyBtn && !acts.querySelector('[data-action="th-quote"]')) {
        const qBtn = document.createElement('button');
        qBtn.type = 'button';
        qBtn.className = 'am-act-btn am-quote';
        qBtn.dataset.action = 'th-quote';
        qBtn.dataset.mid = mid;
        qBtn.dataset.tip = '引用此回复追问';
        qBtn.setAttribute('aria-label', '引用追问');
        qBtn.innerHTML = MH.icon('quote', 'ic-xs') + '<span class="am-act-lbl">引用追问</span>';
        acts.appendChild(qBtn);
      }
    }
    const blocks = el.querySelectorAll('.code-block');
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!block || block.classList.contains('is-open') || block.dataset.longEnhanced === '1') continue;
      const foldBtn = block.querySelector('.code-fold');
      const codeEl = block.querySelector('pre code');
      let lines = foldBtn && foldBtn.dataset.lines ? parseInt(foldBtn.dataset.lines, 10) : 0;
      if (!lines && codeEl) {
        const raw = String(codeEl.textContent || '').replace(/\r?\n$/, '');
        lines = raw ? raw.split('\n').length : 0;
      }
      if (!lines || lines <= LONG_CODE_LINES) continue;
      block.dataset.longEnhanced = '1';
      block.classList.add('is-long-code');
      const clampKey = 'codeClamp:' + mid + ':' + i;
      const expanded = Boolean(ui && ui[clampKey]);
      block.classList.toggle('is-clamped', !expanded);
      const bar = document.createElement('button');
      bar.type = 'button';
      bar.className = 'code-clamp-bar';
      bar.dataset.action = 'th-toggle-code-clamp';
      bar.dataset.clampKey = clampKey;
      bar.dataset.lines = String(lines);
      bar.setAttribute('aria-expanded', String(expanded));
      bar.innerHTML = '<span class="code-clamp-pill">' +
        MH.icon('chevron-down', 'ic-xs code-clamp-ic') +
        '<span class="code-clamp-lbl">' + (expanded ? '收起代码 (' + lines + ' 行)' : '展开完整代码 (' + lines + ' 行)') + '</span></span>';
      block.appendChild(bar);
    }
  }
  function syncOutlineActive() {
    if (!ctx || !ctx.outline || !ctx.outlineOpen || !ctx.scroll || !ctx.list) return;
    const sr = ctx.scroll.getBoundingClientRect();
    const anchorY = sr.top + 80;
    let currentMid = '';
    const turns = ctx.outlineTurns || [];
    for (let i = 0; i < turns.length; i++) {
      const mid = turns[i].id;
      const rec = ctx.cache && ctx.cache.get(mid);
      const blockEl = (rec && rec.el && rec.el.isConnected) ? rec.el : ctx.list.querySelector('[data-block="' + CSS.escape(mid) + '"]');
      if (!blockEl) continue;
      const r = blockEl.getBoundingClientRect();
      if (r.top <= anchorY) currentMid = mid;
      else break;
    }
    if (!currentMid && turns.length) currentMid = turns[0].id;
    const rows = ctx.outline.querySelectorAll('.th-outline-item');
    let activeRow = null;
    for (let i = 0; i < rows.length; i++) {
      const hit = rows[i].dataset.mid === currentMid;
      rows[i].classList.toggle('is-current', hit);
      if (hit) activeRow = rows[i];
    }
    if (activeRow && typeof activeRow.scrollIntoView === 'function') {
      activeRow.scrollIntoView({ block: 'nearest' });
    }
  }
  function closeOutline() {
    if (!ctx || !ctx.outline || !ctx.outlineOpen) return;
    ctx.outlineOpen = false;
    const btn = ctx.outline.querySelector('.th-outline-btn');
    const pop = ctx.outline.querySelector('.th-outline-pop');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    if (pop) pop.hidden = true;
    ctx.outline.classList.remove('is-open');
  }
  function patchOutline(s, messages, lanesActive) {
    if (!ctx || !ctx.outline) return;
    if (!s || s._summary || lanesActive) {
      if (!ctx.outline.hidden) {
        ctx.outline.hidden = true;
        ctx.outline.classList.remove('is-open');
        ctx.outlineOpen = false;
      }
      return;
    }
    const turns = [];
    const list = Array.isArray(messages) ? messages : [];
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || m.role !== 'user' || m.steer || !m.id) continue;
      const raw = MH.msg && typeof MH.msg.stripMemberBrief === 'function' ? MH.msg.stripMemberBrief(m.text || '', s) : (m.text || '');
      const clean = String(raw || '').replace(/\s+/g, ' ').trim();
      const label = clean ? (clean.length > 44 ? clean.slice(0, 44).trimEnd() + '…' : clean)
        : (m.attachments && m.attachments.length ? '（附带 ' + m.attachments.length + ' 个附件）' : '（空白消息）');
      turns.push({ id: m.id, label });
    }
    ctx.outlineTurns = turns;
    if (turns.length < OUTLINE_MIN_TURNS) {
      if (!ctx.outline.hidden) {
        ctx.outline.hidden = true;
        ctx.outline.classList.remove('is-open');
        ctx.outlineOpen = false;
      }
      return;
    }
    ctx.outline.hidden = false;
    const sig = turns.map((t) => t.id + ':' + t.label).join('\n');
    if (sig !== ctx.outlineSig) {
      ctx.outlineSig = sig;
      const n = turns.length;
      const pad = n >= 100 ? 3 : 2;
      ctx.outline.innerHTML =
        '<button class="th-outline-btn" type="button" data-action="th-outline-toggle" aria-expanded="' + Boolean(ctx.outlineOpen) + '" aria-haspopup="true" data-tip="对话目录 · 共 ' + n + ' 轮" aria-label="对话目录，共 ' + n + ' 轮">' +
          MH.icon('list', 'ic-xs') +
          '<span class="th-outline-btn-lbl">目录</span>' +
          '<span class="th-outline-count tnum">' + n + '</span>' +
        '</button>' +
        '<div class="th-outline-pop" role="region" aria-label="对话目录"' + (ctx.outlineOpen ? '' : ' hidden') + '>' +
          '<div class="th-outline-head">' +
            '<span class="th-outline-title">对话目录</span>' +
            '<span class="th-outline-meta tnum">共 ' + n + ' 轮</span>' +
            '<button class="icon-btn icon-btn-xs th-outline-close" type="button" data-action="th-outline-close" aria-label="关闭对话目录">' + MH.icon('x', 'ic-xs') + '</button>' +
          '</div>' +
          '<div class="th-outline-list" role="list">' +
            turns.map((t, idx) =>
              '<button type="button" class="th-outline-item" role="listitem" data-action="th-outline-jump" data-mid="' + esc(t.id) + '" title="' + esc(t.label) + '">' +
                '<span class="th-outline-idx tnum">' + String(idx + 1).padStart(pad, '0') + '</span>' +
                '<span class="th-outline-txt">' + esc(t.label) + '</span>' +
              '</button>'
            ).join('') +
          '</div>' +
        '</div>';
      ctx.outline.classList.toggle('is-open', Boolean(ctx.outlineOpen));
      if (ctx.outlineOpen) syncOutlineActive();
    }
  }
  /* ================= 团队成员视角条、并排双栏与离屏实况浮标 ================= */
  const KEEP_AM_CLASSES = ['is-last-am', 'is-jump', 'is-flash'];
  function directChildByClass(parent, cls) {
    const kids = parent && parent.children;
    if (!kids) return null;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (k && k.classList && k.classList.contains(cls)) return k;
    }
    return null;
  }
  function hasOnlyElementChildren(node) {
    return Boolean(node && node.children && node.childNodes && node.children.length === node.childNodes.length);
  }
  function sameDomNode(a, b) {
    if (a === b) return true;
    if (!a || !b) return false;
    return typeof a.isEqualNode === 'function' ? a.isEqualNode(b) : a.outerHTML === b.outerHTML;
  }
  function syncElementAttrs(oldNode, newNode, preserveClasses) {
    let keepCls = null;
    if (preserveClasses && oldNode.classList) {
      for (let i = 0; i < preserveClasses.length; i++) {
        if (oldNode.classList.contains(preserveClasses[i])) (keepCls || (keepCls = [])).push(preserveClasses[i]);
      }
    }
    const oldAttrs = oldNode.attributes;
    for (let i = oldAttrs.length - 1; i >= 0; i--) {
      const name = oldAttrs[i].name;
      if (!newNode.hasAttribute(name)) oldNode.removeAttribute(name);
    }
    const newAttrs = newNode.attributes;
    for (let i = 0; i < newAttrs.length; i++) {
      const attr = newAttrs[i];
      if (oldNode.getAttribute(attr.name) !== attr.value) oldNode.setAttribute(attr.name, attr.value);
    }
    if (keepCls) {
      for (let i = 0; i < keepCls.length; i++) oldNode.classList.add(keepCls[i]);
    }
  }
  function collectKeepState(node, bucket) {
    if (!node || !MH.msg || typeof MH.msg.captureState !== 'function' || typeof node.querySelector !== 'function') return;
    if (!node.querySelector('.pr-out, .relay-text, .step-text, .art-code, .art-md, .diff-file')) return;
    const st = MH.msg.captureState(node);
    if (!st) return;
    if (st.scrolls && st.scrolls.length) bucket.scrolls.push(...st.scrolls);
    if (st.diffs) Object.assign(bucket.diffs, st.diffs);
  }
  function indexSlotChildren(kids, baseKeyFn) {
    const counts = new Map();
    const list = new Array(kids.length);
    const map = new Map();
    for (let i = 0; i < kids.length; i++) {
      const child = kids[i];
      const base = baseKeyFn(child);
      const n = (counts.get(base) || 0) + 1;
      counts.set(base, n);
      const key = n === 1 ? base : base + '#' + n;
      list[i] = { key, node: child };
      map.set(key, child);
    }
    return { list, map };
  }
  function amPreBodySlotBaseKey(el) {
    if (!el || !el.tagName) return 'pre';
    if (el.dataset && el.dataset.key) return 'key:' + el.dataset.key;
    if (el.classList) {
      if (el.classList.contains('am-head')) return 'am-head';
      if (el.classList.contains('am-stopping')) return 'am-stopping';
      if (el.classList.contains('am-instr')) return 'am-instr';
    }
    return 'tag:' + el.tagName + ':' + (el.className || '');
  }
  function amBodySlotBaseKey(el) {
    if (!el || !el.tagName) return 'node';
    if (el.hasAttribute('data-swarm-card')) return 'swarm:' + ((el.dataset && el.dataset.swCardKey) || '');
    if (el.hasAttribute('data-subagents-card')) return 'subagents';
    if (el.hasAttribute('data-activity-coverage')) return 'act-coverage';
    const dataKey = el.dataset && el.dataset.key;
    if (dataKey) return 'key:' + dataKey;
    const actId = el.dataset && el.dataset.activityId;
    if (actId) return 'act:' + ((el.dataset && el.dataset.activityType) || el.tagName) + ':' + actId;
    const cl = el.classList;
    if (cl) {
      if (cl.contains('am-text')) return 'am-text';
      if (cl.contains('am-foot')) return 'am-foot';
      if (cl.contains('am-thinking-tail')) return 'am-thinking-tail';
      if (cl.contains('am-changes')) return 'am-changes';
      if (cl.contains('am-file-attempts')) return 'am-file-attempts';
      if (cl.contains('am-error')) return 'am-error';
      if (cl.contains('am-endnote')) return 'am-endnote';
      if (cl.contains('ap-done')) return 'ap-done';
      if (cl.contains('uq-docked-note')) return 'uq-docked';
    }
    if (el.id) return 'id:' + el.id;
    return 'tag:' + el.tagName + ':' + (el.className || '');
  }
  function isAmTextContainer(el) {
    return Boolean(el && el.classList && (el.classList.contains('am-text') || el.classList.contains('am-activity-text')));
  }
  function unwrapStreamFragments(root) {
    const frags = root.querySelectorAll('.am-stream-fragment');
    if (!frags.length) return;
    const parents = new Set();
    for (let i = 0; i < frags.length; i++) {
      const f = frags[i];
      const p = f.parentNode;
      if (!p) continue;
      while (f.firstChild) p.insertBefore(f.firstChild, f);
      p.removeChild(f);
      parents.add(p);
    }
    parents.forEach((p) => { if (typeof p.normalize === 'function') p.normalize(); });
  }
  function reconcileChildList(oldParent, newParent, baseKeyFn, patchPairFn, mergedKeep) {
    if (!hasOnlyElementChildren(oldParent) || !hasOnlyElementChildren(newParent)) return false;
    const oldKids = Array.from(oldParent.children);
    const newKids = Array.from(newParent.children);
    const oldIndexed = indexSlotChildren(oldKids, baseKeyFn);
    const newIndexed = indexSlotChildren(newKids, baseKeyFn);
    for (let i = 0; i < oldIndexed.list.length; i++) {
      const entry = oldIndexed.list[i];
      if (!newIndexed.map.has(entry.key)) {
        if (mergedKeep) collectKeepState(entry.node, mergedKeep);
        entry.node.remove();
      }
    }
    let cursor = oldParent.firstElementChild;
    for (let i = 0; i < newIndexed.list.length; i++) {
      const { key, node: newChild } = newIndexed.list[i];
      const oldChild = oldIndexed.map.get(key);
      if (oldChild && patchPairFn(oldChild, newChild, mergedKeep)) {
        if (oldChild === cursor) cursor = cursor.nextElementSibling;
        else oldParent.insertBefore(oldChild, cursor);
      } else {
        if (oldChild) {
          if (mergedKeep) collectKeepState(oldChild, mergedKeep);
          if (oldChild === cursor) cursor = cursor.nextElementSibling;
          oldParent.insertBefore(newChild, cursor);
          oldChild.remove();
        } else {
          oldParent.insertBefore(newChild, cursor);
        }
      }
    }
    return true;
  }
  function patchAmFactsInPlace(oldFacts, newFacts) {
    if (sameDomNode(oldFacts, newFacts)) return true;
    const oldDur = oldFacts.querySelectorAll('[data-live-since]');
    const newDur = newFacts.querySelectorAll('[data-live-since]');
    if (oldDur.length === 1 && newDur.length === 1 && oldDur[0].getAttribute('data-live-since') === newDur[0].getAttribute('data-live-since')) {
      const prevTxt = oldDur[0].textContent;
      oldDur[0].textContent = newDur[0].textContent;
      if (sameDomNode(oldFacts, newFacts)) return true;
      oldDur[0].textContent = prevTxt;
    }
    return false;
  }
  function patchAmFootInPlace(oldFoot, newFoot) {
    if (!oldFoot.classList || !newFoot.classList || !oldFoot.classList.contains('am-foot') || !newFoot.classList.contains('am-foot')) return false;
    if (!hasOnlyElementChildren(oldFoot) || !hasOnlyElementChildren(newFoot)) return false;
    syncElementAttrs(oldFoot, newFoot, null);
    const footKey = (el) => (el.classList && el.classList.contains('am-acts') ? 'acts' : el.classList && el.classList.contains('am-info') ? 'info' : el.tagName);
    return reconcileChildList(oldFoot, newFoot, footKey, (oldSub, newSub) => {
      if (sameDomNode(oldSub, newSub)) return true;
      if (oldSub.classList && oldSub.classList.contains('am-info') && newSub.classList && newSub.classList.contains('am-info')
        && hasOnlyElementChildren(oldSub) && hasOnlyElementChildren(newSub)) {
        syncElementAttrs(oldSub, newSub, null);
        const infoKey = (el) => (el.classList && el.classList.contains('am-model') ? 'model' : el.classList && el.classList.contains('am-when') ? 'when' : el.classList && el.classList.contains('am-facts') ? 'facts' : el.tagName);
        return reconcileChildList(oldSub, newSub, infoKey, (oldI, newI) => {
          if (oldI.classList && oldI.classList.contains('am-facts') && newI.classList && newI.classList.contains('am-facts')) {
            return patchAmFactsInPlace(oldI, newI);
          }
          return sameDomNode(oldI, newI);
        }, null);
      }
      return false;
    }, null);
  }
  function sameSwarmHubNode(oldEl, newEl) {
    if (!oldEl || !newEl || !oldEl.classList || !newEl.classList) return false;
    if (!oldEl.classList.contains('sw-hub-ic') || !newEl.classList.contains('sw-hub-ic')) return false;
    return oldEl.classList.contains('is-live') === newEl.classList.contains('is-live')
      && oldEl.getAttribute('style') === newEl.getAttribute('style');
  }
  function preserveSwarmHubMarks(oldRoot, newRoot) {
    if (!oldRoot || !newRoot || typeof oldRoot.querySelectorAll !== 'function' || typeof newRoot.querySelectorAll !== 'function') return;
    const oldHubs = oldRoot.querySelectorAll('.sw-hub-ic');
    if (!oldHubs.length) return;
    const newHubs = newRoot.querySelectorAll('.sw-hub-ic');
    if (!newHubs.length) return;
    const pool = new Map();
    for (let i = 0; i < oldHubs.length; i++) {
      const oh = oldHubs[i];
      const sig = (oh.classList.contains('is-live') ? '1' : '0') + '|' + (oh.getAttribute('style') || '');
      let arr = pool.get(sig);
      if (!arr) { arr = []; pool.set(sig, arr); }
      arr.push(oh);
    }
    for (let i = 0; i < newHubs.length; i++) {
      const nh = newHubs[i];
      const sig = (nh.classList.contains('is-live') ? '1' : '0') + '|' + (nh.getAttribute('style') || '');
      const arr = pool.get(sig);
      if (arr && arr.length) nh.replaceWith(arr.shift());
    }
  }
  function patchSwarmCardInPlace(oldCard, newCard) {
    if (!oldCard.hasAttribute('data-swarm-card') || !newCard.hasAttribute('data-swarm-card')) return false;
    if (!hasOnlyElementChildren(oldCard) || !hasOnlyElementChildren(newCard)) return false;
    syncElementAttrs(oldCard, newCard, null);
    const swKey = (el) => {
      const cl = el.classList;
      if (cl) {
        if (cl.contains('sw-live-rail')) return 'rail';
        if (cl.contains('sw-head')) return 'head';
        if (cl.contains('sw-progress-row')) return 'prog';
        if (cl.contains('sw-inline-body')) return 'body';
      }
      return el.tagName;
    };
    return reconcileChildList(oldCard, newCard, swKey, (oldSub, newSub) => {
      if (sameDomNode(oldSub, newSub)) return true;
      if (oldSub.classList && oldSub.classList.contains('sw-head') && newSub.classList && newSub.classList.contains('sw-head')
        && hasOnlyElementChildren(oldSub) && hasOnlyElementChildren(newSub)) {
        syncElementAttrs(oldSub, newSub, null);
        const headKey = (el) => (el.classList && el.classList.contains('sw-hub-ic') ? 'hub' : el.classList && el.classList.contains('sw-head-main') ? 'main' : el.classList && el.classList.contains('sw-inline-actions') ? 'acts' : el.tagName);
        return reconcileChildList(oldSub, newSub, headKey, (oldH, newH) => sameSwarmHubNode(oldH, newH) || sameDomNode(oldH, newH), null);
      }
      return false;
    }, null);
  }
  function processWrapItemKey(el) {
    if (el.dataset && el.dataset.activityId) return 'act:' + el.dataset.activityId;
    if (el.dataset && el.dataset.key) return 'row:' + el.dataset.key;
    if (el.classList && el.classList.contains('pr-tail-toggle')) return el.classList.contains('is-bottom') ? 'toggle:bottom' : 'toggle:top';
    return 'tag:' + el.tagName + ':' + (el.className || '');
  }
  function patchAmProcessInPlace(oldProc, newProc, mergedKeep) {
    if (!oldProc.classList || !newProc.classList || !oldProc.classList.contains('am-process') || !newProc.classList.contains('am-process')) return false;
    if (!hasOnlyElementChildren(oldProc) || !hasOnlyElementChildren(newProc)) return false;
    if (oldProc.children.length !== 2 || newProc.children.length !== 2) return false;
    const oldHead = oldProc.children[0], oldWrap = oldProc.children[1];
    const newHead = newProc.children[0], newWrap = newProc.children[1];
    if (!oldHead.classList || !oldHead.classList.contains('am-process-head') || !newHead.classList || !newHead.classList.contains('am-process-head')) return false;
    if (!oldWrap.classList || !oldWrap.classList.contains('pr-list-wrap') || !newWrap.classList || !newWrap.classList.contains('pr-list-wrap')) return false;
    if (!hasOnlyElementChildren(oldWrap) || !hasOnlyElementChildren(newWrap)) return false;
    syncElementAttrs(oldProc, newProc, null);
    if (!sameDomNode(oldHead, newHead)) oldHead.replaceWith(newHead);
    syncElementAttrs(oldWrap, newWrap, null);
    if (oldWrap.classList.contains('is-images') && newWrap.classList.contains('is-images')) {
      const oldStrip = directChildByClass(oldWrap, 'pr-img-strip');
      const newStrip = directChildByClass(newWrap, 'pr-img-strip');
      if (oldStrip && newStrip && oldWrap.children.length === 1 && newWrap.children.length === 1) {
        syncElementAttrs(oldStrip, newStrip, null);
        return reconcileChildList(oldStrip, newStrip, (tile) => 'img:' + ((tile.dataset && tile.dataset.src) || ''), sameDomNode, mergedKeep);
      }
    }
    return reconcileChildList(oldWrap, newWrap, processWrapItemKey, sameDomNode, mergedKeep);
  }
  function canSurgicalPatchAm(oldEl, newEl, force) {
    if (force || !oldEl || !newEl || !oldEl.parentNode || (ctx && ctx.flip)) return false;
    try {
      if (!oldEl.classList || !newEl.classList || !oldEl.classList.contains('am') || !newEl.classList.contains('am')) return false;
      if (!oldEl.attributes || !newEl.attributes || typeof oldEl.outerHTML !== 'string') return false;
      const oldMid = oldEl.dataset && oldEl.dataset.mid;
      if (!oldMid || !newEl.dataset || oldMid !== newEl.dataset.mid) return false;
      if (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body
        && typeof oldEl.contains === 'function' && oldEl.contains(document.activeElement)) return false;
      if (oldEl.querySelector('[data-uq-card], .ap-card, .ir-card') || newEl.querySelector('[data-uq-card], .ap-card, .ir-card')) return false;
      return true;
    } catch (_) {
      return false;
    }
  }
  function preserveHydratedVisualCards(oldRoot, newRoot) {
    if (!oldRoot || !newRoot || typeof oldRoot.querySelectorAll !== 'function' || typeof newRoot.querySelectorAll !== 'function') return;
    const oldCards = oldRoot.querySelectorAll('.miv-card[data-miv-key][data-miv-hydrated="1"]');
    if (!oldCards.length) return;
    const newCards = newRoot.querySelectorAll('.miv-card[data-miv-key]:not([data-miv-hydrated="1"])');
    if (!newCards.length) return;
    const pool = new Map();
    for (let i = 0; i < oldCards.length; i++) {
      const oc = oldCards[i];
      const sig = (oc.dataset.mivKey || '') + '\x01' + (oc.dataset.mivInit || oc.dataset.mivMode || '');
      let arr = pool.get(sig);
      if (!arr) { arr = []; pool.set(sig, arr); }
      arr.push(oc);
    }
    for (let i = 0; i < newCards.length; i++) {
      const nc = newCards[i];
      const sig = (nc.dataset.mivKey || '') + '\x01' + (nc.dataset.mivInit || nc.dataset.mivMode || '');
      const arr = pool.get(sig);
      if (arr && arr.length) nc.replaceWith(arr.shift());
    }
  }
  function patchLiveAgentDom(oldEl, newEl, wantAnim, previousPlain) {
    const oldBody = directChildByClass(oldEl, 'am-body');
    const newBody = directChildByClass(newEl, 'am-body');
    if (!oldBody || !newBody || oldBody.nextElementSibling || newBody.nextElementSibling) return false;
    if (!hasOnlyElementChildren(oldEl) || !hasOnlyElementChildren(newEl)
      || !hasOnlyElementChildren(oldBody) || !hasOnlyElementChildren(newBody)) return false;

    const mergedKeep = { focus: null, scrolls: [], diffs: {}, userInputs: [] };
    syncElementAttrs(oldEl, newEl, KEEP_AM_CLASSES);

    // Reconcile pre-body direct children (.am-head / .am-stopping / .am-instr) before oldBody
    const oldPre = [];
    for (let n = oldEl.firstElementChild; n && n !== oldBody; n = n.nextElementSibling) oldPre.push(n);
    const newPre = [];
    for (let n = newEl.firstElementChild; n && n !== newBody; n = n.nextElementSibling) newPre.push(n);
    if (oldPre.length || newPre.length) {
      const oldPreIdx = indexSlotChildren(oldPre, amPreBodySlotBaseKey);
      const newPreIdx = indexSlotChildren(newPre, amPreBodySlotBaseKey);
      for (let i = 0; i < oldPreIdx.list.length; i++) {
        const entry = oldPreIdx.list[i];
        if (!newPreIdx.map.has(entry.key)) {
          collectKeepState(entry.node, mergedKeep);
          entry.node.remove();
        }
      }
      let preCursor = oldEl.firstElementChild;
      for (let i = 0; i < newPreIdx.list.length; i++) {
        const { key, node: nextPre } = newPreIdx.list[i];
        const prevPre = oldPreIdx.map.get(key);
        if (prevPre && sameDomNode(prevPre, nextPre)) {
          if (prevPre === preCursor) preCursor = preCursor.nextElementSibling;
          else oldEl.insertBefore(prevPre, preCursor);
        } else {
          if (prevPre) {
            collectKeepState(prevPre, mergedKeep);
            if (prevPre === preCursor) preCursor = preCursor.nextElementSibling;
            oldEl.insertBefore(nextPre, preCursor);
            prevPre.remove();
          } else {
            oldEl.insertBefore(nextPre, preCursor);
          }
        }
      }
    }

    // Reconcile .am-body direct children
    syncElementAttrs(oldBody, newBody, null);
    const bodyOk = reconcileChildList(oldBody, newBody, amBodySlotBaseKey, (oldChild, newChild, keepBucket) => {
      if (isAmTextContainer(oldChild) && isAmTextContainer(newChild)) {
        if (!wantAnim && oldChild.querySelector('.am-stream-fragment')) unwrapStreamFragments(oldChild);
        if (oldChild.className !== newChild.className) oldChild.className = newChild.className;
        if (newChild.hasAttribute('data-activity-phase')) {
          const ph = newChild.getAttribute('data-activity-phase');
          if (oldChild.getAttribute('data-activity-phase') !== ph) oldChild.setAttribute('data-activity-phase', ph);
        }
        if (sameDomNode(oldChild, newChild)) return true;
        preserveHydratedVisualCards(oldChild, newChild);
        return false;
      }
      if (sameDomNode(oldChild, newChild)) return true;
      if (patchAmFootInPlace(oldChild, newChild)) return true;
      if (patchSwarmCardInPlace(oldChild, newChild)) return true;
      if (patchAmProcessInPlace(oldChild, newChild, keepBucket)) return true;
      return false;
    }, mergedKeep);
    if (!bodyOk) return false;

    if ((mergedKeep.scrolls.length || Object.keys(mergedKeep.diffs).length) && MH.msg && typeof MH.msg.restoreState === 'function') {
      MH.msg.restoreState(oldEl, mergedKeep);
    }
    if (wantAnim && MH.msg && typeof MH.msg.animateStreamTail === 'function') {
      MH.msg.animateStreamTail(oldEl, previousPlain);
    }
    return true;
  }
  function reconcileBlocks(listEl, cache, list, opts) {
    const force = Boolean(opts && opts.force);
    const forceKey = opts && opts.forceKey;
    const isBackfill = Boolean(opts && opts.isBackfill);
    const reuse = Boolean(opts && opts.reuse);
    const fullKeys = opts && opts.fullKeys;
    if (!reuse && fullKeys) {
      cache.forEach((rec, k) => { if (!fullKeys.has(k)) { rec.el.remove(); cache.delete(k); } });
    }
    const freshBatch = reuse || (listEl.childElementCount === 0 && list.length > 0);
    const batchFrag = freshBatch ? document.createDocumentFragment() : null;
    let prev = null, grew = false, insertedCount = 0;
    for (const b of list) {
      let rec = cache.get(b.key);
      const stale = !rec || rec.sig !== b.sig || force === true || forceKey === b.key;
      if (stale && rec && forceKey !== b.key && selectingIn(rec.el)) ctx.deferred = true;
      else if (stale) {
        if (rec && force !== true && forceKey !== b.key && b.structSig && rec.structSig === b.structSig && b.fastPatch && b.fastPatch(rec.el)) {
          rec.sig = b.sig;
          rec.stream = b.stream || null;
          if (!grew) grew = true;
        } else {
          const wantAnim = !!(b.stream && b.stream.append && MH.msg.animateStreamTail);
          const previousText = wantAnim && rec ? rec.el.querySelector('.am-text .md') : null;
          const previousPlain = previousText ? previousText.textContent : '';
          let el = htmlToEl(b.html());
          el.dataset.block = b.key;
          enhanceMessageBlock(el, ctx && ctx.ui);
          if (rec) {
            if (canSurgicalPatchAm(rec.el, el, force) && patchLiveAgentDom(rec.el, el, wantAnim, previousPlain)) {
              el = rec.el;
            } else {
              const keep = MH.msg.captureState(rec.el);
              if (!force) preserveHydratedVisualCards(rec.el, el);
              preserveSwarmHubMarks(rec.el, el);
              if (rec.el.parentNode) rec.el.replaceWith(el);
              MH.msg.restoreState(el, keep);
              if (ctx.flip && ctx.flip.key === b.key) { const from = ctx.flip.h; ctx.flip = null; requestAnimationFrame(() => motion().height(el, from)); }
              if (wantAnim) MH.msg.animateStreamTail(el, previousPlain);
            }
          } else {
            grew = true;
            insertedCount++;
            if (ctx.painted && !freshBatch && !b.historical && !isBackfill && insertedCount <= 3) motion().enter(el);
            if (wantAnim) MH.msg.animateStreamTail(el, previousPlain);
          }
          rec = { sig: b.sig, structSig: b.structSig || '', el, stream: b.stream || null };
          cache.set(b.key, rec);
          if (!grew) grew = true;
        }
      }
      rec.hasReplyText = b.hasReplyText;
      if (b.hasInlineQuestion && (stale || freshBatch)) {
        rec.el.querySelectorAll('[data-uq-mode="rpc"]').forEach(card => {
          const info = cardContextOf(card);
          if (info) syncUserInputCard(card, info.request, info.message.engine);
        });
      }
      if (freshBatch) {
        batchFrag.appendChild(rec.el);
      } else {
        const want = prev ? prev.nextElementSibling : listEl.firstElementChild;
        if (want !== rec.el) listEl.insertBefore(rec.el, want);
      }
      prev = rec.el;
    }
    if (reuse && batchFrag) listEl.insertBefore(batchFrag, listEl.firstElementChild);
    else if (freshBatch && batchFrag) listEl.appendChild(batchFrag);
    if (MH.inlineVisuals && typeof MH.inlineVisuals.hydrate === 'function') MH.inlineVisuals.hydrate(listEl);
    let lastAm = null;
    for (let n = listEl.lastElementChild; n; n = n.previousElementSibling) {
      if (n.classList && n.classList.contains('am')) { lastAm = n; break; }
    }
    if (listEl._lastAm && listEl._lastAm !== lastAm) listEl._lastAm.classList.remove('is-last-am');
    if (lastAm && !lastAm.classList.contains('is-last-am')) lastAm.classList.add('is-last-am');
    listEl._lastAm = lastAm;
    return grew;
  }
  function patchMemberRail(s, infos, lanesActive, lanePairInfos) {
    if (!ctx || !ctx.mrail) return;
    if (!infos || infos.length < 2) {
      if (!ctx.mrail.hidden) {
        ctx.mrail.hidden = true; ctx.mrail.innerHTML = ''; ctx.railCache = '';
        if (ctx.threadEl) ctx.threadEl.classList.remove('has-mrail');
        if (MH.overview && typeof MH.overview.update === 'function') MH.overview.update(false, true);
      }
      return;
    }
    if (!ctx.ui.memberSeen) ctx.ui.memberSeen = Object.create(null);
    const seenMap = ctx.ui.memberSeen;
    const filterId = ctx.ui.memberFilter || null;
    if (filterId && !infos.some((x) => x.member.id === filterId)) ctx.ui.memberFilter = null;
    const curFilter = lanesActive ? null : (ctx.ui.memberFilter || null);
    const multiLanes = Boolean(lanesActive && infos.length >= 3);
    const chosenLanes = multiLanes ? (Array.isArray(lanePairInfos) ? lanePairInfos : resolveLanePair(infos, ctx.ui)) : [];
    const pairSlots = new Map();
    if (multiLanes) chosenLanes.forEach((x, idx) => pairSlots.set(x.member.id, idx + 1));
    if (multiLanes) {
      chosenLanes.forEach((x) => { if (x.doneKey) seenMap[x.member.id] = x.doneKey; });
    } else if (!curFilter) {
      infos.forEach((x) => { if (x.doneKey) seenMap[x.member.id] = x.doneKey; });
    } else {
      const activeInfo = infos.find((x) => x.member.id === curFilter);
      if (activeInfo && activeInfo.doneKey) seenMap[curFilter] = activeInfo.doneKey;
    }
    const wideEnough = canUseLanes(infos);
    const navState = multiLanes ? lanePairNavState(infos, chosenLanes) : null;
    const tabsRole = multiLanes ? 'group' : 'tablist';
    const tabsLabel = multiLanes ? '勾选并排显示的成员（最多 2 位）' : '成员视角切换';
    const allTitle = multiLanes ? '切回全部成员的时间流并重置并排选择' : '按时间顺序查看全部成员的完整对话';
    const glideAttrs = !multiLanes && !lanesActive
      ? ' data-glide="pill" data-glide-key="th-mr-tabs"'
      : ' data-glide="off"';
    const html = '<div class="th-mrail-in">' +
      '<div class="th-mrail-tabs' + (multiLanes ? ' is-lanes-select' : '') + '" role="' + tabsRole + '" aria-label="' + tabsLabel + '"' + glideAttrs + '>' +
        '<button class="th-mr-tab is-all' + (!curFilter && !lanesActive ? ' is-on' : '') + '" type="button"' + (multiLanes ? '' : ' role="tab" aria-selected="' + (!curFilter && !lanesActive) + '"') + ' data-action="th-member-view" data-member="__all__" title="' + allTitle + '">全部</button>' +
        (multiLanes ? '<span class="th-mr-sep" aria-hidden="true"></span>' : '') +
        infos.map((x) => {
          const id = x.member.id;
          const avKey = x.state === 'wait' ? 'wait' : x.state === 'work' ? 'work' : x.state === 'done' ? 'done' : 'idle';
          if (multiLanes) {
            const slot = pairSlots.get(id) || 0;
            const checked = slot > 0;
            const sole = checked && chosenLanes.length <= 1;
            const fresh = Boolean(!checked && x.doneKey && seenMap[id] && seenMap[id] !== x.doneKey && (x.state === 'done' || x.state === 'wait'));
            const meta = fresh && x.state === 'done' ? '刚完成' : x.label;
            const tip = x.member.name + ' · ' + meta + (sole
              ? '（当前唯一显示，点击其他成员可并排对比）'
              : checked
                ? '（当前在' + (slot === 1 ? '左' : '右') + '栏显示，点击取消勾选）'
                : '（点击勾选加入并排显示）');
            const slotLabel = checked && chosenLanes.length >= 2 ? (slot === 1 ? '左' : '右') : '';
            return '<button class="th-mr-tab is-member is-checkable is-' + x.state + (checked ? ' is-checked is-on' : '') + (sole ? ' is-sole' : '') + (fresh ? ' is-fresh' : '') + '" type="button" role="checkbox" aria-checked="' + checked + '" data-action="th-lane-toggle" data-member="' + esc(id) + '"' + (slot ? ' data-lane-slot="' + slot + '"' : '') + ' title="' + esc(tip) + '">' +
              '<span class="th-mr-chk' + (checked ? ' is-checked' : '') + '" aria-hidden="true">' + (checked ? MH.icon('check', 'th-mr-chk-ic') : '') + '</span>' +
              '<span class="th-mr-av" aria-hidden="true">' + memberAvatarHtml(x.member, 18, avKey) + '</span>' +
              '<span class="th-mr-name">' + esc(x.member.name) + '</span>' +
              '<span class="th-mr-meta">' + esc(meta) + '</span>' +
              (slotLabel ? '<span class="th-mr-slot" aria-hidden="true">' + slotLabel + '</span>' : '') +
              (fresh ? '<span class="th-mr-badge" aria-hidden="true"></span>' : '') +
            '</button>';
          }
          const on = curFilter === id;
          const fresh = Boolean(curFilter && curFilter !== id && x.doneKey && seenMap[id] && seenMap[id] !== x.doneKey && (x.state === 'done' || x.state === 'wait'));
          const meta = fresh && x.state === 'done' ? '刚完成' : x.label;
          const tip = x.member.name + ' · ' + meta + (on ? '（再次点击返回全部）' : '（点击只看 TA 的多轮对话）');
          return '<button class="th-mr-tab is-member is-' + x.state + (on ? ' is-on' : '') + (fresh ? ' is-fresh' : '') + '" type="button" role="tab" aria-selected="' + on + '" data-action="th-member-view" data-member="' + esc(id) + '" title="' + esc(tip) + '">' +
            '<span class="th-mr-av" aria-hidden="true">' + memberAvatarHtml(x.member, 18, avKey) + '</span>' +
            '<span class="th-mr-name">' + esc(x.member.name) + '</span>' +
            '<span class="th-mr-meta">' + esc(meta) + '</span>' +
            (fresh ? '<span class="th-mr-badge" aria-hidden="true"></span>' : '') +
          '</button>';
        }).join('') +
      '</div>' +
      (wideEnough
        ? '<div class="th-mrail-modes">' +
            (multiLanes && navState
              ? '<span class="th-mr-pair-idx" aria-live="polite" title="' + esc('当前并排显示 ' + navState.indexText + ' 位成员，可点左右箭头或上方勾选切换') + '">' + esc(navState.indexText) + '</span>'
              : '') +
            '<button class="th-mr-mode' + (lanesActive ? ' is-on' : '') + '" type="button" data-action="th-layout-mode" data-mode="' + (lanesActive ? 'stream' : 'lanes') + '" aria-pressed="' + lanesActive + '" title="' + (lanesActive ? '切回单栏对话流' : '将多位成员并排分栏，各自独立滚动与实时跟随') + '">' +
              MH.icon(lanesActive ? 'list' : 'columns', 'ic-xs') + '<span>' + (lanesActive ? '对话流' : '并排') + '</span>' +
            '</button>' +
          '</div>'
        : '') +
    '</div>';
    const wasHidden = ctx.mrail.hidden;
    if (wasHidden) ctx.mrail.hidden = false;
    if (ctx.threadEl) ctx.threadEl.classList.add('has-mrail');
    if (html !== ctx.railCache) {
      const prevTabs = ctx.mrail.querySelector('.th-mrail-tabs');
      const scrollLeft = prevTabs ? prevTabs.scrollLeft : 0;
      ctx.mrail.innerHTML = html;
      ctx.railCache = html;
      const nextTabs = ctx.mrail.querySelector('.th-mrail-tabs');
      if (nextTabs && scrollLeft) nextTabs.scrollLeft = scrollLeft;
      if (MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(ctx.mrail, wasHidden ? { instant: true } : undefined);
      }
    }
    if (wasHidden && MH.overview && typeof MH.overview.update === 'function') MH.overview.update(false, true);
  }
  function syncOffscreenLive() {
    if (!ctx || !ctx.liveFloat) return;
    const infos = ctx.railInfos || [];
    const inAllStream = Boolean(!ctx.lanesActive && !ctx.ui.memberFilter && ctx.scroll && !ctx.scroll.hidden);
    if (!inAllStream || infos.length < 2) {
      if (!ctx.liveFloat.hidden) { ctx.liveFloat.hidden = true; ctx.liveFloat.innerHTML = ''; ctx.floatCache = ''; }
      return;
    }
    const sr = ctx.scroll.getBoundingClientRect();
    if (!sr || sr.height < 60) return;
    const off = [];
    for (let i = 0; i < infos.length; i++) {
      const x = infos[i];
      if (x.state !== 'work' && x.state !== 'wait') continue;
      const rec = x.liveMid && ctx.cache.get(x.liveMid);
      const el = rec && rec.el;
      if (!el || !el.isConnected) {
        if (x.liveMid) off.push({ info: x, dir: 'up' });
        continue;
      }
      const focusEl = liveFocusTarget(el, x.state);
      const r = focusEl.getBoundingClientRect();
      if (r.bottom <= sr.top + 36) off.push({ info: x, dir: 'up' });
      // A tall reply can intersect the viewport while its active tail is still below the visible fold.
      else if (r.top >= sr.bottom - 36 || r.bottom > sr.bottom + 24) off.push({ info: x, dir: 'down' });
    }
    if (!off.length) {
      if (!ctx.liveFloat.hidden) { ctx.liveFloat.hidden = true; ctx.liveFloat.innerHTML = ''; ctx.floatCache = ''; }
      return;
    }
    off.sort((a, b) => (b.info.state === 'wait') - (a.info.state === 'wait'));
    const html = '<div class="th-lf-row">' + off.slice(0, 2).map(({ info, dir }) => {
      const tileHtml = info.member && info.member.engine && typeof MH.tile === 'function' ? MH.tile(info.member.engine, 16) : '';
      return '<div class="th-lf-pill is-' + info.state + '">' +
        '<button class="th-lf-jump" type="button" data-action="th-jump-mid" data-mid="' + esc(info.liveMid) + '" title="' + esc('点击定位查看 ' + info.member.name + ' 的实时进展') + '">' +
          '<span class="th-lf-ic' + (tileHtml ? ' has-tile' : '') + '" aria-hidden="true">' +
            tileHtml +
            '<span class="th-lf-dot" aria-hidden="true"></span>' +
          '</span>' +
          '<span class="th-lf-name">' + esc(info.member.name) + '</span>' +
          '<span class="th-lf-meta">' + esc(info.label) + '</span>' +
          '<span class="th-lf-dir" aria-hidden="true">' + MH.icon(dir === 'up' ? 'arrow-up' : 'arrow-down', 'ic-xs') + '</span>' +
        '</button>' +
        '<button class="th-lf-focus" type="button" data-action="th-member-view" data-member="' + esc(info.member.id) + '" title="' + esc('专注查看 ' + info.member.name + ' 的多轮对话') + '">专注</button>' +
      '</div>';
    }).join('') + '</div>';
    ctx.liveFloat.style.top = (ctx.scroll.offsetTop + 10) + 'px';
    if (ctx.liveFloat.hidden) ctx.liveFloat.hidden = false;
    if (html !== ctx.floatCache) {
      ctx.liveFloat.innerHTML = html;
      ctx.floatCache = html;
    }
  }
  function scheduleOffscreenLive(immediate) {
    if (!ctx) return;
    if (ctx.floatRaf || (!immediate && ctx.floatTimer)) return;
    const owner = ctx;
    const now = Date.now();
    const elapsed = now - (owner.lastFloatAt || 0);
    if (!immediate && elapsed < 180) {
      owner.floatTimer = setTimeout(() => {
        if (ctx !== owner) return;
        owner.floatTimer = 0;
        scheduleOffscreenLive(true);
      }, 180 - elapsed);
      return;
    }
    if (owner.floatTimer) { clearTimeout(owner.floatTimer); owner.floatTimer = 0; }
    owner.floatRaf = requestAnimationFrame(() => {
      if (ctx !== owner) return;
      owner.floatRaf = 0;
      owner.lastFloatAt = Date.now();
      syncOffscreenLive();
    });
  }
  function createLaneDom(memberId) {
    const el = document.createElement('section');
    el.className = 'th-lane';
    el.dataset.laneMember = memberId;
    el.innerHTML = '<header class="th-lane-head"></header><div class="th-lane-scroll"><div class="th-lane-list th-list" aria-label="成员独立对话"></div><div class="th-lane-empty" hidden></div></div>';
    const headEl = el.querySelector('.th-lane-head');
    const scrollEl = el.querySelector('.th-lane-scroll');
    const listEl = el.querySelector('.th-lane-list');
    const emptyEl = el.querySelector('.th-lane-empty');
    const lane = { memberId, el, headEl, scrollEl, listEl, emptyEl, cache: new Map(), follow: true, holdHistory: false, headSig: '', userScrollUntil: 0, offInput: null };
    const offInput = bindUserInputEvents(listEl);
    if (offInput) lane.offInput = offInput;
    const onIntent = (ev) => {
      lane.userScrollUntil = Date.now() + 700;
      if (ev.type === 'wheel' && ev.deltaY < 0 && scrollEl.scrollHeight > scrollEl.clientHeight + 1) {
        lane.holdHistory = true; lane.follow = false;
      }
    };
    scrollEl.addEventListener('wheel', onIntent, { passive: true });
    scrollEl.addEventListener('touchmove', onIntent, { passive: true });
    scrollEl.addEventListener('pointerdown', onIntent, { passive: true });
    scrollEl.addEventListener('scroll', () => {
      const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
      const near = dist < 80;
      if (Date.now() < lane.userScrollUntil) lane.holdHistory = !near;
      lane.follow = !lane.holdHistory && near;
    }, { passive: true });
    return lane;
  }
  function destroyLane(lane) {
    if (!lane) return;
    if (lane.offInput) { try { lane.offInput(); } catch (_) {} lane.offInput = null; }
    if (lane.el && lane.el.parentNode) lane.el.remove();
    lane.cache.clear();
    lane._quickSig = '';
    lane._lastMsgRefs = null;
  }
  function laneUiQuickSig(ui) {
    if (!ui) return '';
    let out = '';
    for (const k in ui) {
      if (k === 'memberSeen' || !Object.prototype.hasOwnProperty.call(ui, k)) continue;
      const v = ui[k];
      out += k + '=' + (Array.isArray(v) ? v.join(',') : String(v)) + '\x1f';
    }
    return out;
  }
  function buildLaneSharedEnvSig(s, sp, allMessages, activeDock, ui) {
    const gc = s.groupChat;
    const gcSig = gc ? (gc.roundId || '') + ':' + (gc.status || '') + ':' + (Array.isArray(gc.pending) ? gc.pending.map((p) => (p.memberId || '') + ':' + (p.kind || '') + ':' + (p.fromMemberName || '')).join(',') : '') : '';
    const dockSig = activeDock && activeDock.session && activeDock.message && activeDock.request
      ? activeDock.session.id + ':' + activeDock.message.id + ':' + activeDock.request.id + ':' + activeDock.request.status + ':' + (activeDock.request.mode || '')
      : '';
    const swarmSig = MH.swarm && typeof MH.swarm.sig === 'function' ? MH.swarm.sig(s.id) : '';
    const sids = [s.id];
    if (s.groupLanes && typeof s.groupLanes === 'object') {
      const lvals = Object.values(s.groupLanes);
      for (let i = 0; i < lvals.length; i++) {
        if (typeof lvals[i] === 'string' && lvals[i] && !sids.includes(lvals[i])) sids.push(lvals[i]);
      }
    }
    let taskSig = '';
    if (typeof M.sessionTasks === 'function') {
      const seenT = new Set();
      for (let i = 0; i < sids.length; i++) {
        const ts = M.sessionTasks(sids[i]) || [];
        for (let j = 0; j < ts.length; j++) {
          const t = ts[j];
          if (!t || seenT.has(t.id)) continue;
          seenT.add(t.id);
          let qLive = '';
          if (t.status === 'queued') {
            const liveAg = liveAgentForQueuedTask(s, t);
            qLive = (liveAg ? (liveAg.id || '') + '/' + (liveAg.turnId || '') : '') + '/' + (queuedActionBusy.get(t.id) || '');
          }
          taskSig += t.id + ':' + (t.status || '') + ':' + (t.executionPhase || '') + ':' + (t.queueRank ?? '') + ':' +
            (t.error || '') + ':' + (t.pausedReason || '') + ':' + (t.resumedBy || '') + ':' + (t.revertedAt || '') + ':' +
            (t.finishedAt || '') + ':' + (t.steerDelivery && t.steerDelivery.state || '') + ':' +
            (t.queueReason && t.queueReason.code || '') + ':' + qLive + ';';
        }
      }
    }
    let wfSig = '';
    if (typeof M.sessionWorkflows === 'function') {
      const wfs = M.sessionWorkflows(s.id) || [];
      for (let i = 0; i < wfs.length; i++) {
        const w = wfs[i];
        if (!w) continue;
        wfSig += w.id + ':' + (w.rev ?? '') + ':' + (w.status || '') + ':' + (w.currentStep ?? '');
        const steps = w.steps || [];
        for (let j = 0; j < steps.length; j++) wfSig += ',' + ((steps[j] && steps[j].status) || '');
        wfSig += ';';
      }
    }
    let childSig = '';
    if (M.children instanceof Map && M.children.size) {
      for (const c of M.children.values()) {
        if (c && !c.groupLane) childSig += c.id + ':' + (c.rev || '') + ':' + (c.busy ? 1 : 0) + ',';
      }
    }
    let invSig = '';
    if (s.managedInvocations && typeof s.managedInvocations === 'object') {
      const recs = Object.values(s.managedInvocations);
      for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        if (r) invSig += (r.id || '') + ':' + (r.state || '') + ':' + (r.children ? r.children.length : 0) + ',';
      }
    }
    let steerSig = '';
    for (let i = 0; i < allMessages.length; i++) {
      const m = allMessages[i];
      if (m && m.steer) steerSig += m.id + ':' + (m.steerReplyChars ?? '') + ':' + (m.text ? m.text.length : 0) + ',';
    }
    const today = MH.msg && typeof MH.msg.dayKey === 'function' ? MH.msg.dayKey(new Date().toISOString()) : '';
    return [
      ctx && ctx.painted ? 1 : 0,
      s.id || '', s.project || '', s.stopState || '', s.spaceId || '',
      sp ? (sp.revision ?? '') + ':' + (sp.members ? sp.members.length : 0) : '',
      M.noModelCalls ? 1 : 0, today,
      gcSig, dockSig, laneUiQuickSig(ui), swarmSig, taskSig, wfSig, childSig, invSig, steerSig
    ].join('\x1e');
  }
  function computeLaneQuickCheck(s, sp, allMessages, memberId, sharedEnvSig, prevRefs) {
    const filtered = filterMessagesForMember(s, sp, allMessages, memberId);
    const nextRefs = new Map();
    let allSameRef = Boolean(prevRefs);
    let agentCount = 0;
    let msgSig = '';
    const hasTurnStat = Boolean(MH.panel && typeof MH.panel.turnStat === 'function');
    const hasCanRevert = Boolean(MH.panel && typeof MH.panel.canRevert === 'function');
    for (let i = 0; i < filtered.length; i++) {
      const m = filtered[i];
      if (!m) continue;
      if (m.role === 'agent') {
        agentCount++;
        if (m.id) nextRefs.set(m.id, m);
        const same = Boolean(prevRefs && m.id && prevRefs.get(m.id) === m);
        if (!same) allSameRef = false;
        const ex = m.execution;
        const items = ex && ex.items;
        const iLen = items ? items.length : 0;
        const lastIt = iLen ? items[iLen - 1] : null;
        const isLiveMsg = m.status === 'streaming' || m.status === 'stopping';
        const ts = !isLiveMsg && hasTurnStat ? MH.panel.turnStat(s.id, m.id) : null;
        const rev = ts && hasCanRevert && MH.panel.canRevert(s.id, m.id) ? 1 : 0;
        msgSig += (m.id || '') + ':' + (same ? 'S' : 'N') + ':' + (m.status || '') + ':' +
          (m.text ? m.text.length : 0) + ':' + (m.finalText ? m.finalText.length : 0) + ':' + (m.error || '') + ':' +
          iLen + ':' + (lastIt ? (lastIt.id || '') + '/' + (lastIt.status || '') + '/' + (lastIt.output ? lastIt.output.length : 0) + '/' + (lastIt.progress ? lastIt.progress.length : 0) : '') + ':' +
          (ex && ex.thoughts ? ex.thoughts.length : 0) + ':' + (ex && ex.activity ? ex.activity.length : 0) + ':' +
          (m.usage && m.usage.totalTokens != null ? m.usage.totalTokens : '') + ':' +
          (m.approvals ? m.approvals.length : 0) + ':' + (m.userInputs ? m.userInputs.length : 0) + ':' +
          (m.interactionRequests ? m.interactionRequests.length : 0) + ':' +
          (ts ? ts.files + '/' + ts.adds + '/' + ts.dels + '/' + rev : '') + '\n';
      } else {
        msgSig += (m.id || '') + ':' + (m.role || '') + ':' + (m.kind || '') + ':' + (m.text ? m.text.length : 0) + ':' +
          (m.waitingForTurn ? 1 : 0) + ':' + (m.submissionPending ? 1 : 0) + ':' + (m.submissionError || '') + ':' +
          (m.executionPhase || '') + ':' + ((m.queueReason && m.queueReason.code) || '') + ':' +
          (m.attachments ? m.attachments.length : 0) + '\n';
      }
    }
    if (prevRefs && prevRefs.size !== agentCount) allSameRef = false;
    return {
      quickSig: sharedEnvSig + '\x1e' + filtered.length + '\x1e' + msgSig,
      allSameRef,
      nextRefs
    };
  }
  function syncLaneNavButton(btn, enabled, count, hasWork, hasWait, label) {
    if (!btn) return;
    btn.hidden = false;
    btn.disabled = !enabled;
    btn.setAttribute('aria-disabled', String(!enabled));
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
    btn.classList.toggle('is-disabled', !enabled);
    btn.classList.toggle('has-work', Boolean(enabled && hasWork));
    btn.classList.toggle('has-wait', Boolean(enabled && hasWait));
    const metaEl = btn.querySelector('.th-lanes-nav-meta');
    if (metaEl) {
      const txt = enabled && count > 0 ? '+' + count : '';
      if (metaEl.textContent !== txt) metaEl.textContent = txt;
      metaEl.hidden = !txt;
    }
  }
  function patchLanes(s, infos, lanePairInfos, allMessages, activeDock, force, forceKey) {
    if (!ctx || !ctx.lanes) return;
    const gridEl = ctx.lanesGrid || ctx.lanes;
    const chosen = Array.isArray(lanePairInfos) ? lanePairInfos : resolveLanePair(infos, ctx.ui);
    const chosenIds = new Set(chosen.map((x) => x.member.id));
    const hadExistingLanes = ctx.laneMap.size > 0;
    ctx.laneMap.forEach((lane, id) => {
      if (!chosenIds.has(id)) { destroyLane(lane); ctx.laneMap.delete(id); }
    });
    const cols = Math.max(1, Math.min(LANES_MAX_VISIBLE, chosen.length));
    gridEl.style.setProperty('--th-lane-cols', String(cols));
    ctx.lanes.style.setProperty('--th-lane-cols', String(cols));
    ctx.lanes.classList.toggle('is-single-lane', chosen.length === 1);
    const hasNav = infos.length >= 3;
    ctx.lanes.classList.toggle('has-nav', hasNav);
    if (hasNav) {
      const nav = lanePairNavState(infos, chosen);
      const prevLabel = nav.canPrev && nav.prevTarget
        ? '上一位成员：' + nav.prevTarget.member.name + '（当前 ' + nav.indexText + '）'
        : '已是首位成员（当前 ' + nav.indexText + '）';
      const nextLabel = nav.canNext && nav.nextTarget
        ? '下一位成员：' + nav.nextTarget.member.name + '（当前 ' + nav.indexText + '）'
        : '已是末位成员（当前 ' + nav.indexText + '）';
      syncLaneNavButton(ctx.lanesPrev, nav.canPrev, nav.leftHidden.length, nav.leftHasWork, nav.leftHasWait, prevLabel);
      syncLaneNavButton(ctx.lanesNext, nav.canNext, nav.rightHidden.length, nav.rightHasWork, nav.rightHasWait, nextLabel);
    } else {
      if (ctx.lanesPrev) ctx.lanesPrev.hidden = true;
      if (ctx.lanesNext) ctx.lanesNext.hidden = true;
    }
    const spForLanes = teamSpaceOf(s);
    const sharedLaneEnvSig = (!force && !forceKey) ? buildLaneSharedEnvSig(s, spForLanes, allMessages, activeDock, ctx.ui) : '';
    let prevNode = null;
    for (const info of chosen) {
      const id = info.member.id;
      let lane = ctx.laneMap.get(id);
      const isNew = !lane;
      if (!lane) {
        lane = createLaneDom(id);
        if (hadExistingLanes && !ctx.laneSwapDir) {
          lane.el.classList.add('is-entering');
          lane.el.addEventListener('animationend', () => lane.el.classList.remove('is-entering'), { once: true });
        }
        ctx.laneMap.set(id, lane);
      }
      const want = prevNode ? prevNode.nextElementSibling : gridEl.firstElementChild;
      if (want !== lane.el) gridEl.insertBefore(lane.el, want);
      prevNode = lane.el;
      const avKey = info.state === 'wait' ? 'wait' : info.state === 'work' ? 'work' : info.state === 'done' ? 'done' : 'idle';
      const headSig = info.member.name + '|' + info.state + '|' + info.label + '|' + info.count;
      if (lane.headSig !== headSig) {
        lane.headSig = headSig;
        lane.el.classList.toggle('is-work', info.state === 'work');
        lane.el.classList.toggle('is-wait', info.state === 'wait');
        lane.headEl.innerHTML =
          '<span class="th-lane-who">' + memberAvatarHtml(info.member, 22, avKey) +
            '<b class="th-lane-name">' + esc(info.member.name) + '</b>' +
            '<span class="th-lane-st is-' + info.state + '">' + esc(info.label) + '</span>' +
          '</span>' +
          '<button class="th-lane-expand" type="button" data-action="th-member-view" data-member="' + esc(id) + '" title="全宽专注查看该成员">' +
            MH.icon('expand', 'ic-xs') + '<span>专注</span>' +
          '</button>';
      }
      const quick = (!force && !forceKey)
        ? computeLaneQuickCheck(s, spForLanes, allMessages, id, sharedLaneEnvSig, lane._lastMsgRefs)
        : null;
      if (quick && !isNew && lane._wasPainted && quick.allSameRef && lane._quickSig === quick.quickSig) {
        continue;
      }
      const laneBlocks = blocks(s, ctx.ui, allMessages, activeDock, id);
      const fullKeys = new Set(laneBlocks.map((b) => b.key));
      const grew = reconcileBlocks(lane.listEl, lane.cache, laneBlocks, { force, forceKey, fullKeys });
      if (!laneBlocks.length) {
        lane.emptyEl.hidden = false;
        lane.emptyEl.textContent = info.member.name + ' 在此对话中还没有发言';
      } else {
        lane.emptyEl.hidden = true;
      }
      const savedQuick = quick || computeLaneQuickCheck(s, spForLanes, allMessages, id, buildLaneSharedEnvSig(s, spForLanes, allMessages, activeDock, ctx.ui), null);
      lane._quickSig = savedQuick.quickSig;
      lane._lastMsgRefs = savedQuick.nextRefs;
      lane._wasPainted = Boolean(ctx && ctx.painted);
      if ((isNew || grew) && !forceKey && lane.follow) {
        lane.scrollEl.scrollTop = lane.scrollEl.scrollHeight;
      }
    }
  }
  /** force=true 全量重绘；forceKey 只重绘对应的块（展开/收起时用）；isBackfill 为前文历史分帧回填 */
  function patch(force, forceKey, isBackfill) {
    if (!ctx) return;
    const s = M.session(ctx.id);
    if (!s) return;
    const plan = isBackfill && ctx.backfillPlan;
    const reuse = plan && plan.session === s && plan.rev === s.rev && !ctx.forceAll && !ctx.lanesActive && !ctx.ui.memberFilter;
    if (!reuse) syncHistoryComposer(s);
    if (s._summary) {
      const load = typeof M.sessionLoadState === 'function' ? M.sessionLoadState(s.id) : {};
      const isErr = Boolean(load.error);
      const isStalled = Boolean(load.stalled && !isErr);
      const isIdleSummary = !load.loading && !isErr;
      const isCalmLoading = !isErr && !isStalled && !isIdleSummary;
      ctx.empty.hidden = false;
      ctx.empty.dataset.summary = '1';
      if (isErr) ctx.empty.dataset.error = '1'; else delete ctx.empty.dataset.error;
      if (isStalled) ctx.empty.dataset.stalled = '1'; else delete ctx.empty.dataset.stalled;
      if (isCalmLoading) ctx.empty.dataset.loading = '1'; else delete ctx.empty.dataset.loading;
      let summaryHtml;
      if (isErr) {
        summaryHtml = '<div class="th-summary-state is-error">' +
          MH.icon('alert-circle') +
          '<b>读取会话失败，请重试</b>' +
          '<span>历史记录尚未载入，可重新读取。</span>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-action="th-session-load-retry">重新读取</button>' +
          '</div>';
      } else if (isStalled || isIdleSummary) {
        summaryHtml = '<div class="th-summary-state is-stalled">' +
          '<div class="th-skel is-quiet" aria-hidden="true">' +
          '<div class="th-skel-user"><span class="th-skel-bar" style="width:32%"></span></div>' +
          '<div class="th-skel-agent"><span class="th-skel-av"></span><div class="th-skel-lines">' +
          '<span class="th-skel-bar" style="width:68%"></span><span class="th-skel-bar" style="width:48%"></span>' +
          '</div></div></div>' +
          '<div class="th-summary-foot">' +
          '<b>' + (isStalled ? '读取会话较慢，可重试' : '历史记录尚未载入') + '</b>' +
          '<span>' + (isStalled ? '当前会话内容较大，仍在等待本机服务返回历史记录。' : '点击下方按钮重新加载完整对话。') + '</span>' +
          '<button class="btn btn-ghost btn-sm" type="button" data-action="th-session-load-retry">重新读取</button>' +
          '</div></div>';
      } else {
        summaryHtml = '<div class="th-skel-wrap" role="status" aria-live="polite">' +
          '<div class="th-skel" aria-hidden="true">' +
          '<div class="th-skel-user"><span class="th-skel-bar" style="width:34%"></span></div>' +
          '<div class="th-skel-agent"><span class="th-skel-av"></span><div class="th-skel-lines">' +
          '<span class="th-skel-bar" style="width:76%"></span>' +
          '<span class="th-skel-bar" style="width:92%"></span>' +
          '<span class="th-skel-bar" style="width:56%"></span>' +
          '</div></div>' +
          '<div class="th-skel-agent"><span class="th-skel-av"></span><div class="th-skel-lines">' +
          '<span class="th-skel-bar" style="width:64%"></span>' +
          '<span class="th-skel-bar" style="width:44%"></span>' +
          '</div></div></div>' +
          '<div class="th-skel-note"><span class="spinner spinner-xs" aria-hidden="true"></span><span>正在加载历史记录…</span></div>' +
          '</div>';
      }
      if (ctx.empty._summaryHtml !== summaryHtml) {
        ctx.empty.innerHTML = summaryHtml;
        ctx.empty._summaryHtml = summaryHtml;
      }
      const head = headHtml(s); if (head !== ctx.headCache) { ctx.head.innerHTML = head; ctx.headCache = head; }
      return;
    }
    if (ctx.empty.dataset.summary) { delete ctx.empty.dataset.summary; delete ctx.empty.dataset.error; delete ctx.empty.dataset.stalled; delete ctx.empty.dataset.loading; ctx.empty._summaryHtml = ''; ctx.empty.innerHTML = EMPTY_HTML; }
    const scroll = ctx.scroll;
    const follow = followsLatest(ctx);
    const anchor = !follow && !ctx.lanesActive ? captureThreadAnchor(ctx) : null;
    let fullList, activeDock, promotedState, messages, railInfos = ctx.railInfos || [], lanesActive = false, activeFilter = null;
    if (reuse) fullList = plan.rows;
    else {
      messages = threadMessages(s);
      activeDock = ctx.dock ? activeDockedQuestion(s, messages) : null;
      // Capture the next RPC before rebuilding the message that contains its
      // inline card. Its draft is independent of the previous docked question.
      if (activeDock && !activeDock.request.mode && activeDock.request.id !== ctx.dockActive?.request.id) {
        const inline = findMountedUserInputCard(s.id, s.id + ':' + activeDock.request.id);
        if (inline && !inline.closest('[hidden]')) promotedState = MH.msg.captureState(inline);
      }
      railInfos = teamThreadMembers(s, messages);
      ctx.railInfos = railInfos;
      if (ctx.ui.memberFilter && !railInfos.some((x) => x.member.id === ctx.ui.memberFilter)) ctx.ui.memberFilter = null;
      lanesActive = Boolean(ctx.ui.layoutMode === 'lanes' && !ctx.ui.memberFilter && canUseLanes(railInfos));
      activeFilter = lanesActive ? null : (ctx.ui.memberFilter || null);
      const prevLanesActive = Boolean(ctx.lanesActive);
      ctx.lanesActive = lanesActive;
      const lanePairInfos = lanesActive ? resolveLanePair(railInfos, ctx.ui) : [];
      patchMemberRail(s, railInfos, lanesActive, lanePairInfos);
      if (ctx.threadEl) {
        ctx.threadEl.classList.toggle('is-lanes', lanesActive);
        ctx.threadEl.classList.toggle('is-member-focus', Boolean(activeFilter));
      }
      if (prevLanesActive !== lanesActive && MH.overview && typeof MH.overview.update === 'function') MH.overview.update(true);
      if (ctx.lanes && ctx.lanes.hidden !== !lanesActive) ctx.lanes.hidden = !lanesActive;
      if (ctx.scroll && ctx.scroll.hidden !== lanesActive) ctx.scroll.hidden = lanesActive;
      if (lanesActive) {
        setLatestVisible(false);
        patchLanes(s, railInfos, lanePairInfos, messages, activeDock, force, forceKey);
        fullList = [];
      } else {
        if (ctx.laneMap && ctx.laneMap.size) {
          ctx.laneMap.forEach((lane) => destroyLane(lane));
          ctx.laneMap.clear();
        }
        if (ctx.historyStart == null || follow && !ctx.historyExpanded && !selectingIn(ctx.list) &&
            scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90) ctx.historyStart = Math.max(0, messages.length - HISTORY_BATCH);
        fullList = blocks(s, ctx.ui, messages, activeDock, activeFilter);
      }
    }
    let grew = false;
    if (!lanesActive) {
      if (!ctx.painted && ctx.coldDefer && !activeFilter && fullList.length > COLD_TAIL_BLOCKS + 4) {
        ctx.backfillEnd = fullList.length - COLD_TAIL_BLOCKS;
        ctx.coldDefer = false;
      } else if (force === true || forceKey === 'history:earlier' || activeFilter) {
        ctx.backfillEnd = 0;
      }
      const startIdx = ctx.backfillEnd > 0 && ctx.backfillEnd < fullList.length ? ctx.backfillEnd : 0;
      ctx.backfillEnd = startIdx;
      // Keep one plan only while prepending untouched history. A normal patch
      // always replaces it, including updates from other parts of the model.
      ctx.backfillPlan = startIdx ? { session: s, rev: s.rev, rows: fullList, end: startIdx } : null;
      const list = reuse ? fullList.slice(startIdx, plan.end) : startIdx > 0 ? fullList.slice(startIdx) : fullList;
      const fullKeys = reuse ? null : new Set(fullList.map((b) => b.key));
      grew = reconcileBlocks(ctx.list, ctx.cache, list, { force, forceKey, isBackfill, reuse, fullKeys });
      if (reuse) {
        if (follow) scroll.scrollTop = scroll.scrollHeight;
        else restoreThreadAnchor(ctx, anchor);
        return;
      }
      // 没有消息但已经有团队记录（例如团队暂停在第一个要跑的步骤之前）：不能显示“写下要做的事”，否则用户会重复派发
      const wfOnly = !fullList.length && !activeFilter ? M.sessionWorkflows(s.id).slice(-1)[0] : null;
      if (activeFilter && !fullList.length) {
        const focusedInfo = railInfos.find((x) => x.member.id === activeFilter);
        const fName = focusedInfo ? focusedInfo.member.name : '该成员';
        const fSig = 'mf:' + activeFilter + ':' + fName;
        if (ctx.empty.dataset.sig !== fSig) {
          ctx.empty.dataset.sig = fSig;
          ctx.empty.innerHTML = MH.icon('message') + '<b>' + esc(fName) + ' 还没有参与此对话</b><span>点击上方「全部」查看完整团队对话，或在下方直接发消息给 ' + esc(fName) + '。</span>';
          ctx.empty.classList.add('is-team');
        }
      } else if (wfOnly) {
        const prog = M.workflowProgress(s);
        const state = wfOnly.status === 'paused' ? '团队已暂停在第 ' + (M.focusStep(wfOnly) + 1) + ' 步「' + esc(M.stepLabel(wfOnly.steps[M.focusStep(wfOnly)])) + '」，还没有产出内容。点下方「继续」开始。'
          : wfOnly.status === 'idle' ? '团队已创建，还没开始。'
          : wfOnly.status === 'cancelled' ? '团队任务已取消，没有产出内容。可以在下面重新发起。'
          : prog ? '团队正在第 ' + (prog.index + 1) + ' 步准备中…' : '';
        const sig = [wfOnly.id, wfOnly.status, wfOnly.currentStep, (wfOnly.goal || '').length, state].join('|');
        if (ctx.empty.dataset.sig !== sig) {
          ctx.empty.dataset.sig = sig;
          ctx.empty.innerHTML = '<div class="th-empty-team">' + MH.msg.goalHtml(wfOnly, null) + (state ? '<p class="th-empty-note">' + state + '</p>' : '') + '</div>';
          ctx.empty.classList.add('is-team');
        }
      } else if (ctx.empty.classList.contains('is-team')) {
        ctx.empty.classList.remove('is-team'); delete ctx.empty.dataset.sig;
        ctx.empty.innerHTML = EMPTY_HTML;
      }
      const hideEmpty = fullList.length > 0;
      if (ctx.empty.hidden !== hideEmpty) ctx.empty.hidden = hideEmpty;
    }
    // 标题栏与状态条
    const status = M.sessionStatus(s);
    const head = headHtml(s, status);
    const headChanged = head !== ctx.headCache;
    if (headChanged) { ctx.head.innerHTML = head; ctx.headCache = head; }
    const bar = statusHtml(s, status, messages, activeDock);
    const barKey = bar ? bar.replace(/(data-th-clock data-live-since="\d+">)[^<]*(<\/span>)/g, '$1$2') : '';
    if (barKey !== ctx.barCache) {
      // 状态条只在种类或非时钟文本变化时重写 DOM；计时数字交由全局 refreshElapsedClock 就地更新
      const kind = (/^<div class="([^"]*)"/.exec(bar) || [])[1] || '';
      ctx.bar.innerHTML = bar; ctx.barCache = barKey; ctx.bar.hidden = !bar;
      if (bar.includes('data-live-since=') && MH.msg.scheduleElapsedClock) MH.msg.scheduleElapsedClock();
      if (bar && kind === ctx.barKind && ctx.bar.firstElementChild) ctx.bar.firstElementChild.style.animation = 'none';
      ctx.barKind = kind;
    }
    if (ctx.dock) patchDock(s, activeDock, promotedState);
    ctx.questionVoices?.forEach((voice, card) => {
      if (!card.isConnected || card.closest('[hidden]')) releaseQuestionVoice(card);
    });
    ctx.painted = true;
    ctx.relSig = threadRelevantSig(s.id);
    announce(s, status);
    let jumpedToMessage = false;
    if (ctx.pendingJump && !ctx.mounting) {
      const jump = ctx.pendingJump;
      if (focusMessage(jump.id)) {
        ctx.pendingJump = null;
        ctx.pendingScrollMemo = null;
        jumpedToMessage = true;
      } else if (Date.now() > jump.expiresAt || !Object.keys(s.groupLanes || {}).length) {
        ctx.pendingJump = null;
      }
    }
    if (!lanesActive) {
      if (jumpedToMessage) {
        if (ctx.syncEdge) ctx.syncEdge(scroll.scrollTop);
      } else if (ctx.pendingScrollMemo != null) {
        const savedTop = ctx.pendingScrollMemo;
        ctx.pendingScrollMemo = null;
        scroll.scrollTop = savedTop;
        const dist = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight;
        ctx.follow = dist < 80;
        if (!ctx.follow && dist >= LATEST_SHOW_DIST) setLatestVisible(true);
      } else {
        if (grew && !forceKey) {
          if (follow || ctx.stick && !ctx.holdHistory) scroll.scrollTop = scroll.scrollHeight;
          else if (!isBackfill && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight >= LATEST_SHOW_DIST) setLatestVisible(true);
        }
        if (!follow) restoreThreadAnchor(ctx, anchor);
      }
      if (ctx.backfillEnd > 0 && !ctx.backfillRaf) scheduleBackfill(ctx);
      if (ctx.syncEdge) ctx.syncEdge(scroll.scrollTop);
    }
    patchOutline(s, messages, lanesActive);
    scheduleOffscreenLive(force === true);
    // 看到了就标为已读
    const last = M.lastAgent(s);
    if (!document.hidden && last && last.status === 'completed') M.markSeen(s.id);
    if (headChanged || force) MH.tabs.render();
  }
  /** 读屏：消息流不再整段朗读，只在状态变化时播报一句 */
  const SAY = { done: '已完成回复', waiting: '在等你审批', failed: '运行失败', interrupted: '已中断', paused: '团队任务已暂停' };
  function announce(s, st) {
    const key = st.key + ':' + (st.kind || '');
    if (ctx.lastKey && key !== ctx.lastKey && SAY[st.key] && ctx.live) {
      const last = M.lastAgent(s);
      ctx.live.textContent = (last ? MH.engineName(last.engine) + ' ' : '') + (st.kind === 'userInput' ? '在等你回答' : st.kind === 'interaction' ? st.label || '在等你确认工具请求' : SAY[st.key]);
    }
    ctx.lastKey = key;
  }
  let rafQueued = false, streamThrottleTimer = 0, lastPatchAt = 0, typingDeferred = false;
  function typingInProgress() {
    return typeof MH !== 'undefined' && MH && typeof MH.typingActive === 'function' &&
      MH.typingActive() && typeof MH.afterTyping === 'function';
  }
  function deferThreadPatch() {
    if (typingDeferred || !ctx) return;
    const owner = ctx;
    typingDeferred = true;
    MH.afterTyping(() => {
      if (ctx !== owner) return;
      typingDeferred = false;
      if (!rafQueued) flushScheduledPatch();
    });
  }
  function flushScheduledPatch() {
    rafQueued = true;
    requestAnimationFrame(() => {
      rafQueued = false;
      lastPatchAt = Date.now();
      const all = !!(ctx && ctx.forceAll);
      // 目录、设置可能在排帧后才到达。输入时只更新急需的差异，保留全量重绘标记。
      if (all && typingInProgress()) {
        deferThreadPatch();
        patch(false);
        return;
      }
      if (ctx) ctx.forceAll = false;
      patch(all);
    });
  }
  function hasFirstReplyText(session) {
    const messages = session.messages || [];
    // A sibling may already be streaming when this member receives its first text.
    for (let i = messages.length - 1, start = Math.max(0, messages.length - HISTORY_BATCH); i >= start; i--) {
      const m = messages[i];
      if (m.role !== 'agent' || !m.text) continue;
      const previous = ctx.cache.get(m.id);
      if ((previous || m.status === 'streaming') && !previous?.hasReplyText) return true;
    }
    return false;
  }
  function schedule(updated) {
    if (ctx) ctx.backfillPlan = null;
    if (rafQueued) return;
    const s = ctx && M.session(ctx.id);
    const urgentStop = !!(s && (s.stopState === 'stopping' || (typeof M.stoppingInFlight === 'function' && M.stoppingInFlight(s.id))));
    const hydratedNow = Boolean(ctx && ctx.summaryPending && s && !s._summary);
    const urgent = !!(urgentStop || hydratedNow || (updated && updated.urgent === true));
    // 键入/IME 组合期间让位主线程，停顿后单帧合并补绘，消除长对话与蜂群并发时的打字卡顿
    if (!urgent && typingInProgress() && !(ctx?.forceAll && s && (firstApproval(s) || firstUserInput(s) || firstInteraction(s)))) {
      if (streamThrottleTimer) { clearTimeout(streamThrottleTimer); streamThrottleTimer = 0; }
      deferThreadPatch();
      return;
    }
    const elapsed = Date.now() - lastPatchAt;
    const live = !!(s && s.busy);
    if (live && !ctx.forceAll && !urgent && elapsed < 64 && !(updated === s && hasFirstReplyText(s))) {
      if (!streamThrottleTimer) {
        streamThrottleTimer = setTimeout(() => { streamThrottleTimer = 0; if (!rafQueued) schedule(); }, 64 - elapsed);
      }
      return;
    }
    if (streamThrottleTimer) { clearTimeout(streamThrottleTimer); streamThrottleTimer = 0; }
    flushScheduledPatch();
  }

  /** 重绘一个块；toggleKey 为展开/收起的那一项：块高度弹到新高度，箭头转过去，展开的内容轻轻落下 */
  function rerenderBlockOf(el, toggleKey) {
    const blockEl = el.closest('[data-block]');
    if (!blockEl || !ctx) return;
    const key = blockEl.dataset.block;
    const laneEl = el.closest('.th-lane');
    const lane = laneEl && ctx.laneMap ? ctx.laneMap.get(laneEl.dataset.laneMember) : null;
    const h0 = blockEl.getBoundingClientRect().height;
    const sc = lane ? lane.scrollEl : ctx.scroll;
    const top = sc.scrollTop;
    patch(false, key);
    sc.scrollTop = top;
    const rec = lane ? lane.cache.get(key) : ctx.cache.get(key);
    if (!rec || !toggleKey) return;
    // 同一个 key 可能同时挂在开关按钮和内容容器上（团队步骤的指令、交接卡片）：箭头和内容分别找
    const holders = Array.from(rec.el.querySelectorAll('[data-key="' + CSS.escape(toggleKey) + '"]'));
    let hasGridFoldAnim = false;
    holders.forEach((h) => {
      const fb = h.querySelector(':scope > .am-fold-body.is-opening, :scope > .am-fold-body.is-closing');
      if (fb) {
        hasGridFoldAnim = true;
        if (fb.classList.contains('is-opening') && !fb.dataset.settleBound) {
          fb.dataset.settleBound = '1';
          const settle = () => { fb.classList.add('is-settled'); };
          fb.addEventListener('animationend', settle, { once: true });
          setTimeout(settle, 520);
        }
      }
    });
    // 若折叠块自身已在跑 CSS grid-template-rows 展开/收起动画，不再叠加 WAAPI height 裁切，避免半展开时量到中间高度切掉底部按钮
    if (!hasGridFoldAnim) motion().height(rec.el, h0);
    if (!holders.length) return;
    const open = holders.some((h) => h.classList.contains('is-open')) || !!ctx.ui[toggleKey];
    let chev = null, body = null;
    holders.forEach((h) => {
      chev = chev || h.querySelector(':scope > button .pr-chev, :scope > .pr-chev, :scope .relay-toggle > .pr-chev');
      body = body || h.querySelector(':scope > .pr-detail, :scope > .am-thought-body, :scope > .am-plan-list, :scope > .pr-list-wrap, :scope > .step-text, :scope > .relay-text');
    });
    motion().turn(chev, open ? 0 : 90, open ? 90 : 0);
    if (open) motion().reveal(body);
  }

  /* ================= 动作 ================= */
  const A = MH.actions;
  /** 模式 / 成员筛选 / 轮播翻页的轻盈 GPU 过渡（仅在显式用户切换时触发，流式 SSE 更新绝不重播） */
  function triggerStageSwap(el, kind) {
    if (!el || (MH.motion && MH.motion.reduced && MH.motion.reduced())) return;
    const flip = el.dataset.swapFlip === 'a' ? 'b' : 'a';
    el.dataset.swapFlip = flip;
    el.dataset.swapKind = kind || 'fade';
    el.classList.remove('th-stage-swap', 'th-stage-swap-a', 'th-stage-swap-b');
    el.classList.add('th-stage-swap', 'th-stage-swap-' + flip);
  }
  function setMemberView(memberId) {
    if (!ctx) return;
    const prevFilter = ctx.ui.memberFilter || null;
    const prevLanes = Boolean(ctx.lanesActive);
    const railTabs = ctx.mrail && ctx.mrail.querySelector('.th-mrail-tabs');
    if (railTabs && !prevLanes && MH.motion && typeof MH.motion.captureGlide === 'function') {
      MH.motion.captureGlide(railTabs);
    }
    const want = !memberId || memberId === '__all__' ? null : String(memberId);
    if (!want) {
      ctx.ui.memberFilter = null;
      ctx.ui.layoutMode = 'stream';
      ctx.ui.lanePair = null;
      ctx.ui.laneSingleIntent = false;
    } else if (ctx.ui.memberFilter === want && !ctx.lanesActive) {
      ctx.ui.memberFilter = null;
      ctx.ui.layoutMode = 'stream';
    } else {
      ctx.ui.memberFilter = want;
      ctx.ui.layoutMode = 'stream';
    }
    const nextFilter = ctx.ui.memberFilter || null;
    const changed = prevFilter !== nextFilter || prevLanes;
    const infos = ctx.railInfos || [];
    const order = ['__all__'].concat(infos.map((x) => x.member && x.member.id).filter(Boolean));
    const prevIdx = order.indexOf(prevFilter || '__all__');
    const nextIdx = order.indexOf(nextFilter || '__all__');
    const dir = !prevLanes && prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx ? (nextIdx > prevIdx ? 1 : -1) : 0;
    ctx.holdHistory = false; ctx.follow = true; ctx.stick = false;
    patch(false);
    if (ctx.mrail && MH.motion && typeof MH.motion.syncGliders === 'function') {
      MH.motion.syncGliders(ctx.mrail);
    }
    if (changed && ctx.scroll && ctx.scroll.firstElementChild) {
      if (MH.motion && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(ctx.scroll.firstElementChild, dir);
      else triggerStageSwap(ctx.scroll.firstElementChild, 'fade');
    }
    if (ctx.scroll) ctx.scroll.scrollTop = ctx.scroll.scrollHeight;
    setLatestVisible(false);
    syncOffscreenLive();
  }
  function toggleLaneMember(memberId) {
    if (!ctx || !memberId) return false;
    const s = M.session(ctx.id);
    if (!s) return false;
    const infos = ctx.railInfos && ctx.railInfos.length ? ctx.railInfos : teamThreadMembers(s, threadMessages(s));
    if (!ctx.lanesActive || infos.length < 3) {
      setMemberView(memberId);
      return true;
    }
    const changed = toggleLaneMemberInUi(infos, ctx.ui, memberId);
    if (changed) patch(false);
    return changed;
  }
  function stepLanePair(dir) {
    if (!ctx || !ctx.lanesActive) return false;
    const s = M.session(ctx.id);
    if (!s) return false;
    const infos = ctx.railInfos && ctx.railInfos.length ? ctx.railInfos : teamThreadMembers(s, threadMessages(s));
    const stepDir = dir > 0 ? 1 : -1;
    const changed = stepLanePairInUi(infos, ctx.ui, stepDir);
    if (changed) {
      ctx.laneSwapDir = stepDir;
      try { patch(false); } finally { ctx.laneSwapDir = 0; }
      triggerStageSwap(ctx.lanesGrid, stepDir > 0 ? 'step-next' : 'step-prev');
    }
    return changed;
  }
  function jumpToMember(memberId) {
    if (!ctx || !memberId) return false;
    const s = M.session(ctx.id);
    if (!s) return false;
    const infos = ctx.railInfos && ctx.railInfos.length ? ctx.railInfos : teamThreadMembers(s, threadMessages(s));
    const info = infos.find((x) => x.member.id === memberId);
    if (ctx.lanesActive) {
      let lane = ctx.laneMap.get(memberId);
      if (!lane && info && infos.length >= 3) {
        if (toggleLaneMemberInUi(infos, ctx.ui, memberId)) patch(false);
        lane = ctx.laneMap.get(memberId);
      }
      if (lane) {
        lane.holdHistory = false; lane.follow = true;
        lane.scrollEl.scrollTo({ top: lane.scrollEl.scrollHeight, behavior: smooth() });
        lane.el.classList.remove('is-jump'); void lane.el.offsetWidth; lane.el.classList.add('is-jump');
        setTimeout(() => lane.el.classList.remove('is-jump'), 1200);
        return true;
      }
      setMemberView(memberId);
      return true;
    }
    if (ctx.ui.memberFilter && ctx.ui.memberFilter !== memberId) {
      setMemberView(memberId);
      return true;
    }
    if (info && info.liveMid && revealReply(info.liveMid, info.state === 'work' || info.state === 'wait')) return true;
    setMemberView(memberId);
    return true;
  }
  MH.thread = { jumpToMember, setMemberView, toggleLaneMember, stepLanePair, resolveLanePair, lanePairNavState, stepLanePairInUi, toggleLaneMemberInUi, defaultLanePairIds };
  A['th-member-view'] = function (el) {
    if (!ctx || !el) return;
    setMemberView(el.dataset.member || '__all__');
  };
  A['th-lane-toggle'] = function (el) {
    if (!ctx || !el || !el.dataset.member) return;
    toggleLaneMember(el.dataset.member);
  };
  A['th-lanes-step'] = function (el) {
    if (!ctx || !el) return;
    const dir = parseInt(el.dataset.dir, 10) || 0;
    if (dir) stepLanePair(dir);
  };
  A['th-layout-mode'] = function (el) {
    if (!ctx || !el) return;
    const prevLanes = Boolean(ctx.lanesActive);
    const prevFilter = ctx.ui.memberFilter || null;
    const want = el.dataset.mode === 'lanes' ? 'lanes' : 'stream';
    const prevFocus = ctx.ui.memberFilter || null;
    ctx.ui.layoutMode = want;
    if (want === 'lanes') {
      ctx.ui.memberFilter = null;
      const infos = ctx.railInfos || [];
      if (prevFocus && infos.length >= 3) {
        const cur = Array.isArray(ctx.ui.lanePair) ? ctx.ui.lanePair : [];
        if (!cur.includes(prevFocus)) {
          const idx = infos.findIndex((x) => x.member.id === prevFocus);
          if (idx >= 0) {
            const start = idx >= infos.length - 1 ? infos.length - 2 : idx;
            ctx.ui.lanePair = [infos[start].member.id, infos[start + 1].member.id];
            ctx.ui.laneSingleIntent = false;
          }
        }
      }
    }
    patch(false);
    if (Boolean(ctx.lanesActive) !== prevLanes || (ctx.ui.memberFilter || null) !== prevFilter) {
      const swapTarget = ctx.lanesActive ? ctx.lanesGrid : (ctx.scroll && ctx.scroll.firstElementChild);
      if (swapTarget) {
        if (MH.motion && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(swapTarget, 0);
        else triggerStageSwap(swapTarget, 'fade');
      }
    }
  };
  A['th-jump-mid'] = function (el) {
    if (!ctx || !el || !el.dataset.mid) return;
    revealReply(el.dataset.mid, true);
  };
  A['th-session-load-retry'] = function () {
    if (!ctx || typeof M.hydrateSession !== 'function') return;
    armSummaryStallTimer(ctx);
    M.hydrateSession(ctx.id, { force: true, retry: true }).catch(() => {});
  };
  A['th-tail-load-full'] = function () {
    if (!ctx || typeof M.hydrateSession !== 'function') return;
    M.hydrateSession(ctx.id, { full: true, retry: true }).catch(() => {});
  };
  A['th-native-notice-view'] = function () {
    // Reading a historical disclosure is an explicit departure from live-follow.
    if (ctx) { ctx.holdHistory = true; ctx.follow = false; ctx.stick = false; }
  };
  A['th-load-earlier'] = function () {
    if (!ctx) return;
    const scroll = ctx.scroll, viewport = scroll.getBoundingClientRect();
    const anchor = Array.from(ctx.list.children).find((el) => {
      if (el.dataset.block === 'history:earlier') return false;
      const rect = el.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
    const anchorKey = anchor && anchor.dataset.block;
    const anchorTop = anchor && anchor.getBoundingClientRect().top;
    const top = scroll.scrollTop;
    ctx.historyStart = Math.max(0, ctx.historyStart - HISTORY_BATCH);
    ctx.historyExpanded = true;
    patch(false, 'history:earlier');
    // Older pending cards may precede the inserted history. Total height growth
    // does not tell us whether anything was inserted above the visible message.
    const restored = anchorKey && ctx.cache.get(anchorKey);
    if (restored) scroll.scrollTop += restored.el.getBoundingClientRect().top - anchorTop;
    else scroll.scrollTop = top;
  };
  A['th-toggle'] = function (el) {
    if (!ctx) return;
    const key = el.dataset.key;
    const holder = el.closest('[data-key="' + CSS.escape(key) + '"]') || el;
    const cur = holder.classList.contains('is-open') || el.getAttribute('aria-expanded') === 'true';
    const message = el.closest('[data-file-owner]');
    const owner = message && message.dataset.fileOwner;
    if (owner && owner !== ctx.id) {
      if (MH.panel && typeof MH.panel.toggleMessage === 'function' && MH.panel.toggleMessage(owner, key, !cur) !== false) return;
      MH.toast('成员详情尚未就绪，请重新打开'); return;
    }
    ctx.ui[key] = !cur;
    rerenderBlockOf(el, key);
  };
  A['th-approve'] = function (el) {
    if (!ctx) return;
    const blockEl = el.closest('[data-block]');
    // 审批处理后整块会重绘（卡片收成一行），记下原高度让它平滑收起
    if (blockEl) ctx.flip = { key: blockEl.dataset.block, h: blockEl.getBoundingClientRect().height };
    const card = el.closest('.ap-card');
    MH.$$('button', card).forEach((b) => { b.disabled = true; });
    el.innerHTML = '<span class="spinner spinner-sm"></span>' + MH.esc(el.textContent);
    const said = { reject: '已拒绝', cancel: '已取消审批', allow_session: '已按原生选项允许', allow_once: '已允许这一次' };
    const curSess = M.session(ctx.id);
    const apMsg = curSess && (curSess.messages || []).find((m) => (m.approvals || []).some((a) => a && a.id === el.dataset.approval));
    const apSid = (apMsg && apMsg.laneSessionId) || ctx.id;
    const response = el.dataset.nativeOption != null
      ? MH.api.post('/api/sessions/' + encodeURIComponent(apSid) + '/approvals/' + encodeURIComponent(el.dataset.approval), { optionId: el.dataset.nativeOption })
      : M.respond(apSid, el.dataset.approval, el.dataset.decision);
    response
      .then(() => MH.toast(said[el.dataset.decision] || '已处理', { icon: 'check-circle' }))
      .catch((err) => { if (ctx) ctx.flip = null; MH.toast(err.message); MH.$$('button', card).forEach((b) => { b.disabled = false; }); });
  };
  const userInputInFlight = new Set();
  const interactionInFlight = new Set();
  // Only the visible, non-secret answer owns a microphone. Keep already
  // recognized text when navigating away, and invalidate late transcripts.
  function releaseQuestionVoice(card) {
    const voice = ctx?.questionVoices?.get(card);
    if (!voice) return;
    ctx.questionVoices.delete(card);
    voice.commitDraft();
    voice.destroy();
  }
  function syncQuestionVoice(card) {
    if (!ctx || !MH.voiceInput?.mount) return;
    const field = card.querySelector('[data-uq-question].is-active');
    const slotEl = field?.querySelector('[data-uq-voice]');
    const input = slotEl && field.querySelector('.uq-free[type="text"]');
    const current = ctx.questionVoices?.get(card);
    if (!input || card.classList.contains('is-collapsed') || card.classList.contains('is-collapsing')) {
      releaseQuestionVoice(card);
      return;
    }
    if (current?.getInput() === input) return;
    releaseQuestionVoice(card);
    const voice = MH.voiceInput.mount({
      slotEl, input, barHostEl: field, shortcutRequiresFocus: true,
      captureRestore() {
        const selected = field.querySelector('input[type="radio"]:checked');
        const skipped = field.dataset.uqSkipped;
        return () => {
          if (selected) selected.checked = true;
          if (skipped) field.dataset.uqSkipped = skipped;
          const info = cardContextOf(input);
          if (info) syncUserInputCard(card, info.request, info.message.engine);
        };
      },
      isDisabled: () => input.disabled || card.dataset.uqUnavailable === 'true' || card.getAttribute('aria-busy') === 'true'
    });
    (ctx.questionVoices ||= new Map()).set(card, voice);
  }
  function findUserInputRequest(sid, id) {
    const s = M.session(sid);
    if (!s) return null;
    if (id.startsWith('codex-ask:')) {
      const current = codexReplyFor(s);
      return current?.request.id === id ? current : null;
    }
    const message = (s.messages || []).find((m) => (m.userInputs || []).some((x) => x.id === id));
    if (message) return { session: s, message, request: message.userInputs.find((x) => x.id === id) };
    if (ctx && ctx.dockActive && ctx.dockActive.session && ctx.dockActive.session.id === sid && ctx.dockActive.request && ctx.dockActive.request.id === id) {
      return ctx.dockActive;
    }
    const irMsg = threadMessages(s).find((m) => (m.interactionRequests || []).some((x) => x.id === id));
    if (irMsg && MH.msg && typeof MH.msg.questionnaireFromInteraction === 'function') {
      const originReq = irMsg.interactionRequests.find((x) => x.id === id);
      const qReq = MH.msg.questionnaireFromInteraction(originReq);
      if (qReq) return { session: s, message: irMsg, request: qReq, interaction: originReq };
    }
    const reply = replyQuestionFor(s);
    if (reply && reply.request.id === id) return reply;
    return null;
  }
  function findMountedUserInputCard(sid, key) {
    if (!ctx || ctx.id !== sid) return null;
    const sel = '[data-uq-card="' + CSS.escape(key) + '"]';
    return (ctx.dock && typeof ctx.dock.querySelector === 'function' && ctx.dock.querySelector(sel))
      || (ctx.lanes && !ctx.lanes.hidden && typeof ctx.lanes.querySelector === 'function' && ctx.lanes.querySelector(sel))
      || (ctx.list && typeof ctx.list.querySelector === 'function' && ctx.list.querySelector(sel))
      || null;
  }
  // 「回到最新」浮标迟滞阈值： genuinely 向上翻阅 ≥220px 才出现，<140px 即刻隐藏，避免微滚时挡住底部正文
  const LATEST_SHOW_DIST = 220, LATEST_HIDE_DIST = 140;
  function setLatestVisible(show) {
    const el = ctx && ctx.latest;
    if (!el) return;
    if (el._mhLeaveTimer) { clearTimeout(el._mhLeaveTimer); el._mhLeaveTimer = 0; }
    if (show) {
      if (el.classList) el.classList.remove('is-leaving');
      el.hidden = false;
      return;
    }
    if (el.hidden) return;
    const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
    if (reduced || !el.classList) {
      if (el.classList) el.classList.remove('is-leaving');
      el.hidden = true;
      return;
    }
    el.classList.add('is-leaving');
    el._mhLeaveTimer = setTimeout(() => {
      el._mhLeaveTimer = 0;
      el.classList.remove('is-leaving');
      el.hidden = true;
    }, 160);
  }
  function setUserInputCardCollapsed(card, wantCollapsed, animate) {
    if (!card || !card.classList) return;
    if (card._mhUqAnim) { try { card._mhUqAnim.cancel(); } catch (_) {} card._mhUqAnim = null; }
    if (card._mhUqPartAnims) { card._mhUqPartAnims.forEach((a) => { try { a.cancel(); } catch (_) {} }); card._mhUqPartAnims = null; }
    const reduced = !!(MH.motion && MH.motion.reduced && MH.motion.reduced());
    const canAnim = animate !== false && !reduced && card.isConnected && typeof card.animate === 'function' && typeof card.getBoundingClientRect === 'function';
    const isCollapsed = card.classList.contains('is-collapsed');
    if (wantCollapsed === isCollapsed && !card.classList.contains('is-collapsing')) return;
    if (!canAnim) {
      card.classList.remove('is-collapsing');
      card.classList.toggle('is-collapsed', wantCollapsed);
      return;
    }
    const parts = [card.querySelector('.uq-body'), card.querySelector('.uq-foot')].filter(Boolean);
    if (wantCollapsed) {
      const startH = card.getBoundingClientRect().height;
      card.classList.add('is-collapsed');
      const endH = card.getBoundingClientRect().height;
      card.classList.remove('is-collapsed');
      if (startH <= endH + 1) { card.classList.add('is-collapsed'); return; }
      card.classList.add('is-collapsing');
      card.style.overflow = 'hidden';
      const anim = card.animate([{ height: startH + 'px' }, { height: endH + 'px' }], { duration: 205, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' });
      card._mhUqAnim = anim;
      card._mhUqPartAnims = parts.map((p) => p.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(-5px)' }], { duration: 150, easing: 'cubic-bezier(0.4, 0, 1, 1)' }));
      anim.onfinish = () => {
        if (card._mhUqAnim !== anim) return;
        card._mhUqAnim = null; card._mhUqPartAnims = null;
        card.style.overflow = '';
        card.classList.remove('is-collapsing');
        card.classList.add('is-collapsed');
      };
      anim.oncancel = () => {
        if (card._mhUqAnim !== anim) return;
        card._mhUqAnim = null; card._mhUqPartAnims = null;
        card.style.overflow = '';
        card.classList.remove('is-collapsing');
      };
      return;
    }
    const startH = card.getBoundingClientRect().height;
    card.classList.remove('is-collapsed', 'is-collapsing');
    const endH = card.getBoundingClientRect().height;
    if (endH <= startH + 1) return;
    card.style.overflow = 'hidden';
    const anim = card.animate([{ height: startH + 'px' }, { height: endH + 'px' }], { duration: 250, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
    card._mhUqAnim = anim;
    card._mhUqPartAnims = parts.map((p) => p.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }));
    const done = () => {
      if (card._mhUqAnim !== anim) return;
      card._mhUqAnim = null; card._mhUqPartAnims = null;
      card.style.overflow = '';
    };
    anim.onfinish = done;
    anim.oncancel = done;
  }
  function syncUserInputCard(card, req, engine) {
    if (!card || !req || !Array.isArray(req.questions) || !req.questions.length) return;
    const total = req.questions.length;
    const rawStep = card.dataset && card.dataset.uqStep != null ? Number(card.dataset.uqStep) : 0;
    const step = Math.max(0, Math.min(total - 1, Number.isFinite(rawStep) ? rawStep : 0));
    if (card.dataset) card.dataset.uqStep = String(step);
    const activeQ = req.questions[step] || {};
    const isLast = step >= total - 1;
    if (typeof card.querySelectorAll === 'function') {
      Array.from(card.querySelectorAll('[data-uq-question]')).forEach((fs, qi) => {
        if (fs && fs.classList) fs.classList.toggle('is-active', qi === step);
        if (fs && typeof fs.querySelectorAll === 'function') {
          Array.from(fs.querySelectorAll('.uq-option')).forEach((opt) => {
            const inp = opt.querySelector('input');
            if (opt.classList) opt.classList.toggle('is-selected', Boolean(inp && inp.checked));
          });
          const otherRow = fs.querySelector('.uq-other-row');
          const free = fs.querySelector('.uq-free');
          if (otherRow && otherRow.classList) otherRow.classList.toggle('is-selected', Boolean(free && free.value.trim()));
        }
      });
    }
    if (typeof card.querySelector !== 'function') return;
    syncQuestionVoice(card);
    const titleEl = card.querySelector('[data-uq-head-title]');
    if (titleEl) {
      const rawTitle = activeQ.question || activeQ.header || (MH.engineName(engine) + ' 请你补充信息');
      if (MH.msg && typeof MH.msg.escInlineCode === 'function') titleEl.innerHTML = MH.msg.escInlineCode(rawTitle);
      else titleEl.textContent = rawTitle;
    }
    const metaEl = card.querySelector('[data-uq-head-meta]');
    if (metaEl) {
      const hdr = activeQ.header && activeQ.header !== activeQ.question ? activeQ.header : '';
      metaEl.innerHTML = (hdr ? '<span class="uq-head-chip">' + esc(hdr) + '</span>' : '') +
        (activeQ.multiSelect === true ? '<span class="uq-head-chip is-multi">可多选</span>' : '') +
        '<span class="uq-head-engine">' + esc(req.replyLabel || MH.engineName(engine)) + (!req.replyLabel && req.isBlocking === false ? ' · 可随时回答' : '') + '</span>';
    }
    const pagerEl = card.querySelector('[data-uq-pager]');
    if (pagerEl) pagerEl.textContent = (step + 1) + '/' + total;
    const prevBtn = card.querySelector('[data-action="th-uq-prev"]');
    const unavailable = card.getAttribute('aria-busy') === 'true' || card.dataset.uqUnavailable === 'true';
    if (prevBtn) prevBtn.disabled = unavailable || step <= 0;
    const nextNav = card.querySelector('.uq-nav [data-action="th-uq-next"]');
    if (nextNav) nextNav.disabled = unavailable || isLast;
    const contBtn = card.querySelector('.uq-continue-btn');
    if (contBtn) contBtn.hidden = isLast;
    const subBtn = card.querySelector('.uq-submit-btn');
    if (subBtn) subBtn.hidden = !isLast;
    const skipBtn = card.querySelector('.uq-skip-btn');
    if (skipBtn && total > 1) skipBtn.textContent = req.mode === 'reply' || activeQ.optional ? '跳过本题' : '跳过整组';
    const hintEl = card.querySelector('[data-uq-hint]');
    if (hintEl) {
      const opts = Array.isArray(activeQ.options) ? activeQ.options.length : 0;
      const maxNum = opts + ((!opts || activeQ.isOther) ? 1 : 0);
      hintEl.textContent = (maxNum > 1 ? '按 1–' + Math.min(9, maxNum) + ' 选择 · ' : '') + 'Enter ' + (isLast ? '提交' : '下一题');
    }
    const collapseBtn = card.querySelector('[data-action="th-uq-collapse"]');
    if (collapseBtn && card.classList) {
      const collapsed = card.classList.contains('is-collapsed') || card.classList.contains('is-collapsing');
      collapseBtn.setAttribute('aria-expanded', String(!collapsed));
      collapseBtn.setAttribute('aria-label', collapsed ? '展开问答卡' : '折叠问答卡');
      if (typeof collapseBtn.querySelector === 'function' && !collapseBtn.querySelector('.uq-collapse-chev')) {
        collapseBtn.innerHTML = MH.icon('chevron-down', 'ic-xs uq-collapse-chev');
      }
    }
  }
  function patchDock(s, active, promotedState) {
    if (!ctx || !ctx.dock) return;
    if (!active && !ctx.dockCache) { ctx.dockActive = null; return; }
    if (active && ctx.dockActive && ctx.dockCache
      && ctx.dockActive.session.id === active.session.id
      && ctx.dockActive.message.id === active.message.id
      && ctx.dockActive.request === active.request
      && ctx.dockReqStatus === active.request.status
      && ctx.dockReqQLen === (active.request.questions ? active.request.questions.length : 0)) {
      ctx.dockActive = active;
      return;
    }
    const sig = active ? JSON.stringify([
      active.session.id, active.message.id, active.request.id, active.request.status, active.request.mode || 'rpc', active.request.replyLabel,
      (active.request.questions || []).map((q) => [q.id, q.question, q.header || '', !!q.multiSelect, !!q.isOther, !!q.isSecret, (q.options || []).map((o) => [o.label, o.description || ''])])
    ]) : '';
    if (sig === ctx.dockCache) {
      ctx.dockActive = active;
      ctx.dockReqStatus = active ? active.request.status : '';
      ctx.dockReqQLen = active && active.request.questions ? active.request.questions.length : 0;
      return;
    }
    const prevKeep = promotedState || (active && ctx.dockActive?.request.id === active.request.id ? MH.msg.captureState(ctx.dock) : null);
    ctx.dockCache = sig;
    ctx.dockActive = active;
    ctx.dockReqStatus = active ? active.request.status : '';
    ctx.dockReqQLen = active && active.request.questions ? active.request.questions.length : 0;
    if (!active) {
      ctx.dock.innerHTML = '';
      ctx.dock.hidden = true;
      return;
    }
    ctx.dock.innerHTML = MH.msg.userInputCard(active.request, active.message, active.session, { docked: true });
    ctx.dock.hidden = false;
    if (prevKeep) MH.msg.restoreState(ctx.dock, prevKeep);
    const card = ctx.dock.querySelector('[data-uq-card]');
    if (card) syncUserInputCard(card, active.request, active.message.engine);
  }
  function cardContextOf(el) {
    const card = el && el.closest ? el.closest('[data-uq-card]') : null;
    if (!card || !ctx || ctx.id !== card.dataset.sid) return null;
    const found = findUserInputRequest(card.dataset.sid, card.dataset.request);
    return found ? { card, ...found } : null;
  }
  function syncIrCardVisuals(card) {
    if (!card || typeof card.querySelectorAll !== 'function') return;
    card.querySelectorAll('.ir-choice-opt').forEach((opt) => {
      const inp = opt.querySelector && opt.querySelector('input');
      if (opt.classList) opt.classList.toggle('is-selected', Boolean(inp && inp.checked));
    });
    card.querySelectorAll('.ir-other-row').forEach((row) => {
      const inp = row.querySelector && row.querySelector('.uq-free');
      if (row.classList) row.classList.toggle('is-selected', Boolean(inp && inp.value.trim()));
    });
  }
  function clearIrError(card) {
    if (!card || typeof card.querySelector !== 'function') return;
    const err = card.querySelector('[data-ir-error]');
    if (err) { err.textContent = ''; err.hidden = true; }
  }
  function bindUserInputEvents(root) {
    if (!root || typeof root.addEventListener !== 'function') return;
    let toggleOffRadio = null;
    const onPointerDown = (e) => {
      toggleOffRadio = null;
      const opt = e.target && e.target.closest ? e.target.closest('.ir-card .ir-choice-opt.is-toggleable') : null;
      if (!opt) return;
      const inp = opt.querySelector('input[type="radio"]');
      if (inp && inp.checked && !inp.disabled) toggleOffRadio = inp;
    };
    const onClick = (e) => {
      if (!toggleOffRadio) return;
      const opt = e.target && e.target.closest ? e.target.closest('.ir-card .ir-choice-opt.is-toggleable') : null;
      const targetRadio = toggleOffRadio;
      toggleOffRadio = null;
      if (!opt || !opt.contains(targetRadio)) return;
      e.preventDefault();
      targetRadio.checked = false;
      const card = opt.closest('.ir-card');
      const key = targetRadio.dataset && targetRadio.dataset.irRadio;
      if (card && key) {
        const hidden = card.querySelector('[data-ir-field="' + CSS.escape(key) + '"]');
        if (hidden) hidden.value = '';
        syncIrCardVisuals(card);
        clearIrError(card);
      }
    };
    const onChange = (e) => {
      const inp = e.target;
      if (!inp || (inp.tagName !== 'INPUT' && inp.tagName !== 'SELECT')) return;
      const irCard = inp.closest && inp.closest('.ir-card');
      if (irCard) {
        if (inp.dataset && inp.dataset.irRadio) {
          const key = inp.dataset.irRadio;
          const hidden = irCard.querySelector('[data-ir-field="' + CSS.escape(key) + '"]');
          if (hidden) hidden.value = inp.checked ? inp.value : '';
          if (inp.checked) {
            const other = irCard.querySelector('[data-ir-other-for="' + CSS.escape(key) + '"]');
            if (other) other.value = '';
          }
          syncIrCardVisuals(irCard);
          clearIrError(irCard);
          return;
        }
        if (inp.dataset && inp.dataset.irChoice) {
          syncIrCardVisuals(irCard);
          clearIrError(irCard);
          return;
        }
        clearIrError(irCard);
        return;
      }
      if (inp.tagName !== 'INPUT') return;
      const info = cardContextOf(inp);
      if (!info) return;
      const fs = inp.closest('[data-uq-question]');
      if (fs && fs.dataset) delete fs.dataset.uqSkipped;
      if (inp.type === 'radio' && inp.checked && fs) {
        ctx.questionVoices?.get(info.card)?.commitDraft();
        const free = fs.querySelector('.uq-free');
        if (free) free.value = '';
      }
      const err = info.card.querySelector('.uq-error');
      if (err) { err.textContent = ''; err.hidden = true; }
      syncUserInputCard(info.card, info.request, info.message.engine);
    };
    const onInput = (e) => {
      const inp = e.target;
      const irCard = inp && inp.closest && inp.closest('.ir-card');
      if (irCard) {
        if (inp.dataset && inp.dataset.irOtherFor) {
          const targetKey = inp.dataset.irOtherFor;
          if (inp.value.trim() && inp.dataset.irOtherMulti !== 'true') {
            irCard.querySelectorAll('[data-ir-radio="' + CSS.escape(targetKey) + '"]:checked').forEach((r) => { r.checked = false; });
            const hidden = irCard.querySelector('[data-ir-field="' + CSS.escape(targetKey) + '"]');
            if (hidden) hidden.value = '';
          }
          syncIrCardVisuals(irCard);
        }
        clearIrError(irCard);
        return;
      }
      if (!inp || !inp.classList || !inp.classList.contains('uq-free')) return;
      const info = cardContextOf(inp);
      if (!info) return;
      const fs = inp.closest('[data-uq-question]');
      if (fs && fs.dataset) delete fs.dataset.uqSkipped;
      if (inp.value.trim() && fs && fs.dataset.uqMulti !== 'true') {
        fs.querySelectorAll('input[type="radio"]:checked').forEach((r) => { r.checked = false; });
      }
      const err = info.card.querySelector('.uq-error');
      if (err) { err.textContent = ''; err.hidden = true; }
      syncUserInputCard(info.card, info.request, info.message.engine);
    };
    const onKeyDown = (e) => {
      if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      const info = cardContextOf(e.target);
      if (!info || info.card.getAttribute('aria-busy') === 'true') return;
      const total = (info.request.questions || []).length;
      const step = Math.max(0, Math.min(total - 1, Number(info.card.dataset.uqStep) || 0));
      const inFree = Boolean(e.target && e.target.classList && e.target.classList.contains('uq-free'));
      if (e.key === 'Enter' && !e.shiftKey) {
        if (e.target && e.target.tagName === 'BUTTON') return;
        e.preventDefault();
        if (step < total - 1) {
          info.card.dataset.uqStep = String(step + 1);
          syncUserInputCard(info.card, info.request, info.message.engine);
        } else {
          const sub = info.card.querySelector('[data-action="th-user-input-submit"]');
          if (sub && !sub.disabled) A['th-user-input-submit'](sub);
        }
        return;
      }
      if (inFree) return;
      if (e.key === 'ArrowLeft' && step > 0) {
        e.preventDefault();
        info.card.dataset.uqStep = String(step - 1);
        syncUserInputCard(info.card, info.request, info.message.engine);
      } else if (e.key === 'ArrowRight' && step < total - 1) {
        e.preventDefault();
        info.card.dataset.uqStep = String(step + 1);
        syncUserInputCard(info.card, info.request, info.message.engine);
      } else if (/^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const fs = info.card.querySelector('[data-uq-question].is-active');
        if (!fs) return;
        const opts = Array.from(fs.querySelectorAll('.uq-option input'));
        if (idx < opts.length) {
          e.preventDefault();
          const target = opts[idx];
          if (target.type === 'checkbox') target.checked = !target.checked;
          else target.checked = true;
          onChange({ target });
        } else if (idx === opts.length) {
          const free = fs.querySelector('.uq-free');
          if (free) { e.preventDefault(); free.focus(); }
        }
      }
    };
    root.addEventListener('pointerdown', onPointerDown);
    root.addEventListener('click', onClick);
    root.addEventListener('change', onChange);
    root.addEventListener('input', onInput);
    root.addEventListener('keydown', onKeyDown);
    return () => {
      root.removeEventListener('pointerdown', onPointerDown);
      root.removeEventListener('click', onClick);
      root.removeEventListener('change', onChange);
      root.removeEventListener('input', onInput);
      root.removeEventListener('keydown', onKeyDown);
    };
  }
  A['th-uq-prev'] = function (el) {
    const info = cardContextOf(el);
    if (!info) return;
    const step = Number(info.card.dataset.uqStep) || 0;
    if (step <= 0) return;
    info.card.dataset.uqStep = String(step - 1);
    syncUserInputCard(info.card, info.request, info.message.engine);
  };
  A['th-uq-next'] = function (el) {
    const info = cardContextOf(el);
    if (!info) return;
    const total = (info.request.questions || []).length;
    const step = Number(info.card.dataset.uqStep) || 0;
    if (step >= total - 1) return;
    info.card.dataset.uqStep = String(step + 1);
    setUserInputCardCollapsed(info.card, false);
    const err = info.card.querySelector('.uq-error');
    if (err) { err.textContent = ''; err.hidden = true; }
    syncUserInputCard(info.card, info.request, info.message.engine);
  };
  A['th-uq-skip'] = function (el) {
    const info = cardContextOf(el);
    if (!info || info.card.getAttribute('aria-busy') === 'true' || info.card.dataset.uqUnavailable === 'true') return;
    const total = (info.request.questions || []).length;
    const step = Math.max(0, Math.min(total - 1, Number(info.card.dataset.uqStep) || 0));
    const q = info.request.questions[step];
    // Native RPCs require a complete set of answers. Skipping must never
    // send a selection, a draft, or a fabricated answer on the user's behalf.
    if (total === 1 || !(info.request.mode === 'reply' || q?.optional)) return A['th-uq-close'](el);
    ctx.questionVoices?.get(info.card)?.commitDraft();
    const fs = q && info.card.querySelector('[data-uq-question="' + CSS.escape(String(q.id)) + '"]');
    if (!fs) return;
    fs.dataset.uqSkipped = 'true';
    fs.querySelectorAll('input:checked').forEach((inp) => { inp.checked = false; });
    const free = fs.querySelector('.uq-free');
    if (free) free.value = '';
    if (step < total - 1) {
      info.card.dataset.uqStep = String(step + 1);
    } else if (!info.card.querySelector('input:checked') && !Array.from(info.card.querySelectorAll('.uq-free')).some(input => input.value.trim())) {
      return A['th-uq-close'](el);
    }
    syncUserInputCard(info.card, info.request, info.message.engine);
    if (step === total - 1) info.card.querySelector('[data-uq-hint]').textContent = '已跳过本题，可提交其余回答';
  };
  A['th-uq-collapse'] = function (el) {
    const info = cardContextOf(el);
    if (!info || !info.card.classList) return;
    const wantCollapsed = !info.card.classList.contains('is-collapsed') && !info.card.classList.contains('is-collapsing');
    setUserInputCardCollapsed(info.card, wantCollapsed);
    syncUserInputCard(info.card, info.request, info.message.engine);
  };
  function errorIn(card, text) {
    const error = card?.querySelector('.uq-error');
    if (!error) return;
    error.textContent = text;
    error.hidden = !text;
    if (text && (card.classList?.contains('is-collapsed') || card.classList?.contains('is-collapsing'))) {
      MH.toast(text);
    }
  }
  async function refreshStaleQuestion(sid, currentCard) {
    // A directory refresh can retain the already loaded, stale message body.
    try {
      if (M.hydrateSession) await M.hydrateSession(sid, { force: true });
      else await M.refreshSessions();
    } catch (err) {
      errorIn(currentCard(), '请求已不可用，状态刷新失败：' + err.message);
    }
  }
  async function submitInteractionQuestionnaire(original, found, action, content) {
    const sid = original.dataset.sid, id = original.dataset.request, key = original.dataset.uqCard;
    if (interactionInFlight.has(key)) return;
    const message = found.message;
    const request = found.request;
    const currentCard = () => findMountedUserInputCard(sid, key);
    interactionInFlight.add(key);
    original.setAttribute('aria-busy', 'true');
    original.querySelectorAll('input, button').forEach((field) => { field.disabled = true; });
    errorIn(original, '');
    const body = { action, content };
    try {
      const targetSid = (message && message.laneSessionId) || sid;
      await MH.api.post('/api/sessions/' + encodeURIComponent(targetSid) + '/interactions/' + encodeURIComponent(id), body);
      const card = currentCard();
      if (card) card.querySelectorAll('input').forEach((field) => { if (field.type !== 'radio' && field.type !== 'checkbox') field.value = ''; });
      if (request && request.originRequest) { request.originRequest.status = 'answered'; request.originRequest.action = action; }
      const fresh = M.session(sid);
      (fresh ? threadMessages(fresh) : []).forEach((m) => (m.interactionRequests || []).forEach((x) => { if (x.id === id) { x.status = 'answered'; x.action = action; } }));
      if (ctx && ctx.id === sid) schedule();
      MH.toast(action === 'cancel' ? '已取消本次提问' : '已提交回答', { icon: 'check-circle' });
      try { await M.refreshSessions(); } catch (err) { MH.toast('操作已提交，状态暂未刷新：' + err.message); }
    } catch (err) {
      const card = currentCard();
      if (card) {
        card.removeAttribute('aria-busy');
        if (err.status === 409) card.dataset.uqUnavailable = 'true';
        else card.querySelectorAll('input, button').forEach((field) => { field.disabled = false; });
        errorIn(card, err.status === 409 ? '这个请求已处理或失效，正在刷新状态' : err.message || '提交失败，请重试');
      }
      if (err.status === 409) await refreshStaleQuestion(sid, currentCard);
    } finally {
      if (body.content && typeof body.content === 'object') Object.keys(body.content).forEach((k) => { delete body.content[k]; });
      interactionInFlight.delete(key);
      if (ctx && ctx.id === sid) schedule();
    }
  }
  A['th-uq-close'] = function (el) {
    const info = cardContextOf(el);
    if (!info || info.card.getAttribute('aria-busy') === 'true' || info.card.dataset.uqUnavailable === 'true') return;
    ctx.questionVoices?.get(info.card)?.commitDraft();
    if (info.request.mode === 'reply') {
      if (ctx && ctx.ui) ctx.ui['uqDismiss:' + info.request.id] = true;
      schedule({ urgent: true });
      return;
    }
    if (info.request.mode === 'interaction') {
      return submitInteractionQuestionnaire(info.card, info, 'cancel', null);
    }
    return respondToUserInput(info.card, info.message, null);
  };
  A['th-uq-reopen'] = function (el) {
    if (!ctx || !ctx.ui || !el.dataset.request) return;
    delete ctx.ui['uqDismiss:' + el.dataset.request];
    schedule();
  };
  function formatReplyAnswers(questions, answers) {
    const lines = [];
    questions.forEach((q, idx) => {
      const entry = answers[q.id];
      const list = entry && Array.isArray(entry.answers) ? entry.answers.filter(Boolean) : [];
      if (!list.length) return;
      if (questions.length === 1) lines.push(list.join('、'));
      else lines.push((idx + 1) + '. ' + (q.question || q.header || ('问题 ' + (idx + 1))) + '\n回答：' + list.join('、'));
    });
    return lines.join('\n\n');
  }
  A['th-user-input-submit'] = async function (el) {
    const original = el.closest('[data-uq-card]');
    if (!original || !ctx || ctx.id !== original.dataset.sid || original.dataset.uqUnavailable === 'true') return;
    const sid = original.dataset.sid, id = original.dataset.request, key = original.dataset.uqCard;
    if (userInputInFlight.has(key)) return;
    const found = findUserInputRequest(sid, id);
    const s = found ? found.session : M.session(sid);
    const message = found ? found.message : null;
    const request = found ? found.request : null;
    const isReplyMode = Boolean(request && request.mode === 'reply');
    const isInteractionMode = Boolean(request && request.mode === 'interaction');
    const currentCard = () => findMountedUserInputCard(sid, key);
    const isValid = isReplyMode
      ? Boolean(request && request.status === 'pending')
      : Boolean(request && request.status === 'pending' && M.isLiveMessage(message) && message.status !== 'stopping');
    if (!isValid) {
      errorIn(original, '这个请求已经失效，请等待状态刷新');
      await refreshStaleQuestion(sid, currentCard);
      if (ctx?.id === sid) schedule({ urgent: true });
      return;
    }
    ctx.questionVoices?.get(original)?.commitDraft();
    if (isInteractionMode) {
      const content = Object.create(null);
      const questions = request.questions || [];
      const rawValOf = (q, label) => {
        const hitOpt = (q.options || []).find((o) => o.label === label);
        return hitOpt && Object.prototype.hasOwnProperty.call(hitOpt, 'rawValue') ? hitOpt.rawValue : label;
      };
      for (let qi = 0; qi < questions.length; qi++) {
        const question = questions[qi];
        const fieldset = original.querySelector('[data-uq-question="' + CSS.escape(String(question.id)) + '"]');
        const free = fieldset && fieldset.querySelector('.uq-free');
        const otherText = free ? free.value : '';
        if (question.multiSelect === true) {
          const checked = fieldset ? Array.from(fieldset.querySelectorAll('input[type="checkbox"]:checked')).map((c) => rawValOf(question, c.value)) : [];
          if (checked.length) {
            if ((question.minItems != null && checked.length < question.minItems) || (question.maxItems != null && checked.length > question.maxItems)) {
              if (original.dataset) original.dataset.uqStep = String(qi);
              setUserInputCardCollapsed(original, false);
              syncUserInputCard(original, request, message.engine);
              errorIn(original, '“' + (question.question || question.id) + '”的选择数量不符合要求');
              return;
            }
            content[question.id] = checked;
          }
          if (otherText !== '' && question.otherKey) {
            if ((question.otherMinLength != null && Array.from(otherText).length < question.otherMinLength) || (question.otherMaxLength != null && Array.from(otherText).length > question.otherMaxLength)) {
              if (original.dataset) original.dataset.uqStep = String(qi);
              setUserInputCardCollapsed(original, false);
              syncUserInputCard(original, request, message.engine);
              errorIn(original, '自定义回答的长度不符合要求');
              return;
            }
            content[question.otherKey] = otherText;
          }
          if (!checked.length && !otherText.trim() && !question.optional) {
            if (original.dataset) original.dataset.uqStep = String(qi);
            setUserInputCardCollapsed(original, false);
            syncUserInputCard(original, request, message.engine);
            errorIn(original, '请回答所有问题后再提交');
            const first = fieldset && fieldset.querySelector('input');
            if (first) first.focus();
            return;
          }
          continue;
        }
        const selected = fieldset && fieldset.querySelector('input[type="radio"]:checked');
        if (otherText.trim() && question.otherKey) {
          if ((question.otherMinLength != null && Array.from(otherText).length < question.otherMinLength) || (question.otherMaxLength != null && Array.from(otherText).length > question.otherMaxLength)) {
            if (original.dataset) original.dataset.uqStep = String(qi);
            setUserInputCardCollapsed(original, false);
            syncUserInputCard(original, request, message.engine);
            errorIn(original, '自定义回答的长度不符合要求');
            return;
          }
          content[question.otherKey] = otherText;
        } else if (selected) {
          content[question.id] = rawValOf(question, selected.value);
        } else if (!question.optional) {
          if (original.dataset) original.dataset.uqStep = String(qi);
          setUserInputCardCollapsed(original, false);
          syncUserInputCard(original, request, message.engine);
          errorIn(original, '请回答所有问题后再提交');
          const first = fieldset && fieldset.querySelector('input');
          if (first) first.focus();
          return;
        }
      }
      await submitInteractionQuestionnaire(original, found, 'accept', content);
      return;
    }
    const answers = Object.create(null);
    const questions = request.questions || [];
    for (let qi = 0; qi < questions.length; qi++) {
      const question = questions[qi];
      const fieldset = original.querySelector('[data-uq-question="' + CSS.escape(String(question.id)) + '"]');
      const skipped = Boolean(fieldset && fieldset.dataset && fieldset.dataset.uqSkipped === 'true');
      const free = fieldset && fieldset.querySelector('.uq-free');
      if (question.multiSelect === true) {
        const checked = fieldset ? Array.from(fieldset.querySelectorAll('input[type="checkbox"]:checked')).map((c) => c.value).filter(Boolean) : [];
        if (free && free.value.trim() && !checked.includes(free.value)) checked.push(free.value);
        if (!checked.length) {
          if (skipped && isReplyMode) continue;
          if (original.dataset) original.dataset.uqStep = String(qi);
          setUserInputCardCollapsed(original, false);
          syncUserInputCard(original, request, message.engine);
          errorIn(original, '请回答所有问题后再提交');
          const first = fieldset && fieldset.querySelector('input');
          if (first) first.focus();
          return;
        }
        answers[question.id] = { answers: checked };
        continue;
      }
      const selected = fieldset && fieldset.querySelector('input[type="radio"]:checked');
      const answer = free && free.value.trim() ? free.value : selected ? selected.value : '';
      if (!answer) {
        if (skipped && isReplyMode) continue;
        if (original.dataset) original.dataset.uqStep = String(qi);
        setUserInputCardCollapsed(original, false);
        syncUserInputCard(original, request, message.engine);
        errorIn(original, '请回答所有问题后再提交');
        const first = fieldset && fieldset.querySelector('input');
        if (first) first.focus();
        return;
      }
      answers[question.id] = { answers: [answer] };
    }
    if (isReplyMode) {
      const replyText = formatReplyAnswers(questions, answers);
      if (!replyText) {
        errorIn(original, '请至少选择一个选项或输入回答');
        return;
      }
      userInputInFlight.add(key);
      original.setAttribute('aria-busy', 'true');
      original.querySelectorAll('input, button').forEach((field) => { field.disabled = true; });
      errorIn(original, '');
      try {
        const engine = message.engine || s.engine || 'antigravity';
        const memberId = message.memberId;
        if (message.laneSessionId && (!memberId || s.groupLanes?.[memberId] !== message.laneSessionId)) {
          throw new Error('原提问成员已变化，请刷新对话后再回答');
        }
        const body = memberId ? {
          text: replyText, engine, memberId, allowAutoMention: false, keepDraft: true, attachments: [],
        } : {
          text: replyText,
          engine,
          keepDraft: true,
          attachments: [],
          ...(s && s.model ? { model: s.model } : {}),
          ...(s && s.effort ? { effort: s.effort } : {}),
          ...(s && s.executionMode ? { executionMode: s.executionMode } : {}),
          ...(s && s.sourceConnectionId ? { sourceConnectionId: s.sourceConnectionId } : {}),
        };
        let accepted = false, persistencePending = false;
        if (request.source === 'codex_async') {
          const receipt = M.steerReceiptFor?.(s, memberId);
          if (['submitting', 'unknown'].includes(receipt?.state)) throw new Error('上一条消息的送达结果待核对，请先查看回执');
          if (message.status === 'streaming' && !message.executionEnded) {
            let turnId = message.turnId || message.nativeRun?.turnId;
            if (!turnId) {
              await M.hydrateSession(sid, { force: true });
              const fresh = findUserInputRequest(sid, id);
              if (ctx?.id !== sid || !fresh || fresh.message.memberId !== memberId ||
                  fresh.message.laneSessionId !== message.laneSessionId || fresh.message.laneMessageId !== message.laneMessageId ||
                  fresh.message.taskId !== message.taskId || (memberId && message.laneSessionId &&
                    fresh.session.groupLanes?.[memberId] !== message.laneSessionId)) {
                throw new Error('提问或收件成员已变化，请核对最新问题');
              }
              turnId = fresh.message.turnId || fresh.message.nativeRun?.turnId;
              if (!turnId) throw new Error('尚未取得提问轮次，回答已保留，请稍后重试');
            }
            try {
              await M.steer(sid, replyText, turnId, {
                expectedReplyId: message.laneMessageId || message.id,
                expectedQuestionItemId: message.asyncQuestionItemId,
                ...(memberId ? { memberId, laneSessionId: message.laneSessionId || sid } : {}),
                ...(message.taskId ? { expectedTaskId: message.taskId } : {}),
              });
              accepted = true;
            } catch (err) {
              if (err.nativeAccepted || err.deliveryState === 'accepted') {
                accepted = true;
                persistencePending = true;
              } else if (err.body?.code !== 'STEER_TURN_CLOSED' || err.fallback !== 'queue' ||
                         err.deliveryState !== 'rejected' || err.receiptUnknown) throw err;
            }
          }
        }
        if (!accepted) await M.send(sid, body);
        if (ctx?.id === sid && ctx.ui) ctx.ui['uqAnswered:' + id] = true;
        if (ctx && ctx.id === sid) schedule();
        if (persistencePending) MH.toast('引擎已受理，记录尚未保存，请勿重复发送');
        else if (accepted) MH.toast('当前轮次已收到回答', { icon: 'check-circle' });
        else if (request.source === 'codex_async') MH.toast('提问轮次已收尾，回答已提交到下一轮', { icon: 'check-circle' });
        else MH.toast('已发送回答', { icon: 'check-circle' });
      } catch (err) {
        const card = currentCard();
        if (card) {
          card.removeAttribute('aria-busy');
          card.querySelectorAll('input, button').forEach((field) => { field.disabled = false; });
          errorIn(card, (err && err.message) || '发送失败，请重试');
        }
      } finally {
        Object.keys(answers).forEach((k) => { delete answers[k]; });
        userInputInFlight.delete(key);
        if (ctx && ctx.id === sid) schedule();
      }
      return;
    }
    return respondToUserInput(original, message, answers);
  };
  async function respondToUserInput(original, message, answers) {
    const { sid, request: id, uqCard: key } = original.dataset;
    if (userInputInFlight.has(key)) return;
    const cancel = answers === null;
    const currentCard = () => findMountedUserInputCard(sid, key);
    userInputInFlight.add(key);
    original.setAttribute('aria-busy', 'true');
    original.querySelectorAll('input, button').forEach((field) => { field.disabled = true; });
    errorIn(original, '');
    try {
      const targetSid = (message && message.laneSessionId) || sid;
      await MH.api.post('/api/sessions/' + encodeURIComponent(targetSid) + '/user-inputs/' + encodeURIComponent(id), cancel ? { action: 'cancel' } : { answers });
      // 已确认处理；之后的状态刷新失败不能伪装成提交失败或鼓励重复操作。
      const card = currentCard();
      if (card) card.querySelectorAll('input').forEach((field) => { if (field.type !== 'radio' && field.type !== 'checkbox') field.value = ''; });
      const fresh = M.session(sid);
      (fresh && fresh.messages || []).forEach((m) => (m.userInputs || []).forEach((x) => {
        if (x.id !== id || x.status !== 'pending') return;
        x.status = cancel ? 'expired' : 'answered';
        if (cancel) x.decisionReason = 'cancelled';
      }));
      if (ctx && ctx.id === sid) schedule({ urgent: true });
      MH.toast(cancel ? '已取消本次提问' : '已提交回答', { icon: 'check-circle' });
      try { await M.refreshSessions(); } catch (err) { MH.toast((cancel ? '提问已取消' : '回答已提交') + '，状态暂未刷新：' + err.message); }
    } catch (err) {
      const card = currentCard();
      if (card) {
        card.removeAttribute('aria-busy');
        if (err.status === 409) card.dataset.uqUnavailable = 'true';
        else card.querySelectorAll('input, button').forEach((field) => { field.disabled = false; });
        errorIn(card, err.status === 409 ? '这个请求已处理或失效，正在刷新状态' : err.message || (cancel ? '取消失败，请重试' : '提交失败，请重试'));
      }
      if (err.status === 409) await refreshStaleQuestion(sid, currentCard);
    } finally {
      if (answers) Object.keys(answers).forEach((id) => { delete answers[id]; });
      userInputInFlight.delete(key);
      if (ctx && ctx.id === sid) schedule();
    }
  }
  function readInteractionForm(request, card) {
    const content = Object.create(null);
    for (const field of MH.msg.interactionFields(request.requestedSchema)) {
      const input = card.querySelector('[data-ir-field="' + CSS.escape(field.key) + '"]');
      let value;
      if (field.type === 'array') {
        value = Array.from(card.querySelectorAll('[data-ir-choice="' + CSS.escape(field.key) + '"]:checked')).map((choice) => {
          const index = Number(choice.value);
          if (!Number.isInteger(index) || !field.choices[index]) throw new Error('“' + field.label + '”的选项无效');
          return field.choices[index].value;
        });
        if (!value.length && !field.required) continue;
        if (field.minItems != null && value.length < field.minItems || field.maxItems != null && value.length > field.maxItems) throw new Error('“' + field.label + '”的选择数量不符合要求');
      } else {
        const checkedRadio = (!input || input.value === '') && card.querySelector ? card.querySelector('[data-ir-radio="' + CSS.escape(field.key) + '"]:checked') : null;
        const raw = checkedRadio ? checkedRadio.value : (input ? input.value : '');
        if (raw === '') {
          if (field.required) throw new Error('请填写“' + field.label + '”');
          continue;
        }
        if (field.choices || field.type === 'boolean') {
          const choices = field.choices || [{ value: true }, { value: false }];
          const index = Number(raw);
          if (!Number.isInteger(index) || !choices[index]) throw new Error('“' + field.label + '”的选项无效');
          value = choices[index].value;
        } else if (field.type === 'number' || field.type === 'integer') {
          value = Number(raw);
          if (!raw.trim() || !Number.isFinite(value) || field.type === 'integer' && !Number.isInteger(value)) throw new Error('“' + field.label + '”需要有效' + (field.type === 'integer' ? '整数' : '数字'));
          if (field.minimum != null && value < field.minimum || field.maximum != null && value > field.maximum) throw new Error('“' + field.label + '”超出允许范围');
        } else {
          value = raw; // 不裁剪用户输入，尤其不改变敏感文本的首尾空白。
          if (field.minLength != null && Array.from(value).length < field.minLength || field.maxLength != null && Array.from(value).length > field.maxLength) throw new Error('“' + field.label + '”的长度不符合要求');
          if (field.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new Error('“' + field.label + '”需要有效邮箱');
          if (field.format === 'uri') { try { new URL(value); } catch (_) { throw new Error('“' + field.label + '”需要完整链接'); } }
          if (field.format === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value)) throw new Error('“' + field.label + '”需要有效日期');
          if (field.format === 'date-time' && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value)))) throw new Error('“' + field.label + '”需要有效日期时间');
        }
      }
      content[field.key] = value;
    }
    return content;
  }
  function readInteractionPermissions(request, card) {
    const granted = Object.create(null), source = request.permissions || {};
    for (const input of card.querySelectorAll('[data-ir-permission]:checked')) {
      const kind = input.dataset.irPermission;
      if (kind === 'network') {
        if (!source.network || source.network.enabled !== true) throw new Error('网络权限不在这个请求范围内');
        granted.network = { enabled: true };
      } else {
        const paths = source.fileSystem && source.fileSystem[kind];
        const index = Number(input.value);
        if (!['read', 'write'].includes(kind) || !Array.isArray(paths) || !Number.isInteger(index) || typeof paths[index] !== 'string') throw new Error('文件权限不在这个请求范围内');
        if (!granted.fileSystem) granted.fileSystem = {};
        if (!granted.fileSystem[kind]) granted.fileSystem[kind] = [];
        granted.fileSystem[kind].push(paths[index]);
      }
    }
    if (!Object.keys(granted).length) throw new Error('请先勾选要授权的范围；也可以拒绝此请求');
    const scope = card.querySelector('[data-ir-scope]');
    if (!scope || !['turn', 'session'].includes(scope.value)) throw new Error('请选择有效的授权范围');
    return { permissions: granted, scope: scope.value };
  }
  A['th-interaction-submit'] = async function (el) {
    const original = el.closest('[data-uq-card]');
    if (!original || !ctx || ctx.id !== original.dataset.sid || original.dataset.uqUnavailable === 'true' || el.dataset.irUnsupported === 'true') return;
    const sid = original.dataset.sid, id = original.dataset.request, key = original.dataset.uqCard, action = el.dataset.decision;
    if (interactionInFlight.has(key) || !['accept', 'decline', 'cancel'].includes(action)) return;
    const session = M.session(sid);
    const message = session && threadMessages(session).find((m) => (m.interactionRequests || []).some((x) => x.id === id));
    const request = message && message.interactionRequests.find((x) => x.id === id);
    const currentCard = () => ctx && ctx.id === sid
      ? ((ctx.lanes && !ctx.lanes.hidden && ctx.lanes.querySelector('[data-uq-card="' + CSS.escape(key) + '"]')) || ctx.list.querySelector('[data-uq-card="' + CSS.escape(key) + '"]'))
      : null;
    const showError = (card, text) => { if (!card) return; const error = card.querySelector('[data-ir-error]'); if (error) { error.textContent = text; error.hidden = !text; } };
    if (!request || request.status !== 'pending' || !M.isLiveMessage(message) || message.status === 'stopping') {
      showError(original, '这个交互请求已失效，请等待状态刷新');
      M.refreshSessions().then(schedule).catch(() => {});
      return;
    }
    let body = { action };
    try {
      if (request.kind === 'permissions') body = { ...body, ...(action === 'accept' ? readInteractionPermissions(request, original) : { permissions: {}, scope: 'turn' }) };
      else if (request.kind === 'mcpForm') body.content = action === 'accept' ? readInteractionForm(request, original) : null;
      else if (request.kind === 'mcpUrl') {
        if (action === 'accept' && !MH.msg.interactionUrl(request.url)) throw new Error('验证链接不受支持，不能同意此请求');
        body.content = null;
      } else throw new Error('当前界面不支持这个交互类型');
    } catch (err) { showError(original, err.message); return; }
    interactionInFlight.add(key);
    original.setAttribute('aria-busy', 'true');
    original.querySelectorAll('input, select, textarea, button').forEach((field) => { field.disabled = true; });
    showError(original, '');
    try {
      const targetSid = (message && message.laneSessionId) || sid;
      await MH.api.post('/api/sessions/' + encodeURIComponent(targetSid) + '/interactions/' + encodeURIComponent(id), body);
      const card = currentCard();
      if (card) card.querySelectorAll('input, textarea').forEach((field) => { if (!['checkbox', 'radio'].includes(field.type)) field.value = ''; });
      const fresh = M.session(sid);
      (fresh && fresh.messages || []).forEach((m) => (m.interactionRequests || []).forEach((x) => { if (x.id === id) { x.status = 'answered'; x.action = action; } }));
      if (ctx && ctx.id === sid) schedule();
      MH.toast(action === 'decline' ? '已拒绝请求' : action === 'cancel' ? '已取消请求' : request.kind === 'mcpUrl' ? '已同意外部交互，完成状态由工具确认' : request.kind === 'permissions' ? '已授权所选范围' : '已提交表单');
      try { await M.refreshSessions(); } catch (err) { MH.toast('操作已提交，状态暂未刷新：' + err.message); }
    } catch (err) {
      const card = currentCard();
      if (card) {
        card.removeAttribute('aria-busy');
        if (err.status === 409) card.dataset.uqUnavailable = 'true';
        else card.querySelectorAll('input, select, textarea, button').forEach((field) => { field.disabled = field.dataset.irUnsupported === 'true'; });
        showError(card, err.status === 409 ? '请求已处理或失效，正在刷新状态' : err.message || '提交失败，请重试');
      }
      if (err.status === 409) {
        try { await M.refreshSessions(); } catch (refreshError) { showError(currentCard(), '请求已不可用，状态刷新失败：' + refreshError.message); }
      }
    } finally {
      if (body.content && typeof body.content === 'object') Object.keys(body.content).forEach((key) => { delete body.content[key]; });
      interactionInFlight.delete(key);
      if (ctx && ctx.id === sid) schedule();
    }
  };
  A['th-agy-accounts'] = function () {
    if (MH.agyAccounts && typeof MH.agyAccounts.openManagerModal === 'function') {
      MH.agyAccounts.openManagerModal();
    } else {
      location.hash = '#/settings/agents/antigravity';
    }
  };
  A['th-recover-native'] = function (el) {
    if (!ctx || !ctx.id || el.disabled) return;
    const mode = el.dataset.mode === 'compact' ? 'compact' : 'fresh-handoff';
    const engine = el.dataset.engine || 'antigravity';
    const memberId = el.dataset.member || '';
    const origHtml = el.innerHTML;
    el.disabled = true;
    el.innerHTML = '<span class="spinner spinner-sm" aria-hidden="true"></span>' + (mode === 'compact' ? '压缩中…' : '重建交接中…');
    MH.api.post('/api/sessions/' + encodeURIComponent(ctx.id) + '/recover-native', {
      mode,
      engine,
      ...(memberId ? { memberId } : {}),
      ...(el.dataset.nativeId ? { expectedNativeId: el.dataset.nativeId } : {}),
      reason: 'media_budget_recovery',
    }).then((res) => {
      if (mode === 'compact') {
        if (res && res.skippedRecent) {
          MH.toast('该原生会话在最近 10 分钟内有活动，CLI 跳过压缩；请点击「新开会话交接」立即恢复', { icon: 'info' });
        } else {
          MH.toast('已完成原生会话磁盘压缩，可直接发送消息测试', { icon: 'check-circle' });
        }
      } else {
        MH.toast('已准备好文字摘要。发送「继续」将开启新会话，需要的图片请重新添加', { icon: 'check-circle' });
      }
      if (typeof M.refreshSessions === 'function') M.refreshSessions().catch(() => {});
      if (typeof M.hydrateSession === 'function') M.hydrateSession(ctx.id).catch(() => {});
    }, (err) => {
      MH.toast((err && err.message) || '恢复原生会话失败', { icon: 'alert-circle' });
    }).finally(() => {
      if (el.isConnected) { el.disabled = false; el.innerHTML = origHtml; }
    });
  };
  A['th-retry'] = function (el) {
    if (el.disabled) return;
    const origHtml = el.innerHTML;
    el.disabled = true;
    el.classList.add('is-busy');
    el.innerHTML = '<span class="spinner spinner-sm" aria-hidden="true"></span>续办中…';
    M.resumeTask(el.dataset.task).then(() => {
      MH.toast('已续办，正在恢复执行', { key: 'th-retry', icon: 'check-circle' });
    }).catch((err) => {
      if (el.isConnected) {
        el.disabled = false;
        el.classList.remove('is-busy');
        el.innerHTML = origHtml;
      }
      MH.toast(err.message);
    });
  };
  A['th-change-rejected-model'] = function (el) {
    const composer = ctx?.composer;
    const session = ctx && M.session(ctx.id);
    const reply = session && threadMessages(session).find(m => m.id === el.dataset.mid);
    if (!reply || reply.engine !== 'codex' || !composer) return;
    const memberId = reply.memberId || (reply.taskId && M.task(reply.taskId)?.input?.memberId);
    const choice = composer.state;
    if (choice?.target?.kind !== 'agent' || choice.target.id !== 'codex' || (memberId && memberId !== choice.memberId)) {
      MH.toast('请在输入框选择这条回复对应的 Codex 成员，再更换模型');
      return;
    }
    const picker = composer.el.querySelector('[data-cmp="model"]');
    if (picker && !picker.disabled) picker.click();
    else MH.toast('请在当前成员的空间设置中更换 Codex 模型');
  };
  A['th-stop'] = function (el) {
    if (!ctx || el.disabled) return;
    el.disabled = true;
    M.stop(ctx.id).catch((err) => { if (el.isConnected) el.disabled = false; MH.toast(err.message); });
  };
  A['th-stop-lane'] = function (el) {
    if (!ctx || el.disabled) return;
    const sid = el.dataset.sid || '';
    const tid = el.dataset.task || '';
    const origHtml = el.innerHTML;
    el.disabled = true;
    el.classList.add('is-stopping');
    el.innerHTML = '<span class="spinner spinner-sm" aria-hidden="true"></span>停止中';
    M.stop(ctx.id, { ...(sid ? { laneSessionId: sid } : {}), ...(tid ? { taskId: tid } : {}) }).catch((err) => {
      if (el.isConnected) {
        el.disabled = false;
        el.classList.remove('is-stopping');
        el.innerHTML = origHtml;
      }
      MH.toast(err.message);
    });
  };
  /** 「结束待核对」的出口。两种情况说法不同：
      这一轮还由本次服务持有（busy）时，后端会先关掉它用的引擎进程、确认退出后才解除；
      服务重启后彗心看不到原来的进程，只能由用户确认，所以明确说出要核对什么、不核对的后果。 */
  A['th-confirm-ended'] = function (el) {
    const ids = String(el.dataset.sids || (ctx && ctx.id) || '').split(',').filter(Boolean);
    if (!ids.length) return;
    const held = ids.some((id) => { const x = M.session(id); return !!(x && x.busy); });
    MH.confirm({
      title: '确认上一轮已经结束？',
      desc: held
        ? '彗心会先关闭这一轮使用的引擎进程，确认它已经退出后解除锁定。已经写下的改动会保留，没做完的部分不会继续。'
        : '服务重启后，彗心看不到上一轮使用的引擎进程。请先确认它已经不在运行（任务管理器里没有残留的引擎进程）；如果它其实还在跑，继续发送可能和它同时修改同一批文件。已经写下的改动会保留。',
      ok: '确认已结束',
      onOk: async () => {
        el.disabled = true;
        try {
          for (const id of ids) await M.confirmExecutionEnded(id);
          MH.toast(ids.length > 1 ? '已解除，可以继续团队任务' : '已解除，可以继续发送或续办');
        } catch (err) { MH.toast(err.message); }
        if (el.isConnected) el.disabled = false;
      }
    });
  };
  A['th-cancel'] = function (el) { el.disabled = true; M.cancelTask(el.dataset.task).catch((err) => { el.disabled = false; MH.toast(err.message); }); };
  A['th-open-subagent'] = function (el) {
    if (!ctx || !el.dataset.sid || !MH.panel || typeof MH.panel.open !== 'function') return;
    if (M.hydrateSession) M.hydrateSession(el.dataset.sid).catch(() => {});
    MH.panel.open(ctx.id, 'agent', { agent: el.dataset.sid });
  };
  A['th-open-native-subagent'] = function (el) {
    if (!ctx || !el.dataset.native || !MH.panel || typeof MH.panel.open !== 'function') return;
    MH.panel.open(ctx.id, 'agent', { nativeAgent: el.dataset.native });
  };
  A['th-open-subagents-tab'] = function () {
    if (!ctx || !MH.panel || typeof MH.panel.open !== 'function') return;
    MH.panel.open(ctx.id, 'agents');
  };
  A['th-open-swarm-board'] = function () {
    if (!ctx || !MH.panel || typeof MH.panel.open !== 'function') return;
    if (MH.swarm && typeof MH.swarm.refresh === 'function') MH.swarm.refresh(ctx.id);
    MH.panel.open(ctx.id, 'agents');
  };
  A['th-cancel-subagent'] = function (el) {
    if (!el.dataset.task) return;
    el.disabled = true;
    M.cancelTask(el.dataset.task).then(() => MH.toast('已停止子任务')).catch((err) => { el.disabled = false; MH.toast(err.message); });
  };
  A['th-queue-edit'] = function (el) {
    const tid = el.dataset.task;
    const t = tid && typeof M.task === 'function' ? M.task(tid) : null;
    if (!tid || !t) return;
    const s = ctx && M.session(ctx.id);
    const raw = String((t.input && t.input.text) || '');
    const text = MH.msg && typeof MH.msg.stripMemberBrief === 'function' ? MH.msg.stripMemberBrief(raw, s) : raw;
    const literalBody = Boolean(t.input && t.input.literalBody === true);
    el.disabled = true;
    M.cancelTask(tid).then(() => {
      if (ctx && ctx.composer && text) {
        if (typeof ctx.composer.restoreDraft === 'function') ctx.composer.restoreDraft(text, [], { literalBody });
        else ctx.composer.setText(text);
      }
      MH.toast('已撤回排队消息，可继续编辑后发送');
    }).catch((err) => {
      el.disabled = false;
      MH.toast(err.message);
    });
  };
  A['th-wf'] = async function (el) {
    const id = el.dataset.id, op = el.dataset.op;
    if (op === 'cancel') {
      MH.confirm({ title: '取消这个团队任务？', desc: '正在执行的这一步会停下，后面的步骤不再运行。已完成的改动不会撤销。', ok: '取消团队任务', danger: true,
        onOk: () => M.workflowAction(id, 'cancel').catch((err) => MH.toast(err.message)) });
      return;
    }
    el.disabled = true;
    try {
      if (op === 'skip') {
        await M.workflowStep(id, +el.dataset.index, 'skip');
        await M.workflowAction(id, 'resume').catch((err) => MH.toast('已跳过这一步，但没能继续：' + err.message));
      }
      else await M.workflowAction(id, op);
    } catch (err) { MH.toast(err.message); }
    if (el.isConnected) el.disabled = false;
  };
  /** 把审批卡滚到中间、闪一下，焦点落在第一个按钮（拒绝），键盘用户不用穿过整段对话，误按回车也不会直接允许 */
  function focusApproval(id) {
    const card = id && document.getElementById('ap-' + id);
    if (!card) return false;
    scrollToEl(card, 'center');
    card.classList.add('is-flash');
    setTimeout(() => card.classList.remove('is-flash'), 1200);
    const first = card.querySelector('button:not([disabled])');
    if (first) first.focus({ preventScroll: true });
    return true;
  }
  // 审批在并行小组成员的页面上：先打开那个成员，挂载后再定位
  let gotoAfterMount = null;
  function focusUserInput(id) {
    const card = id && document.getElementById('uq-' + id);
    if (!card) return false;
    if (card.classList && (card.classList.contains('is-collapsed') || card.classList.contains('is-collapsing'))) {
      setUserInputCardCollapsed(card, false);
      const info = cardContextOf(card);
      if (info) syncUserInputCard(card, info.request, info.message.engine);
    }
    if (!ctx || !ctx.dock || !ctx.dock.contains(card)) scrollToEl(card, 'center');
    const first = card.querySelector('.uq-question.is-active input:not([disabled]), input:not([disabled]), button:not([disabled])');
    if (first) first.focus({ preventScroll: true });
    return true;
  }
  function focusInteraction(id) {
    const card = id && document.getElementById('ir-' + id);
    if (!card) return false;
    const tall = ctx && ctx.scroll && card.getBoundingClientRect().height > ctx.scroll.clientHeight * 0.72;
    scrollToEl(card, tall ? 'start' : 'center');
    const first = card.querySelector('input:not([disabled]):not([type="hidden"]), select:not([disabled]), a, button:not([disabled])');
    if (first) first.focus({ preventScroll: true });
    return true;
  }
  function flashMessageEl(el) {
    if (!el || !el.classList) return;
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
    setTimeout(() => { if (el.isConnected) el.classList.remove('is-flash'); }, 1350);
  }
  function focusMessage(mid) {
    if (!ctx || !mid) return false;
    const id = String(mid);
    if (ctx.lanesActive && ctx.lanes) {
      const laneTarget = ctx.lanes.querySelector('[data-block="' + CSS.escape(id) + '"]');
      if (laneTarget) {
        const laneEl = laneTarget.closest('.th-lane');
        const lane = laneEl && ctx.laneMap.get(laneEl.dataset.laneMember);
        if (lane) {
          const top = computeScrollTop(lane.scrollEl, laneTarget, 'center');
          const nearBottom = lane.scrollEl.scrollHeight - top - lane.scrollEl.clientHeight < 90;
          lane.holdHistory = !nearBottom; lane.follow = nearBottom;
          lane.scrollEl.scrollTo({ top, behavior: smooth() });
          flashMessageEl(laneTarget);
          return true;
        }
      }
      ctx.ui.layoutMode = 'stream';
      ctx.ui.memberFilter = null;
      patch(false);
    }
    const findTarget = () => {
      const rec = ctx.cache && ctx.cache.get(id);
      if (rec && rec.el && rec.el.isConnected) return rec.el;
      return ctx.list ? ctx.list.querySelector('[data-block="' + CSS.escape(id) + '"]') : null;
    };
    if (ctx.backfillEnd > 0) {
      ctx.backfillEnd = 0;
      if (ctx.backfillRaf) { cancelAnimationFrame(ctx.backfillRaf); ctx.backfillRaf = 0; }
      patch(false);
    }
    let target = findTarget();
    if (!target && ctx.ui.memberFilter) {
      ctx.ui.memberFilter = null;
      patch(false);
      target = findTarget();
    }
    if (!target && ctx.historyStart > 0) {
      const session = M.session(ctx.id);
      const index = session ? threadMessages(session).findIndex((m) => m && m.id === id) : -1;
      ctx.historyStart = index >= 0 ? Math.max(0, index - 1) : 0;
      ctx.historyExpanded = true;
      patch(false, 'history:earlier');
      target = findTarget();
    }
    if (!target) return false;
    const tall = ctx.scroll && target.getBoundingClientRect().height > ctx.scroll.clientHeight * 0.72;
    const top = scrollToEl(target, tall ? 'start' : 'center');
    const dist = ctx.scroll ? (ctx.scroll.scrollHeight - top - ctx.scroll.clientHeight) : 0;
    const nearBottom = dist < 90;
    ctx.holdHistory = !nearBottom;
    ctx.follow = nearBottom;
    ctx.stick = false;
    ctx.jumping = true;
    if (!nearBottom && dist >= LATEST_SHOW_DIST) setLatestVisible(true);
    else if (dist < LATEST_HIDE_DIST) setLatestVisible(false);
    flashMessageEl(target);
    const owner = ctx;
    setTimeout(() => { if (ctx === owner) owner.jumping = false; }, 450);
    scheduleOffscreenLive();
    return true;
  }
  MH.gotoMessage = function (sid, mid, opts) {
    if (!sid) return false;
    const targetId = mid ? String(mid) : '';
    const href = '#/task/' + encodeURIComponent(sid);
    if (ctx && ctx.id === sid && !(opts && opts.newTab)) {
      if (!targetId) return true;
      const s = M.session(sid);
      if (s && s._summary) {
        ctx.pendingJump = { id: targetId, expiresAt: Date.now() + 8000 };
        return true;
      }
      return focusMessage(targetId);
    }
    gotoAfterMount = targetId ? { sid, id: targetId, kind: 'message' } : null;
    if (typeof MH.go === 'function') MH.go(href, opts);
    return true;
  };
  A['th-goto-interaction'] = function (el) {
    if (el.dataset.sid && (!ctx || el.dataset.sid !== ctx.id)) {
      gotoAfterMount = { sid: el.dataset.sid, id: el.dataset.request, kind: 'interaction' };
      MH.go('#/task/' + el.dataset.sid);
      return;
    }
    focusInteraction(el.dataset.request);
  };
  A['th-goto-user-input'] = function (el) {
    if (el.dataset.sid && (!ctx || el.dataset.sid !== ctx.id)) {
      gotoAfterMount = { sid: el.dataset.sid, id: el.dataset.request, kind: 'userInput' };
      MH.go('#/task/' + el.dataset.sid);
      return;
    }
    focusUserInput(el.dataset.request);
  };
  A['th-goto-approval'] = function (el) {
    if (el.dataset.sid && (!ctx || el.dataset.sid !== ctx.id)) {
      gotoAfterMount = { sid: el.dataset.sid, id: el.dataset.id };
      MH.go('#/task/' + el.dataset.sid);
      return;
    }
    focusApproval(el.dataset.id);
  };
  A['th-copy-diagnostic'] = function (el) {
    const holder = el.closest('[data-diagnostic]');
    const text = holder && holder.querySelector('[data-diagnostic-text]');
    if (!text) return;
    return copyText(text.textContent || '').then(() => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: true, doneLabel: '已复制诊断' });
      MH.toast('已复制诊断', { icon: 'check-circle', tone: 'ok' });
    }).catch(() => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: false });
      MH.toast('复制失败', { icon: 'alert-circle', tone: 'err' });
    });
  };
  A['th-copy'] = function (el) {
    if (!ctx) return;
    const s = M.session(ctx.id);
    const messages = s && threadMessages(s);
    const m = messages && projectSteers(s, messages, messages).messages.find((x) => x.id === el.dataset.mid);
    if (!m) return;
    const text = extractReplyText(m, s);
    return copyText(typeof text === 'string' ? text : '').then(() => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: true, doneLabel: '已复制', labelSelector: '.am-act-lbl' });
      MH.toast('已复制', { icon: 'check-circle', tone: 'ok' });
    }).catch(() => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: false, labelSelector: '.am-act-lbl' });
      MH.toast('复制失败', { icon: 'alert-circle', tone: 'err' });
    });
  };
  A['th-quote'] = function (el) {
    if (!ctx) return;
    if (!ctx.composer || typeof ctx.composer.setText !== 'function') {
      MH.toast('当前会话暂不支持引用追问');
      return;
    }
    const s = M.session(ctx.id);
    const messages = s && threadMessages(s);
    const m = messages && projectSteers(s, messages, messages).messages.find((x) => x.id === el.dataset.mid);
    if (!m) return;
    const quote = formatReplyQuote(m, s, extractReplyText(m, s));
    if (!quote) {
      MH.toast('该回复暂无可引用的正文');
      return;
    }
    const inputEl = ctx.composer.el && ctx.composer.el.querySelector('.cmp-input');
    const existing = inputEl ? String(inputEl.value || '') : '';
    const next = existing.trim()
      ? (existing.trimEnd() + '\n\n' + quote + '\n\n')
      : (quote + '\n\n');
    ctx.composer.setText(next);
    MH.toast('已插入引用，可直接追问', { icon: 'quote' });
  };
  MH.getMessageCopyText = function (mid) {
    if (!ctx || !mid) return null;
    const s = M.session(ctx.id);
    const messages = s && threadMessages(s);
    if (!messages) return null;
    const m = projectSteers(s, messages, messages).messages.find((x) => x && x.id === mid);
    if (!m) return null;
    const text = extractReplyText(m, s);
    return typeof text === 'string' ? text : '';
  };
  MH.quoteTextToComposer = function (text, opts) {
    opts = opts || {};
    let author = String(opts.author || '').trim();
    if (!author && opts.mid && ctx) {
      const s = M.session(ctx.id);
      const messages = s && threadMessages(s);
      const m = messages && projectSteers(s, messages, messages).messages.find((x) => x && x.id === opts.mid);
      if (m && m.role === 'agent') {
        if (s && s.spaceId && MH.spaces && m.memberId) {
          const sp = MH.spaces.byId(s.spaceId);
          const mem = sp && MH.spaces.member(sp, m.memberId);
          author = (mem && mem.name) || (m.memberSnapshot && m.memberSnapshot.name) || '';
        } else if (m.memberSnapshot && m.memberSnapshot.name) {
          author = m.memberSnapshot.name;
        }
      }
    }
    const quote = typeof MH.formatQuoteBlock === 'function'
      ? MH.formatQuoteBlock(text, Object.assign({}, opts, { author }))
      : String(text == null ? '' : text).replace(/\r\n/g, '\n').trim().split('\n').map((l) => (l ? '> ' + l : '>')).join('\n');
    if (!quote) return false;
    if (ctx && !ctx.composerReadOnly && ctx.composer && typeof ctx.composer.setText === 'function' && ctx.composer.el && ctx.composer.el.isConnected) {
      const inputEl = ctx.composer.el.querySelector('.cmp-input');
      if (inputEl && !inputEl.disabled && !inputEl.readOnly) {
        const existing = String(inputEl.value || '');
        const next = existing.trim()
          ? (existing.trimEnd() + '\n\n' + quote + '\n\n')
          : (quote + '\n\n');
        ctx.composer.setText(next);
        try { inputEl.focus({ preventScroll: true }); } catch (_) {}
        return true;
      }
    }
    if (typeof MH.quoteTextToComposerFallback === 'function') {
      return MH.quoteTextToComposerFallback(text, Object.assign({}, opts, { author }));
    }
    return false;
  };
  MH.fillComposerText = function (text) {
    const clean = String(text == null ? '' : text);
    if (!clean) return false;
    if (ctx && !ctx.composerReadOnly && ctx.composer && typeof ctx.composer.setText === 'function' && ctx.composer.el && ctx.composer.el.isConnected) {
      const inputEl = ctx.composer.el.querySelector('.cmp-input');
      if (inputEl && !inputEl.disabled && !inputEl.readOnly) {
        ctx.composer.setText(clean);
        try { inputEl.focus({ preventScroll: true }); } catch (_) {}
        return true;
      }
    }
    if (typeof MH.fillComposerTextFallback === 'function') {
      return MH.fillComposerTextFallback(clean);
    }
    return false;
  };
  A['th-toggle-code-clamp'] = function (el) {
    const block = el && el.closest && el.closest('.code-block');
    if (!block) return;
    const expanding = block.classList.contains('is-clamped');
    block.classList.toggle('is-clamped', !expanding);
    const lines = parseInt(el.dataset.lines || '0', 10) || 0;
    el.setAttribute('aria-expanded', String(expanding));
    const lbl = el.querySelector('.code-clamp-lbl');
    if (lbl) lbl.textContent = expanding ? '收起代码 (' + lines + ' 行)' : '展开完整代码 (' + lines + ' 行)';
    if (ctx && ctx.ui && el.dataset.clampKey) {
      ctx.ui[el.dataset.clampKey] = expanding;
    }
    if (!expanding && ctx && ctx.scroll) {
      const br = block.getBoundingClientRect();
      const sr = ctx.scroll.getBoundingClientRect();
      if (br.top < sr.top + 12) {
        ctx.scroll.scrollTo({ top: Math.max(0, ctx.scroll.scrollTop + br.top - sr.top - 24), behavior: smooth() });
      }
    }
  };
  A['th-outline-toggle'] = function () {
    if (!ctx || !ctx.outline || ctx.outline.hidden) return;
    ctx.outlineOpen = !ctx.outlineOpen;
    const btn = ctx.outline.querySelector('.th-outline-btn');
    const pop = ctx.outline.querySelector('.th-outline-pop');
    if (btn) btn.setAttribute('aria-expanded', String(ctx.outlineOpen));
    if (pop) pop.hidden = !ctx.outlineOpen;
    ctx.outline.classList.toggle('is-open', ctx.outlineOpen);
    if (ctx.outlineOpen) syncOutlineActive();
  };
  A['th-outline-close'] = function () {
    closeOutline();
  };
  A['th-outline-jump'] = function (el) {
    if (!ctx || !el || !el.dataset.mid) return;
    const mid = el.dataset.mid;
    closeOutline();
    const findBlock = () => {
      const rec = ctx.cache && ctx.cache.get(mid);
      if (rec && rec.el && rec.el.isConnected) return rec.el;
      return ctx.list ? ctx.list.querySelector('[data-block="' + CSS.escape(mid) + '"]') : null;
    };
    let targetEl = findBlock();
    if (!targetEl && ctx.historyStart > 0) {
      ctx.historyStart = 0;
      ctx.historyExpanded = true;
      patch(false);
      targetEl = findBlock();
    }
    if (!targetEl) {
      MH.toast('未找到对应的提问消息');
      return;
    }
    ctx.holdHistory = true;
    ctx.follow = false;
    ctx.stick = false;
    ctx.jumping = true;
    scrollToEl(targetEl, 'start');
    targetEl.classList.remove('is-jump');
    void targetEl.offsetWidth;
    targetEl.classList.add('is-jump');
    const owner = ctx;
    setTimeout(() => { if (ctx === owner) owner.jumping = false; }, 450);
    setTimeout(() => { if (targetEl.isConnected) targetEl.classList.remove('is-jump'); }, 1100);
  };
  A['th-native-copy'] = function (el) {
    if (!ctx) return;
    const state = nativeTranscript(M.session(ctx.id));
    const holder = el.closest('[data-native-source]');
    if (!state || !holder || holder.dataset.nativeSource !== state.sourceId) return;
    const m = state && (state.messages || []).find((item) => nativeMessageKey(item) === el.dataset.nativeKey);
    if (m) copyText(m.text || '').then(() => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: true, doneLabel: '已复制' });
      MH.toast('已复制', { icon: 'check-circle', tone: 'ok' });
    }).catch(() => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: false });
      MH.toast('复制失败', { icon: 'alert-circle', tone: 'err' });
    });
  };
  A['th-native-earlier'] = () => loadNativeHistory({ more: true });
  A['th-native-refresh'] = () => loadNativeHistory({ reset: true });
  A['th-native-source'] = function (el) {
    if (!ctx || typeof M.selectNativeTranscript !== 'function') return;
    const owner = ctx, s = M.session(owner.id), state = nativeTranscript(s);
    MH.menu.open(el, { label: '原生记录来源', items: nativeSources(s).map((source) => ({ id: source.id, title: MH.engineName(source.engine), desc: source.relocated ? '迁移前 · ' + source.project : '', checked: !!(state && state.sourceId === source.id), icon: MH.tile(source.engine, 20) })),
      onSelect(item) { if (ctx !== owner) return; owner.holdHistory = false; owner.follow = true; owner.stick = false; owner.nativeReadError = false;
        Promise.resolve(M.selectNativeTranscript(owner.id, item.id)).catch(() => { if (ctx === owner) owner.nativeReadError = true; }).finally(() => { if (ctx === owner) schedule(); }); } });
  };
  A['th-steer-reply'] = function (el) {
    if (!revealReply(el.dataset.mid)) MH.toast('未找到这条追加消息对应的回复');
  };
  A['th-reuse'] = function (el) {
    if (!ctx) return;
    const s = M.session(ctx.id);
    const m = s && threadMessages(s).find((x) => x.id === el.dataset.mid);
    if (m && ctx.composer) {
      const clean = MH.msg && typeof MH.msg.stripMemberBrief === 'function' ? MH.msg.stripMemberBrief(m.text || '', s) : (m.text || '');
      if (m.steer && m.steerRequestId && ctx.composer.restoreFollowup) ctx.composer.restoreFollowup(m, clean);
      else if (typeof ctx.composer.restoreDraft === 'function') ctx.composer.restoreDraft(clean, m.attachments || [], { literalBody: m.literalBody === true });
      else ctx.composer.setText(clean);
    }
  };
  A['th-queued-guide'] = async function (el) {
    if (!ctx || !el) return;
    const taskId = el.dataset.task;
    if (!taskId || queuedActionBusy.has(taskId)) return;
    const mode = el.dataset.guideMode || '';
    const turnId = el.dataset.turnId || '';
    queuedActionBusy.set(taskId, 'guide');
    patch(false);
    try {
      if (mode === 'native' && typeof M.steerQueued === 'function') {
        const result = await M.steerQueued(taskId, turnId || undefined);
        if (result && result.task && result.task.steerDelivery && result.task.steerDelivery.state === 'unknown') {
          MH.toast('补充结果待核对，不会重复发送', { icon: 'info' });
        }
      } else if (typeof M.guideQueued === 'function') {
        await M.guideQueued(taskId);
      }
    } catch (err) {
      if (MH.toast) MH.toast((err && err.message) || '立即补充尚未确认，请稍后核对', { icon: 'info' });
    } finally {
      queuedActionBusy.delete(taskId);
      patch(false);
    }
  };
  A['th-queued-recall'] = async function (el) {
    if (!ctx || !el) return;
    const taskId = el.dataset.task;
    const mid = el.dataset.mid;
    if (!taskId || queuedActionBusy.has(taskId)) return;
    const s = M.session(ctx.id);
    const m = s && mid ? threadMessages(s).find((x) => x && x.id === mid) : null;
    queuedActionBusy.set(taskId, 'recall');
    patch(false);
    try {
      if (typeof M.recallQueued === 'function') {
        await M.recallQueued(taskId);
      } else if (ctx.composer && typeof ctx.composer.recallQueued === 'function') {
        await ctx.composer.recallQueued(taskId);
      } else if (typeof M.cancelTask === 'function') {
        await M.cancelTask(taskId);
        const ta = ctx.composer && ctx.composer.el ? ctx.composer.el.querySelector('textarea') : null;
        const hasDraft = Boolean((ta && ta.value && ta.value.trim()) || (ctx.composer && ctx.composer.state && ((ctx.composer.state.files || []).length || (ctx.composer.state.refs || []).length)));
        if (m && ctx.composer && !hasDraft) {
          const clean = MH.msg && typeof MH.msg.stripMemberBrief === 'function' ? MH.msg.stripMemberBrief(m.text || '', s) : (m.text || '');
          if (typeof ctx.composer.restoreDraft === 'function') ctx.composer.restoreDraft(clean, m.attachments || [], { literalBody: m.literalBody === true });
          else if (typeof ctx.composer.setText === 'function') ctx.composer.setText(clean);
          if (MH.toast) MH.toast('已撤回到输入框');
        } else if (MH.toast) {
          MH.toast('已撤回待发送消息');
        }
      }
    } catch (err) {
      if (MH.toast) MH.toast((err && err.message) || '撤回失败，请稍后重试', { icon: 'info' });
    } finally {
      queuedActionBusy.delete(taskId);
      patch(false);
    }
  };
  A['th-latest'] = function () { if (!ctx) return; ctx.holdHistory = false; ctx.follow = true; ctx.scroll.scrollTo({ top: ctx.scroll.scrollHeight, behavior: smooth() }); setLatestVisible(false); };
  A['th-open-file'] = function (el, e) {
    if (e && e.stopPropagation) e.stopPropagation();
    if (e && e.preventDefault) e.preventDefault();
    const holder = el.closest && el.closest('[data-file-owner]');
    const data = holder && holder.dataset;
    if (!data || !data.fileOwner || !el.dataset.path) { MH.toast('无法确认文件所属会话'); return; }
    const owner = M.session(data.fileOwner);
    if (!owner || !owner.project || data.fileProject !== owner.project) { MH.toast('文件所属项目已变化，请重新读取'); return; }
    if (!MH.panel || typeof MH.panel.openFile !== 'function') { MH.toast('文件预览尚未就绪'); return; }
    const number = value => /^\d+$/.test(value || '') && Number(value) > 0 && Number.isSafeInteger(Number(value)) ? Number(value) : null;
    const locator = { ownerSessionId: data.fileOwner, project: data.fileProject, path: el.dataset.path, resolve: el.dataset.fileResolve === 'basename' ? 'basename' : null, line: number(el.dataset.line), col: number(el.dataset.col),
      revision: el.dataset.fileRevision || data.fileRevision || null, source: el.dataset.fileSource || data.fileSource || 'workspace', nativeSourceId: data.fileNativeSource || null,
      nativeSourceRevision: data.fileNativeRevision || null, nativeId: data.fileNativeId || null, artifactId: el.dataset.artifactId || null };
    const options = { panelSessionId: ctx && ctx.id || data.fileOwner, snapshot: el.dataset.action === 'th-open-file-snapshot' };
    // Only a message link can offer to open an external file. Never persist this with a tab.
    if (e && e.type === 'click' && el.dataset.action === 'th-open-file' && data.mid) options.messageId = data.fileMessageId || data.mid;
    MH.panel.openFile(locator, options);
  };
  A['th-open-file-snapshot'] = A['th-open-file'];
  A['th-panel'] = function () {
      if (!ctx || !MH.panel) return;
      /* 分屏：走总右栏绑定（点哪格切哪格）；非分屏仍用面板自身 toggle */
      if (MH.split && MH.split.requestDock && MH.split.count && MH.split.count() > 1) {
        const pane = (MH.split.focused && typeof MH.split.focused === 'function') ? MH.split.focused() : 0;
        /* 主文档里的线程一定是窗格 0；embed 走 postMessage，不会进这里 */
        MH.split.requestDock(0, ctx.id, null, true);
      } else MH.panel.toggle(ctx.id);
    };
  A['th-open-changes'] = function (el) {
    const holder = el.closest && el.closest('[data-file-owner]'), data = holder && holder.dataset;
    if (!data || !data.fileOwner || !M.session(data.fileOwner)) { MH.toast('无法确认改动所属会话'); return; }
    if (!MH.panel || typeof MH.panel.openChanges !== 'function') { MH.toast('变更预览尚未就绪'); return; }
    MH.panel.openChanges({ ownerSessionId: data.fileOwner, project: data.fileProject, messageId: el.dataset.mid, path: el.dataset.path || null }, { panelSessionId: ctx && ctx.id || data.fileOwner });
  };
  // 完成卡片上的「撤销」：和变更页签同一个确认流程
  A['th-revert'] = function (el) {
    const holder = el.closest && el.closest('[data-file-owner]'), owner = holder && holder.dataset.fileOwner;
    if (!owner || !M.session(owner)) { MH.toast('无法确认改动所属会话'); return; }
    if (MH.panel && MH.panel.revert) MH.panel.revert(owner, el);
  };
  // 撤销记录：打开变更页签并定位到被撤销的那一轮
  A['th-open-revert'] = function (el) { if (ctx && MH.panel) MH.panel.open(ctx.id, 'changes', el.dataset.mid ? { mid: el.dataset.mid } : {}); };
  // 对话内联浏览器状态行：一键打开或聚焦右栏原生浏览器
  A['th-open-browser'] = function () { if (ctx && MH.panel) MH.panel.open(ctx.id, 'browser'); };

  /** 交给其他智能体：先选人，再在弹窗里看交接说明（后端按原始任务、补充要求、这条回复和涉及的文件生成），
      可以加补充要求、直接改说明；确认后新开一轮，由对方接手。 */
  const RELAY_INTENTS = [
    { id: 'continue', title: '接着完成', icon: 'arrow-right', text: (from) => '请接着上面 ' + from + ' 的结果继续完成任务。先简要说明你准备怎么做。' },
    { id: 'review', title: '审查结果', icon: 'shield-check', text: (from) => '请审查上面 ' + from + ' 的结果和改动：按「必须修改 / 建议 / 可忽略」列出问题，并说明理由。只读，不要修改文件。' },
    { id: 'test', title: '补充测试', icon: 'bug', text: (from) => '请为上面 ' + from + ' 的改动补充或运行测试，报告结果。不要为了通过而修改断言。' },
    { id: 'alt', title: '另一种方案', icon: 'split', text: (from) => '请针对同一个任务，独立给出另一种方案，并和上面 ' + from + ' 的方案做对比。' }
  ];
  A['th-relay'] = function (el) {
    if (!ctx) return;
    const s = M.session(ctx.id);
    const m = s && (s.messages || []).find((x) => x.id === el.dataset.mid);
    if (!m) return;
    const agents = M.agents().filter((a) => a.id !== m.engine && a.state !== 'missing');
    if (!agents.length) { MH.toast('没有其他可用的智能体'); return; }
    MH.menu.open(el, {
      width: 300, label: '交给其他智能体', items: [{ type: 'label', title: '交给谁' }].concat(agents.map((a) => ({
        id: a.id, title: a.name, icon: MH.tile(a.id, 22), desc: a.state === 'ok' ? (a.harness && a.harness.tagline) || a.version || '已就绪' : a.note
      }))),
      onSelect: (it) => setTimeout(() => handoffDialog(s.id, m, it.id), 0)
    });
  };
  function handoffDialog(sid, m, toEngine) {
    const from = MH.engineName(m.engine), to = MH.engineName(toEngine);
    const pi = toEngine === 'pi';
    const session = pi && M.session ? M.session(sid) : null;
    const binding = pi && M.piBindingLocked && M.piBindingLocked(session) ? session.piBinding || session : null;
    const piModes = () => {
      const caps = M.capabilities ? M.capabilities('pi') || {} : {};
      return ['read-only', 'project'].filter((mode) => !Array.isArray(caps.executionModes) || caps.executionModes.includes(mode));
    };
    const tid = MH.uid ? MH.uid('ho') : 'ho-text';
    const body =
      (pi ? '<div class="ho-pi-source"><label class="field"><span class="field-label">模型来源</span><select class="select" data-ho-source disabled><option value="">正在读取模型来源…</option></select></label>' +
        '<label class="field"><span class="field-label">模型</span><select class="select" data-ho-model disabled><option value="">先选择模型来源</option></select></label>' +
        '<label class="field"><span class="field-label">执行方式</span><select class="select" data-ho-mode' + (binding ? ' disabled' : '') + '><option value="">选择执行方式</option>' + piModes().map((mode) => '<option value="' + mode + '"' + (binding && binding.executionMode === mode ? ' selected' : '') + '>' + (mode === 'read-only' ? '只读' : '可修改项目') + '</option>').join('') + '</select></label>' +
        '<p class="field-hint">' + (binding ? '此 Pi 会话已绑定来源、模型及执行方式，交接沿用原绑定。' : '请明确选择来源、已启用模型及执行方式。Pi 应用工具限制不等同于操作系统沙箱。') + '</p></div>' : '') +
      '<div class="ho-intents" role="group" aria-label="常用要求">' + RELAY_INTENTS.map((x) =>
        '<button class="chip ho-intent" type="button" data-intent="' + x.id + '" aria-pressed="false">' + MH.icon(x.icon) + esc(x.title) + '</button>').join('') + '</div>' +
      '<label class="field"><span class="field-label">补充要求<span class="ho-opt">可选，会写进交接说明</span></span>' +
      '<textarea class="textarea ho-extra" rows="2" placeholder="' + esc('想让 ' + to + ' 特别注意什么') + '"></textarea></label>' +
      '<div class="field"><div class="ho-label-row"><label class="field-label" for="' + tid + '">交接说明</label><span class="ho-note" aria-live="polite"></span></div>' +
      '<textarea class="textarea ho-text" id="' + tid + '" rows="10" spellcheck="false" aria-busy="true" placeholder="正在生成交接说明…"></textarea></div>' +
      '<div class="ho-images field-hint" aria-live="polite">正在核对原图…</div>' +
      '<div class="ho-capabilities field" hidden></div>' +
      '<div class="ho-files" hidden></div><div class="ho-err" role="alert" hidden></div>';
    const foot = '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
      '<button class="btn btn-primary ho-ok" type="button" data-ok disabled>交给 ' + esc(to) + '</button>';
    // 关闭（Esc、取消、点遮罩、确认后）焦点回到打开它的「交给其他智能体」按钮；这条回复期间重绘过也按选择器重新找
    const opener = '[data-action="th-relay"][data-mid="' + CSS.escape(m.id) + '"]';
    MH.modal({
      title: '交给 ' + to, width: 620, className: 'ho-modal', body, foot,
      desc: '新开一轮，由 ' + to + ' 接着 ' + from + ' 这一轮的结果继续。下面的交接说明会作为这一轮的开头，可以修改。',
      onClose() { const b = document.querySelector(opener); if (b) b.focus({ preventScroll: true }); },
      onMount(dlg, close) {
        const $ = (sel) => dlg.querySelector(sel);
        const extraEl = $('.ho-extra'), textEl = $('.ho-text'), noteEl = $('.ho-note'), filesEl = $('.ho-files'), imagesEl = $('.ho-images'), errEl = $('.ho-err'), okBtn = $('.ho-ok');
        const sourceEl = pi ? $('[data-ho-source]') : null, modelEl = pi ? $('[data-ho-model]') : null, modeEl = pi ? $('[data-ho-mode]') : null;
        const st = { auto: '', edited: false, seq: 0, shownExtra: null, busy: false, timer: 0, sourcesLoading: pi, sourceRevision: null, sourceError: '', previewReady: false, omitImages: false, imageAttachmentIds: [], imageSelectionDigest: null };
        const selectedSource = () => (M.modelSources || []).find((source) => source.id === sourceEl.value);
        const capabilityBox = $('.ho-capabilities');
        const requirements = { skillNames: [], mcpServerNames: [] };
        let capabilityCatalog;
        const showCapabilities = async (evidence) => {
          if (!evidence) return;
          const selected = { skillNames: [...new Set([...(evidence.selected?.skillNames || []), ...(evidence.readSkillNames || [])])],
            mcpServerNames: evidence.selected?.mcpServerNames || [] };
          if (!selected.skillNames.length && !selected.mcpServerNames.length) return;
          const scope = { sessionId: sid, engine: toEngine, project: M.session(sid)?.project };
          let catalog;
          try {
            capabilityCatalog ||= MH.api.post('/api/capability-catalog/prepare', scope);
            catalog = await capabilityCatalog;
          }
          catch (error) {
            if (dlg.isConnected) {
              capabilityBox.hidden = false;
              capabilityBox.textContent = '目标工具目录暂不可用，可以继续交接成果。' + (error.message || '');
            }
            capabilityCatalog = null;
            return;
          }
          if (!dlg.isConnected) return;
          const rows = [];
          for (const [field, entries] of [['skillNames', catalog.skills], ['mcpServerNames', catalog.mcp]]) {
            for (const name of selected[field] || []) {
              const item = (entries || []).find(entry => entry.name === name);
              const available = item?.available === true;
              const caption = item?.displayName || (name.startsWith('mhcap_') ? '来源专用' + (field === 'skillNames' ? '技能' : '工具') : name);
              rows.push('<label class="field-hint"><input type="checkbox" data-ho-cap="' + field + '" value="' + esc(name) + '"'
                + (available ? '' : ' disabled') + (requirements[field].includes(name) ? ' checked' : '') + '> '
                + esc(caption) + (available ? '' : ' · ' + esc(item?.reason || '当前智能体不可用')) + '</label>');
            }
          }
          capabilityBox.innerHTML = '<span class="field-label">接手时需要重用的能力</span>' + rows.join('');
          capabilityBox.hidden = !rows.length;
        };
        capabilityBox.addEventListener('change', event => {
          const input = event.target;
          const field = input.dataset.hoCap;
          if (st.busy || !Object.hasOwn(requirements, field) || input.disabled) return;
          requirements[field] = requirements[field].filter(name => name !== input.value);
          if (input.checked) requirements[field].push(input.value);
          preview();
        });
        const sourceProblem = () => {
          if (!pi) return '';
          if (st.sourcesLoading) return '正在读取模型来源';
          if (st.sourceError) return st.sourceError;
          if (!piModes().includes(modeEl.value)) return '请明确选择 Pi 支持的执行方式';
          if (binding && modeEl.value !== binding.executionMode) return '此 Pi 会话的执行方式已绑定，请新建会话后更换';
          const source = selectedSource();
          if (!source) return '请选择有效的模型来源';
          if (!Number.isInteger(st.sourceRevision) || st.sourceRevision < 1) return '模型来源版本无效，请重新保存来源';
          if (source.revision !== st.sourceRevision) return '模型来源已更新，请重新选择来源和模型';
          if (!modelEl.value || !(source.models || []).some((model) => (typeof model === 'string' ? model : model.id) === modelEl.value)) return '请选择这个来源中已启用的模型';
          return '';
        };
        const updateSubmit = () => { okBtn.disabled = st.busy || !st.previewReady || !textEl.value.trim() || !!sourceProblem(); };
        const note = () => {
          noteEl.innerHTML = st.edited ? '你改过说明，补充要求不再自动写进去 · <button class="link-btn ho-reset" type="button">恢复自动生成</button>' : '';
        };
        const fail = (msg, fallback) => {
          errEl.hidden = false;
          errEl.innerHTML = MH.icon('alert-circle', 'ic-sm') + '<span>' + esc(msg) + '</span>' +
            (fallback ? '<button class="link-btn ho-fallback" type="button">改在输入框里写</button>' : '');
        };
        const preview = () => {
          const extra = extraEl.value.trim();
          const seq = ++st.seq;
          st.previewReady = false;
          st.imageSelectionDigest = null;
          imagesEl.textContent = '正在核对原图…';
          updateSubmit();
          textEl.setAttribute('aria-busy', 'true');
          M.handoffPreview(sid, { sourceMessageId: m.id, toEngine, extraText: extra,
            ...(requirements.skillNames.length || requirements.mcpServerNames.length ? { requirements } : {}),
            ...(st.omitImages ? { imageAttachmentIds: [] } : {}) }).then((r) => {
            if (seq !== st.seq || !dlg.isConnected) return;
            if (!Array.isArray(r?.imageAttachmentIds) || typeof r.imageSelectionDigest !== 'string' || !r.imageSelectionDigest) throw new Error('原图选择核对未完成，请刷新后重试');
            st.imageAttachmentIds = r.imageAttachmentIds.slice();
            st.imageSelectionDigest = r.imageSelectionDigest;
            st.previewReady = true;
            showCapabilities(r.sourceCapabilities);
            imagesEl.innerHTML = st.imageAttachmentIds.length ? '将带 ' + st.imageAttachmentIds.length + ' 张原图 · <button class="link-btn ho-images-clear" type="button">取消附图</button>' : '未选原图';
            st.auto = String((r && r.text) || '');
            st.shownExtra = extra;
            if (!st.edited) textEl.value = st.auto;
            textEl.setAttribute('aria-busy', 'false');
            const refs = (r && r.fileRefs) || [];
            filesEl.hidden = !refs.length;
            filesEl.innerHTML = refs.length ? '<span class="ho-files-label">涉及的文件</span>' + refs.slice(0, 8).map((f) => '<span class="ho-file mono" title="' + esc(f) + '">' + esc(MH.basename(f)) + '</span>').join('') +
              (refs.length > 8 ? '<span class="ho-files-more">等 ' + refs.length + ' 个</span>' : '') : '';
            if (st.sourceError) fail(st.sourceError); else errEl.hidden = true;
            updateSubmit();
          }).catch((err) => {
            if (seq !== st.seq || !dlg.isConnected) return;
            textEl.setAttribute('aria-busy', 'false');
            imagesEl.textContent = '原图选择未核对';
            if (!st.auto && !textEl.value) textEl.placeholder = '没能生成交接说明';
            fail('没能生成交接说明：' + (err.message || '请稍后再试'), !st.auto);
            updateSubmit();
          });
        };
        extraEl.addEventListener('input', () => {
          MH.$$('.ho-intent', dlg).forEach((b) => b.setAttribute('aria-pressed', 'false'));
          if (st.edited) return;
          clearTimeout(st.timer);
          st.timer = setTimeout(preview, 380);
        });
        textEl.addEventListener('input', () => { st.edited = textEl.value !== st.auto; note(); updateSubmit(); });
        if (pi) {
          const changeSource = () => {
            const source = selectedSource();
            st.sourceRevision = binding ? binding.sourceConnectionRevision : source ? source.revision : null;
            modelEl.value = binding ? binding.model || '' : '';
            modelEl.innerHTML = '<option value="">选择模型</option>' + ((source && source.models) || []).map((model) => {
              const entry = typeof model === 'string' ? { id: model } : model;
              return '<option value="' + esc(entry.id) + '"' + (binding && binding.model === entry.id ? ' selected' : '') + '>' + esc(entry.name || entry.id) + '</option>';
            }).join('');
            modelEl.disabled = !!binding || st.busy || !source;
            errEl.hidden = true;
            updateSubmit();
          };
          sourceEl.addEventListener('change', changeSource);
          modelEl.addEventListener('change', () => { errEl.hidden = true; updateSubmit(); });
          modeEl.addEventListener('change', () => { errEl.hidden = true; updateSubmit(); });
          modeEl.value = binding ? binding.executionMode || '' : '';
          modeEl.disabled = !!binding;
          M.loadModelSources().then(() => {
            if (!dlg.isConnected) return;
            sourceEl.innerHTML = '<option value="">选择模型来源</option>' + (M.modelSources || []).map((source) => '<option value="' + esc(source.id) + '">' + esc((source.name || source.id) + ' · v' + source.revision) + '</option>').join('');
            sourceEl.value = binding ? binding.sourceConnectionId || '' : '';
            sourceEl.disabled = !!binding;
            if (binding) changeSource();
          }).catch((err) => {
            if (dlg.isConnected) { st.sourceError = '无法读取模型来源：' + (err.message || '请关闭后重试'); fail(st.sourceError); }
          }).finally(() => { if (dlg.isConnected) { st.sourcesLoading = false; updateSubmit(); } });
        }
        dlg.addEventListener('click', (e) => {
          if (e.target.closest('.ho-images-clear')) {
            if (st.busy) return;
            st.omitImages = true; clearTimeout(st.timer); preview(); return;
          }
          const intent = e.target.closest('.ho-intent');
          if (intent) {
            const x = RELAY_INTENTS.find((r) => r.id === intent.dataset.intent);
            const on = intent.getAttribute('aria-pressed') !== 'true';
            MH.$$('.ho-intent', dlg).forEach((b) => b.setAttribute('aria-pressed', String(b === intent && on)));
            extraEl.value = on && x ? x.text(from) : '';
            if (!st.edited) { clearTimeout(st.timer); preview(); }
            return;
          }
          if (e.target.closest('.ho-reset')) { st.edited = false; textEl.value = st.auto; note(); clearTimeout(st.timer); preview(); textEl.focus(); return; }
          if (e.target.closest('.ho-fallback')) {
            close();
            if (ctx && ctx.composer) { ctx.composer.setTarget({ kind: 'agent', id: toEngine }, true); ctx.composer.setText(RELAY_INTENTS[0].text(from)); }
          }
        });
        const submit = async () => {
          if (st.busy || okBtn.disabled) return;
          const text = textEl.value.trim();
          if (!text) { fail('交接说明不能为空'); return; }
          const extra = extraEl.value.trim();
          const body = { sourceMessageId: m.id, toEngine, extraText: extra, imageAttachmentIds: st.imageAttachmentIds.slice(), imageSelectionDigest: st.imageSelectionDigest };
          if (requirements.skillNames.length || requirements.mcpServerNames.length) {
            body.requirements = { skillNames: requirements.skillNames.slice(), mcpServerNames: requirements.mcpServerNames.slice() };
          }
          if (pi) Object.assign(body, { sourceConnectionId: sourceEl.value, sourceConnectionRevision: st.sourceRevision, model: modelEl.value, executionMode: modeEl.value });
          // 改过说明，或补充要求已经写进看到的说明：照原样发出去；补充要求还没来得及写进去时由后端重新生成
          if (st.edited || st.shownExtra === extra) body.text = textEl.value;
          st.busy = true;
          okBtn.disabled = true;
          if (pi) { sourceEl.disabled = true; modelEl.disabled = true; modeEl.disabled = true; }
          okBtn.innerHTML = '<span class="spinner spinner-sm"></span>正在交给 ' + esc(to);
          try {
            if (pi) {
              await M.loadModelSources();
              if (!dlg.isConnected) return;
              const problem = sourceProblem();
              if (problem) throw new Error(problem);
            }
            await M.handoff(sid, body);
            close();
            if (ctx && ctx.id === sid) ctx.stick = true;
            MH.toast('已交给 ' + to + '，新的一轮已排队', { icon: 'check-circle' });
          } catch (err) {
            if (!dlg.isConnected) return;
            st.busy = false;
            if (pi) { sourceEl.disabled = !!binding; modelEl.disabled = !!binding || !selectedSource(); modeEl.disabled = !!binding; }
            updateSubmit();
            okBtn.textContent = '交给 ' + to;
            fail(err.message || '没能交接，请稍后再试');
          }
        };
        okBtn.addEventListener('click', submit);
        dlg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } });
        preview();
      }
    });
  }
  A['th-steps'] = function (el) {
    if (!ctx) return;
    const s = M.session(ctx.id);
    const prog = M.workflowProgress(s) || lastWorkflowProgress(s);
    if (!prog) return;
    const wf = prog.workflow;
    const items = [{ type: 'label', title: wf.name || '协作团队' }].concat(wf.steps.map((x, i) => ({
      id: String(i), title: (i + 1) + '. ' + (x.role || x.title || MH.engineName(x.engine)), desc: MH.engineName(x.engine) + ' · ' + (i === prog.index && wf.status !== 'completed' ? '当前 · ' : '') + (STEP_STATE[x.status] || x.status),
      checked: i === prog.index,
      icon: MH.tile(x.engine, 22, x.status === 'running' ? 'is-running' : ''),
      meta: x.status === 'completed' ? MH.icon('check-circle', 'is-ok') : x.status === 'failed' ? MH.icon('x-circle', 'is-err') : x.status === 'running' ? '<span class="spinner spinner-sm"></span>' : ''
    })));
    MH.menu.open(el, {
      width: 300, label: '团队进度', items, onSelect: (it) => {
        jumpToStep(wf.id, +it.id);
      }
    });
  };

  /* ================= 步骤定位 ================= */
  const chatHash = (sid) => '#/task/' + encodeURIComponent(sid);
  /** 把某条回复滚到视口上方（历史消息）或活跃末尾（进行中/等待中长回复）并闪一下 */
  function revealReply(mid, latest = false) {
    if (!ctx || !mid) return false;
    const info = latest ? (ctx.railInfos || []).find((x) => x.liveMid === mid) : null;
    if (ctx.lanesActive && ctx.lanes) {
      const laneTarget = ctx.lanes.querySelector('[data-block="' + CSS.escape(mid) + '"]');
      if (laneTarget) {
        const laneEl = laneTarget.closest('.th-lane');
        const lane = laneEl && ctx.laneMap.get(laneEl.dataset.laneMember);
        if (lane) {
          const focusEl = latest ? liveFocusTarget(laneTarget, info && info.state) : laneTarget;
          const top = computeScrollTop(lane.scrollEl, focusEl, latest ? 'latest' : 'start');
          const nearBottom = latest && (lane.scrollEl.scrollHeight - top - lane.scrollEl.clientHeight < 90);
          lane.holdHistory = !nearBottom; lane.follow = nearBottom;
          lane.scrollEl.scrollTo({ top, behavior: smooth() });
          laneTarget.classList.remove('is-jump'); void laneTarget.offsetWidth; laneTarget.classList.add('is-jump');
          setTimeout(() => laneTarget.classList.remove('is-jump'), 1500);
          return true;
        }
      }
      return false;
    }
    const session = M.session(ctx.id);
    if (ctx.backfillEnd > 0) {
      ctx.backfillEnd = 0;
      if (ctx.backfillRaf) { cancelAnimationFrame(ctx.backfillRaf); ctx.backfillRaf = 0; }
      patch();
    }
    const index = session ? threadMessages(session).findIndex((m) => m.id === mid) : -1;
    if (index >= 0 && index < ctx.historyStart) { ctx.historyStart = Math.max(0, index - 1); ctx.historyExpanded = true; patch(false, 'history:earlier'); }
    const target = ctx.list.querySelector('[data-block="' + CSS.escape(mid) + '"]');
    if (!target) return false;
    const focusEl = latest ? liveFocusTarget(target, info && info.state) : target;
    const top = scrollToEl(focusEl, latest ? 'latest' : 'start');
    const nearBottom = latest && (ctx.scroll.scrollHeight - top - ctx.scroll.clientHeight < 90);
    ctx.holdHistory = !nearBottom; ctx.follow = nearBottom; ctx.stick = false;
    target.classList.remove('is-jump'); void target.offsetWidth; target.classList.add('is-jump');
    setTimeout(() => target.classList.remove('is-jump'), 1500);
    scheduleOffscreenLive();
    return true;
  }
  /** 跳回对话里这一步的回复：并行小组成员打开成员自己的页面 */
  function jumpToStep(wfId, i) {
    if (!ctx) return;
    const wf = M.workflow(wfId), x = wf && wf.steps[i];
    if (!x) return;
    if (x.sessionId && x.sessionId !== ctx.id) { MH.go('#/task/' + encodeURIComponent(x.sessionId)); return; }
    const task = x.taskId ? M.task(x.taskId) : null;
    const mid = task && task.responseMessageId;
    if (!mid) { MH.toast(x.status === 'pending' || x.status === 'queued' ? '第 ' + (i + 1) + ' 步还没开始' : '第 ' + (i + 1) + ' 步还没有回复'); return; }
    if (!revealReply(mid)) MH.toast('没有在对话里找到这一步的回复');
  }
  A['th-rail-toggle'] = function (el) {
    if (!ctx || !el.dataset.key) return;
    const key = el.dataset.key;
    ctx.ui[key] = el.getAttribute('aria-expanded') !== 'true';
    const blockEl = el.closest('[data-block]');
    if (!blockEl) { schedule(); return; }
    const h0 = blockEl.getBoundingClientRect().height, top = ctx.scroll.scrollTop;
    patch(false, key);
    ctx.scroll.scrollTop = top;
    const rec = ctx.cache.get(key);
    if (rec) motion().height(rec.el, h0);
  };
  // 轨道节点：点击跳到对话里那一步的回复
  A['tr-jump'] = function (el) {
    if (!ctx) return;
    jumpToStep(el.dataset.wf, +el.dataset.i);
  };
  A['th-more'] = async function (el) {
    if (!ctx) return;
    const s = M.session(ctx.id);
    if (!s) return;
    if (MH.sessionMenu) { MH.sessionMenu(el, s, { variant: 'thread' }); return; }
    let runtime, runtimeError = '';
    try { runtime = (await M.loadRuntimes()).find((r) => r.sessionId === s.id); }
    catch (error) { runtimeError = error.message; }
    if (!ctx || ctx.id !== s.id || !el.isConnected) return;
    const incompleteCleanup = (M.runtimeWarnings || []).some((warning) => warning.sessionId === s.id && warning.code === 'PROCESS_TREE_UNOBSERVED');
    const currentRuntimeLabel = runtime ? ({ idle: '空闲', running: '运行中', waiting_user: '等待用户操作', release_failed: '释放失败' }[runtime.state] || runtime.state) : '';
    const runtimeLabel = runtimeError ? '环境状态读取失败' : incompleteCleanup ? (currentRuntimeLabel ? currentRuntimeLabel + ' · 上次释放：' : '') + '主进程已退出，子进程覆盖未确认' : currentRuntimeLabel || '现在没有后台进程';
    MH.menu.open(el, {
      width: 220, align: 'end', label: '任务操作', items: [
        { id: 'rename', title: '重命名', icon: MH.icon('pencil') },
        { id: 'pin', title: s.pinned ? '取消置顶' : '置顶', icon: MH.icon('pin') },
        { id: 'export', title: '导出为 Markdown', icon: MH.icon('download') },
        { type: 'sep' },
        { id: 'release-runtime', title: '释放后台进程', icon: MH.icon('power'), disabled: !runtime || !['idle', 'release_failed'].includes(runtime.state), desc: runtimeError || (incompleteCleanup ? runtimeLabel : runtime ? runtimeLabel + ' · 释放后下次发送会重新启动，聊天记录不受影响' : '现在没有后台进程') },
        { type: 'sep' },
        { id: 'delete', title: '删除任务', icon: MH.icon('trash'), danger: true, disabled: !!s.busy, desc: s.busy ? '运行中的任务不能删除' : '' }
      ], onSelect: (it) => {
        if (it.id === 'rename') MH.renameSession(s);
        else if (it.id === 'pin') MH.toggleSessionPin ? MH.toggleSessionPin(s) : M.patchSession(s.id, { pinned: !s.pinned }).catch((err) => MH.toast(err.message));
        else if (it.id === 'export') { const a = document.createElement('a'); a.href = '/api/sessions/' + encodeURIComponent(s.id) + '/export?format=md'; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); }
        else if (it.id === 'release-runtime') M.releaseRuntime(s.id).then((result) => MH.toast(result && (result.cleanupVerified === false || result.warning === 'PROCESS_TREE_UNOBSERVED') ? '主进程已退出，子进程覆盖未确认' : '运行环境已释放，聊天记录仍保留'), (error) => MH.toast(error.status === 409 ? '环境正在运行或等待交互，暂不能释放' : error.message));
        else if (it.id === 'delete') MH.deleteSession(s);
      }
    });
  };

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return new Promise((res, rej) => {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy') ? res() : rej(); } catch (e) { rej(e); }
      ta.remove();
    });
  }
  MH.copyText = copyText;

  /* ================= 视图 ================= */
  const EMPTY_HTML = MH.icon('message') + '<b>这个任务还没有消息</b><span>在下面写下要做的事，派给一个智能体或协作团队。</span>';
  MH.views.task = {
    title: (p) => {
      const s = M.session(p.id);
      if (!s) return '任务';
      // 并行小组成员：「主任务名 · 角色」
      if (s.parentSessionId) { const parent = M.session(s.parentSessionId); return (parent ? (parent.title || '任务') + ' · ' : '') + childTitle(s).split(' · ')[0]; }
      return s.title || '新任务';
    },
    render: () =>
      '<div class="thread">' +
      '<header class="th-head"></header><div data-ssh-status></div>' +
      '<div class="th-mrail" hidden></div><div class="th-live-float" hidden></div><div class="th-outline" hidden></div>' +
      '<div class="th-scroll"><div class="th-col"><div class="th-list" aria-label="任务对话"></div><div class="sr-only" aria-live="polite" data-th-live-region></div>' +
      '<div class="th-empty" hidden>' + EMPTY_HTML + '</div></div></div>' +
      '<div class="th-lanes" hidden>' +
        '<button class="th-lanes-nav is-prev" type="button" data-action="th-lanes-step" data-dir="-1" aria-label="上一组并排成员" hidden>' +
          MH.icon('chevron-left', 'th-lanes-nav-ic') +
          '<span class="th-lanes-nav-meta" aria-hidden="true" hidden></span>' +
        '</button>' +
        '<div class="th-lanes-grid"></div>' +
        '<button class="th-lanes-nav is-next" type="button" data-action="th-lanes-step" data-dir="1" aria-label="下一组并排成员" hidden>' +
          MH.icon('chevron-right', 'th-lanes-nav-ic') +
          '<span class="th-lanes-nav-meta" aria-hidden="true" hidden></span>' +
        '</button>' +
      '</div>' +
      '<div class="th-foot"><button class="th-latest" type="button" data-action="th-latest" aria-label="回到最新" data-tip="回到最新" hidden>' + MH.icon('arrow-down', 'ic-sm') + '<span class="sr-only">回到最新</span></button><div class="th-col"><div class="th-status" hidden></div><div class="th-status" data-project-location role="status" hidden></div><div class="th-uq-dock" hidden></div><div class="th-composer"></div></div></div>' +
      '</div>',
    mount(host, p) {
      const s = M.session(p.id);
      if (!s) return;
      if (!uiStore.has(p.id)) uiStore.set(p.id, MH.msg && MH.msg.uiFor ? MH.msg.uiFor(p.id) : {});
      const memoKey = '#/task/' + p.id;
      const gotoAp = gotoAfterMount && gotoAfterMount.sid === p.id ? gotoAfterMount : null;
      gotoAfterMount = null;
      const stashed = blockDomCache.get(p.id);
      const warmCache = stashed && stashed.epoch === blockCacheEpoch ? stashed.cache : null;
      if (stashed) blockDomCache.delete(p.id);
      const pendingJump = gotoAp && gotoAp.kind === 'message' && gotoAp.id ? { id: String(gotoAp.id), expiresAt: Date.now() + 8000 } : null;
      ctx = {
        id: p.id, ui: uiStore.get(p.id), historyStart: null, historyExpanded: false,
        cache: warmCache || new Map(), coldDefer: !warmCache && MH.scrollMemo[memoKey] == null && !gotoAp, backfillEnd: 0, backfillRaf: 0,
        summaryStallTimer: 0, pendingScrollMemo: !pendingJump && s._summary && MH.scrollMemo[memoKey] != null ? MH.scrollMemo[memoKey] : null,
        pendingJump, mounting: false,
        headCache: '', barCache: '', dockCache: '', railCache: '', floatCache: '', outlineSig: '', outlineOpen: false, outlineTurns: [], dockActive: null, railInfos: [], lanesActive: false, laneMap: new Map(), floatRaf: 0,
        stick: false, holdHistory: false, nativePaging: false, userScrollUntil: 0, autoPageUntil: 0, live: host.querySelector('[data-th-live-region]'),
        threadEl: host.querySelector('.thread'), head: host.querySelector('.th-head'), mrail: host.querySelector('.th-mrail'), liveFloat: host.querySelector('.th-live-float'), outline: host.querySelector('.th-outline'),
        scroll: host.querySelector('.th-scroll'), list: host.querySelector('.th-list'),
        lanes: host.querySelector('.th-lanes'), lanesGrid: host.querySelector('.th-lanes-grid'),
        lanesPrev: host.querySelector('.th-lanes-nav.is-prev'), lanesNext: host.querySelector('.th-lanes-nav.is-next'),
        empty: host.querySelector('.th-empty'), bar: host.querySelector('.th-status'), dock: host.querySelector('.th-uq-dock'), latest: host.querySelector('.th-latest'), offs: []
      };
      const offDock = bindUserInputEvents(ctx.dock); if (offDock) ctx.offs.push(offDock);
      if (MH.sshUi) ctx.offs.push(MH.sshUi.mountStatus(host.querySelector('[data-ssh-status]'), p.id));
      const offList = bindUserInputEvents(ctx.list); if (offList) ctx.offs.push(offList);
      const onFoldEnd = (ev) => {
        const el = ev && ev.target;
        if (ev && ev.animationName === 'mh-th-fold-open' && el && el.classList && el.classList.contains('am-fold-body')) {
          el.classList.add('is-settled');
        }
      };
      host.addEventListener('animationend', onFoldEnd);
      ctx.offs.push(() => host.removeEventListener('animationend', onFoldEnd));
      if (MH.msg && MH.msg.bindImagePreviews) ctx.offs.push(MH.msg.bindImagePreviews(host));
      if (Number.isInteger(ctx.ui.historyStart)) { ctx.historyStart = ctx.ui.historyStart; ctx.historyExpanded = !!ctx.ui.historyExpanded; }
      if (p.sub === 'flow') { setTimeout(() => MH.go(chatHash(p.id), { replace: true }), 0); }
      ctx.composerHost = host.querySelector('.th-composer');
      syncHistoryComposer(s);
      M.watch(p.id);
      M.loadGit(s.project);
      if (hasNativeTranscript(s)) loadNativeHistory(shouldRefreshNativeHistory(s) ? { refresh: true } : undefined);
      // Model discovery is explicit in the composer. History navigation only subscribes.
      ctx.mounting = true;
      patch();
      ctx.mounting = false;
      let jumpedOnMount = false;
      if (ctx.pendingJump && !s._summary) {
        const jump = ctx.pendingJump;
        if (focusMessage(jump.id)) {
          ctx.pendingJump = null;
          jumpedOnMount = true;
        } else if (!Object.keys(s.groupLanes || {}).length) {
          ctx.pendingJump = null;
        }
      }
      // 滚动位置：回到这个标签页时恢复，否则停在最新（若已定位到指定搜索消息则保持定位）
      if (!jumpedOnMount) {
        if (MH.scrollMemo[memoKey] != null) ctx.scroll.scrollTop = MH.scrollMemo[memoKey];
        else ctx.scroll.scrollTop = ctx.scroll.scrollHeight;
        // 贴底跟随：在底部附近（<80px）时，内容或窗格尺寸变化都保持在最新；用户上翻后不跳
        ctx.follow = MH.scrollMemo[memoKey] == null || ctx.scroll.scrollHeight - ctx.scroll.scrollTop - ctx.scroll.clientHeight < 80;
      }
      const owner = ctx;
      mountProjectLocation(host, owner);
      if (window.ResizeObserver) {
        let roRaf = 0, roTypingQueued = false;
        const syncScrollBottom = () => {
          roRaf = 0;
          if (ctx !== owner) return;
          if (followsLatest(owner)) owner.scroll.scrollTop = owner.scroll.scrollHeight;
          if (owner.scroll.scrollHeight - owner.scroll.scrollTop - owner.scroll.clientHeight < LATEST_HIDE_DIST) setLatestVisible(false);
        };
        const foot = host.querySelector('.th-foot');
        let lastWideLanes = canUseLanes(owner.railInfos);
        let lastScrollW = -1;
        const ro = new ResizeObserver((entries) => {
          if (ctx !== owner) return;
          let scrollEntry = null;
          let allFootOrScroll = Boolean(foot && entries && entries.length > 0);
          for (let i = 0; i < (entries ? entries.length : 0); i++) {
            const e = entries[i];
            if (e.target === owner.scroll) scrollEntry = e;
            else if (e.target !== foot) allFootOrScroll = false;
          }
          let widthUnchanged = true;
          if (scrollEntry && scrollEntry.contentRect) {
            const w = Math.round(scrollEntry.contentRect.width);
            widthUnchanged = lastScrollW < 0 || w === lastScrollW;
            lastScrollW = w;
          }
          const onlyFoot = Boolean(allFootOrScroll && widthUnchanged);
          const typingFoot = Boolean(onlyFoot && typeof MH !== 'undefined' && MH && typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function');
          if (!typingFoot && owner.railInfos && owner.railInfos.length >= 2) {
            const nextWide = canUseLanes(owner.railInfos);
            if (nextWide !== lastWideLanes) {
              lastWideLanes = nextWide;
              schedule();
            }
            scheduleOffscreenLive();
          }
          if (!followsLatest(owner)) return;
          // 键入导致输入舱高度变化时让位当前输入帧，避免在 keystroke 同步触发全量重排
          if (typingFoot) {
            if (!roTypingQueued) {
              roTypingQueued = true;
              MH.afterTyping(() => {
                roTypingQueued = false;
                if (ctx === owner && followsLatest(owner) && !roRaf) roRaf = requestAnimationFrame(syncScrollBottom);
              });
            }
            return;
          }
          if (!roRaf) roRaf = requestAnimationFrame(syncScrollBottom);
        });
        ro.observe(ctx.scroll); ro.observe(ctx.list);
        if (ctx.threadEl) ro.observe(ctx.threadEl);
        if (foot) ro.observe(foot);
        ctx.offs.push(() => { if (roRaf) { cancelAnimationFrame(roRaf); roRaf = 0; } ro.disconnect(); });
      }
      // 标题栏平时没有分隔线，内容滚到它下面时才出现一条发丝线
      const threadEl = host.querySelector('.thread');
      let lastScrolled = null;
      const syncEdge = (top) => {
        if (!threadEl || ctx !== owner) return;
        const next = top > 2;
        if (next !== lastScrolled) { lastScrolled = next; threadEl.classList.toggle('is-scrolled', next); }
      };
      ctx.syncEdge = syncEdge;
      syncEdge(ctx.scroll.scrollTop);
      const onOutlineOutside = (e) => {
        if (ctx !== owner || !owner.outlineOpen || !owner.outline) return;
        if (!owner.outline.contains(e.target)) closeOutline();
      };
      const onOutlineKey = (e) => {
        if (ctx !== owner || !owner.outlineOpen) return;
        if (e.key === 'Escape') { e.preventDefault(); closeOutline(); }
      };
      document.addEventListener('pointerdown', onOutlineOutside, true);
      document.addEventListener('keydown', onOutlineKey);
      ctx.offs.push(() => {
        document.removeEventListener('pointerdown', onOutlineOutside, true);
        document.removeEventListener('keydown', onOutlineKey);
      });
      let st = null;
      const userIntent = (event) => {
        if (ctx !== owner) return;
        const now = Date.now();
        owner.userScrollUntil = now + 700;
        if (event.type === 'touchmove' || event.type === 'wheel' && event.deltaY < 0) owner.autoPageUntil = now + 700;
        if (event.type === 'wheel' && event.deltaY < 0 && owner.scroll.scrollHeight > owner.scroll.clientHeight + 1) {
          owner.holdHistory = true; owner.follow = false; owner.stick = false;
        }
      };
      owner.scroll.addEventListener('wheel', userIntent, { passive: true });
      owner.scroll.addEventListener('touchmove', userIntent, { passive: true });
      owner.scroll.addEventListener('pointerdown', userIntent, { passive: true });
      ctx.scroll.addEventListener('scroll', () => {
        if (ctx !== owner) return;
        const sTop = ctx.scroll.scrollTop, sH = ctx.scroll.scrollHeight, cH = ctx.scroll.clientHeight;
        const dist = sH - sTop - cH;
        const near = dist < 90;
        if (dist < LATEST_HIDE_DIST) setLatestVisible(false);
        if (near) ctx.stick = false;
        const now = Date.now();
        if (!ctx.jumping && !ctx.nativePaging) {
          if (now < ctx.userScrollUntil) ctx.holdHistory = !near;
          ctx.follow = !ctx.holdHistory && near;
          if (!ctx.follow && dist >= LATEST_SHOW_DIST) setLatestVisible(true);
        }
        if (sTop < 64 && now < owner.autoPageUntil) {
          const source = nativeTranscript(M.session(owner.id));
          if (source && !source.preview && !source.loading && !source.error && !source.stale && (source.hasMore || source.nextCursor)) loadNativeHistory({ more: true });
        }
        syncEdge(sTop);
        if (ctx.railInfos && ctx.railInfos.length >= 2) scheduleOffscreenLive();
        clearTimeout(st);
        st = setTimeout(() => { st = null; if (ctx && ctx.id === p.id) MH.scrollMemo[memoKey] = ctx.scroll.scrollTop; }, 120);
      }, { passive: true });
      ctx.offs.push(() => { if (st) { clearTimeout(st); st = null; } });
      // 选区收起后补上延后的重绘
      const onSel = () => {
        if (!ctx || !ctx.deferred) return;
        const activeContainer = ctx.lanesActive && ctx.lanes ? ctx.lanes : ctx.list;
        if (!selectingIn(activeContainer)) { ctx.deferred = false; schedule(); }
      };
      document.addEventListener('selectionchange', onSel);
      ctx.offs.push(() => document.removeEventListener('selectionchange', onSel));
      // 设置（自动收起等）或模型目录变化会影响已渲染的回复：整体重绘一次（全局监听已负责清空离屏缓存）
      ctx.offs.push(MH.on('settings', () => { if (ctx) { ctx.forceAll = true; schedule(); } }));
      // 团队成员改名、换头像：回复头部的成员身份跟着更新
      ctx.offs.push(MH.on('spaces', () => { if (ctx) { ctx.forceAll = true; schedule(); } }));
      // 并行小组成员（子会话与兄弟会话）的推送也会改变这一页（小组卡片、顶部智能体、状态条）
      const onSession = (x, urgent = false) => {
        const cur = M.session(p.id);
        const rootId = cur && cur.parentSessionId ? cur.parentSessionId : p.id;
        if (x && (x.id === p.id || x.id === rootId || x.parentSessionId === rootId)) schedule(urgent ? { urgent: true } : x);
      };
      ctx.offs.push(MH.on('session', onSession));
      ctx.offs.push(MH.on('session:urgent', s => { if (ctx === owner) onSession(s, true); }));
      ctx.offs.push(MH.on('swarm', (ev) => { if (ctx === owner && ev && ev.sid === p.id) schedule(); }));
      ctx.offs.push(MH.on('nativeTranscript', (event) => { if (ctx === owner && event && (event.sid === p.id || event.sessionId === p.id)) schedule(); }));
      if (MH.swarm && typeof MH.swarm.watch === 'function') {
        const initialS = M.session(p.id);
        if (initialS) MH.swarm.watch(initialS);
      }
      ctx.offs.push(MH.on('session-load', (sid) => { if (ctx === owner && (!sid || sid === p.id)) schedule(); }));
      let headOnlyRaf = 0;
      const scheduleHeadOnly = () => {
        if (ctx !== owner || headOnlyRaf || rafQueued) return;
        if (typingInProgress()) {
          if (typeof MH.afterTyping === 'function') MH.afterTyping(scheduleHeadOnly);
          return;
        }
        headOnlyRaf = requestAnimationFrame(() => {
          headOnlyRaf = 0;
          if (ctx !== owner || !owner.head) return;
          const cur = M.session(owner.id);
          if (!cur) return;
          const head = headHtml(cur);
          if (head !== owner.headCache) { owner.head.innerHTML = head; owner.headCache = head; }
        });
      };
      ctx.offs.push(() => { if (headOnlyRaf) { cancelAnimationFrame(headOnlyRaf); headOnlyRaf = 0; } });
      ctx.offs.push(MH.on('git', (proj) => {
        if (ctx !== owner) return;
        const cur = M.session(p.id);
        if (!proj || !cur || !cur.project || M.normPath(proj) === M.normPath(cur.project)) scheduleHeadOnly();
      }));
      if (ctx.relSig == null) ctx.relSig = threadRelevantSig(p.id);
      const scheduleIfRelevant = (ev) => {
        if (ctx !== owner) return;
        const nextSig = threadRelevantSig(p.id);
        if (nextSig === owner.relSig) return;
        owner.relSig = nextSig;
        schedule(ev && ev.urgent === true ? { urgent: true } : undefined);
      };
      ['sessions', 'tasks', 'workflows'].forEach((e) => ctx.offs.push(MH.on(e, scheduleIfRelevant)));
      ['connections', 'harnesses', 'modelSources'].forEach((e) => ctx.offs.push(MH.on(e, scheduleHeadOnly)));
      const sessionUsesEngine = (engine) => {
        if (!engine) return true;
        const cur = M.session(p.id);
        if (!cur) return false;
        if (cur.engine === engine) return true;
        if (Array.isArray(cur.messages) && cur.messages.some((m) => m && m.engine === engine)) return true;
        if (cur.spaceId && MH.spaces) {
          const sp = MH.spaces.byId(cur.spaceId);
          if (sp && Array.isArray(sp.members) && sp.members.some((m) => m && m.engine === engine)) return true;
        }
        return false;
      };
      ctx.offs.push(MH.on('models', (engine) => {
        if (ctx !== owner || !sessionUsesEngine(engine)) return;
        const c = M.models[engine];
        if (c && c.status === 'ready') ctx.forceAll = true;
        schedule();
      }));
      ctx.offs.push(MH.on('panel', (ev) => {
        if (!ctx) return;
        ctx.headCache = '';
        if (ev && ev.data) { schedule(); return; }
        const cur = M.session(ctx.id);
        if (cur && ctx.head) {
          const head = headHtml(cur);
          ctx.head.innerHTML = head;
          ctx.headCache = head;
        }
      }));
      // 悬停预热：移到顶部智能体或右栏按钮时静默预取额度/本机脱敏凭证/文件树，点开即出不转圈
      const onHeadHover = (e) => {
        const agBtn = e.target && e.target.closest && e.target.closest('.th-agent-btn');
        if (agBtn && agBtn.dataset.engine) {
          const eng = agBtn.dataset.engine;
          if (CRED_QUOTA_ENGINES.has(eng) && MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') MH.usagePeek.loadQuota(false, eng).catch(() => {});
          if (!M.harnessesAuthLoaded) ensureLocalAuthLoaded();
          return;
        }
        const pnBtn = e.target && e.target.closest && e.target.closest('.th-changes-btn');
        if (pnBtn && ctx && MH.panel && typeof MH.panel.prefetch === 'function') MH.panel.prefetch(ctx.id);
      };
      if (ctx.head) {
        ctx.head.addEventListener('pointerover', onHeadHover, { passive: true });
        ctx.offs.push(() => ctx.head && ctx.head.removeEventListener('pointerover', onHeadHover));
      }
      const focusTimer = setTimeout(() => {
        if (!ctx || ctx.id !== p.id) return;
        if (ctx.pendingJump || (gotoAp && gotoAp.kind === 'message')) return;
        if (gotoAp && (gotoAp.kind === 'userInput' ? focusUserInput(gotoAp.id) : gotoAp.kind === 'interaction' ? focusInteraction(gotoAp.id) : focusApproval(gotoAp.id))) return;
        const activeSel = window.getSelection && window.getSelection();
        if (activeSel && !activeSel.isCollapsed) return;
        if (MH.menu && typeof MH.menu.isOpen === 'function' && MH.menu.isOpen()) return;
        if (ctx.composer) ctx.composer.focus();
      }, 30);
      ctx.offs.push(() => clearTimeout(focusTimer));
    },
    unmount() {
      closeAgentCredPop();
      if (!ctx) return;
      ctx.questionVoices?.forEach((voice, card) => releaseQuestionVoice(card));
      if (streamThrottleTimer) { clearTimeout(streamThrottleTimer); streamThrottleTimer = 0; }
      typingDeferred = false;
      clearSummaryStallTimer(ctx);
      if (ctx.backfillRaf) { cancelAnimationFrame(ctx.backfillRaf); ctx.backfillRaf = 0; }
      if (ctx.floatRaf) { cancelAnimationFrame(ctx.floatRaf); ctx.floatRaf = 0; }
      if (ctx.floatTimer) { clearTimeout(ctx.floatTimer); ctx.floatTimer = 0; }
      if (ctx.laneMap) { ctx.laneMap.forEach((lane) => destroyLane(lane)); ctx.laneMap.clear(); }
      if (ctx.latest && ctx.latest._mhLeaveTimer) { clearTimeout(ctx.latest._mhLeaveTimer); ctx.latest._mhLeaveTimer = 0; }
      ctx.ui.historyStart = ctx.historyStart; ctx.ui.historyExpanded = ctx.historyExpanded;
      if (ctx.cache && ctx.cache.size > 0 && !ctx.forceAll && M.session(ctx.id)) {
        ctx.cache.forEach((rec) => {
          if (rec && rec.el) {
            rec.el.classList.remove('mh-enter', 'is-jump', 'is-flash');
            if (rec.el.parentNode) rec.el.remove();
          }
        });
        blockDomCache.delete(ctx.id);
        blockDomCache.set(ctx.id, { epoch: blockCacheEpoch, cache: ctx.cache });
        while (blockDomCache.size > BLOCK_DOM_CACHE_MAX) {
          blockDomCache.delete(blockDomCache.keys().next().value);
        }
      }
      ctx.offs.forEach((f) => f());
      if (MH.msg.releaseElapsedClock) MH.msg.releaseElapsedClock();
      if (ctx.composer) ctx.composer.destroy();
      M.unwatch();
      ctx = null;
    },
    update() { if (ctx) { const s = M.session(ctx.id); if (hasNativeTranscript(s)) loadNativeHistory(shouldRefreshNativeHistory(s) ? { refresh: true } : undefined); patch(); } }
  };
})();
