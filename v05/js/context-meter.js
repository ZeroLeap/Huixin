/* Current-context sample and per-turn billing are different measurements. This
   read-only view never estimates context from accumulated token bills. */
(function () {
  const MH = window.MH, M = MH.model, esc = MH.esc;
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const nullable = value => typeof value === 'string' && value ? value : null;
  const revision = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  const norm = value => { const s = String(value || '').replace(/\\/g, '/').replace(/\/+$/, ''); return /^(?:[A-Za-z]:|\/\/)/.test(s) ? s.toLowerCase() : s; };
  const usageFields = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens'];
  function projectBill(raw) {
    const usage = Object.fromEntries(usageFields.map(key => [key, count(raw[key])]));
    if (!usageFields.some(key => usage[key] !== null)) return null;
    const totals = MH.usagePeek?.turnAccounting?.(raw);
    usage.usageComplete = typeof raw.usageComplete === 'boolean' ? raw.usageComplete : null;
    usage.usageSource = nullable(raw.usageSource);
    usage.inputIncludesCached = typeof raw.inputIncludesCached === 'boolean' ? raw.inputIncludesCached : null;
    usage.promptInputTokens = totals ? totals.promptInputTokens : raw.inputIncludesCached === true ? usage.inputTokens : null;
    usage.freshInputTokens = totals ? totals.freshInputTokens : raw.inputIncludesCached === false ? usage.inputTokens : null;
    if (totals && usage.totalTokens === null) usage.totalTokens = totals.totalTokens;
    if (usage.usageSource === 'pi_turn') {
      // The SDK's placeholder zero is only a measured zero with a provider receipt.
      usage.cachedInputTokens = totals?.cachedInputTokens ?? null;
      usage.cacheWriteInputTokens = totals?.cacheWriteInputTokens ?? null;
    }
    return usage;
  }
  const sources = { acp_usage_update: '引擎报告', codex_last_usage: 'Codex 引擎报告（末次调用）', pi_sdk_estimate: 'Pi SDK 估算', codex_context_capacity: 'Codex 容量信息', pi_context_policy: 'Pi 上下文配置', codex_history_snapshot: '上次原生采样' };
  const capacitySources = { engine_reported: '引擎上限', source_configured: '来源配置上限', user_override: '手动配置上限', model_catalog: '模型目录上限', mh_fallback: '兼容配置上限', unknown: '上下文上限' };
  const categories = [
    ['messages', '对话正文'], ['systemTools', '系统工具'], ['systemPrompt', '系统提示词'],
    ['skills', '技能'], ['memoryFiles', '记忆文件'], ['unclassified', '未分类']
  ];
  // Only the separately reported context projection may supply composition.
  // A malformed/incomplete numeric total falls back to one opaque used segment.
  function composition(sample, used, capacity) {
    const raw = sample.components, values = {};
    let valid = !!(sample.engine === 'pi' && sample.source === 'pi_sdk_estimate' && raw && raw.basis === 'pi_sdk_projection' && raw.estimated === true && ['full_estimate', 'usage_anchor', 'usage_anchor_scaled'].includes(raw.method) && raw.categories);
    for (const [key] of categories) {
      const item = valid && raw.categories[key];
      const tokens = item && ['estimated', 'reported'].includes(item.status) ? count(item.tokens) : null;
      values[key] = { tokens: used === null ? null : tokens, status: item && ['estimated', 'reported', 'unknown', 'unsupported', 'not_loaded'].includes(item.status) ? item.status : 'unknown' };
      if (item && (!['estimated', 'reported', 'unknown', 'unsupported', 'not_loaded'].includes(item.status) || item.tokens !== null && item.tokens !== undefined && tokens === null)) valid = false;
    }
    const sum = categories.reduce((n, [key]) => n + (values[key].tokens === null ? 0 : values[key].tokens), 0);
    if (!Number.isSafeInteger(sum) || used === null || sum !== used) valid = false;
    if (!valid) for (const [key] of categories) values[key] = { tokens: key === 'unclassified' ? used : null, status: key === 'unclassified' && used !== null ? 'reported' : 'unknown' };
    const b = sample.budget, remaining = used !== null && capacity !== null ? Math.max(0, capacity - used) : null;
    let budget = { configuredReserveTokens: null, availableReserveTokens: null, freeTokens: null, triggerTokens: null, autoCompactEnabled: null };
    if (sample.engine === 'pi' && sample.source === 'pi_sdk_estimate' && b && b.source === 'pi_sdk_settings') {
      budget.configuredReserveTokens = count(b.configuredReserveTokens);
      budget.autoCompactEnabled = typeof b.autoCompactEnabled === 'boolean' ? b.autoCompactEnabled : null;
      const reserve = count(b.availableReserveTokens), free = count(b.freeTokens), trigger = count(b.triggerTokens);
      if (remaining !== null && budget.autoCompactEnabled !== null && reserve !== null && free !== null && reserve + free === remaining && (budget.autoCompactEnabled || reserve === 0)) {
        budget.availableReserveTokens = reserve; budget.freeTokens = free;
        budget.triggerTokens = budget.autoCompactEnabled ? trigger : null;
      }
    }
    return { components: { categories: values, estimated: valid && raw.estimated === true, provided: valid, complete: valid && raw.complete === true }, budget };
  }
  /* The engine sample may omit budget. The same turn's frozen Pi context snapshot
     still states the compaction configuration actually handed to the SDK, so the
     buffer/free split can be derived from it — only when its window equals the
     sample's capacity, and labelled as configuration rather than measurement. */
  function snapshotBudget(msg, used, capacity) {
    const snap = msg && msg.piContextSnapshot, e = snap && snap.effective, c = e && e.compaction;
    if (!c || typeof c.enabled !== 'boolean' || capacity === null || used === null || count(e.contextWindow) !== capacity) return null;
    const reserve = count(c.reserveTokens);
    if (c.enabled && reserve === null) return null;
    const remaining = Math.max(0, capacity - used), available = c.enabled ? Math.min(reserve, remaining) : 0;
    return { configuredReserveTokens: reserve, availableReserveTokens: available, freeTokens: remaining - available,
      triggerTokens: c.enabled ? count(c.triggerTokens) : null, autoCompactEnabled: c.enabled, fromSnapshot: true };
  }
  function project(args) {
    args = args || {};
    if (Array.isArray(args.groupMembers)) {
      const parent = args.session;
      const projectMember = member => {
        const laneId = parent?.groupLanes?.[member.id];
        const child = laneId && M.session?.(laneId);
        const lane = child && child.id === laneId && child.parentSessionId === parent.id && !child.panelSideChatOf &&
          (child.groupLane?.memberId || child.memberId) === member.id &&
          (!child.groupLane?.parentSessionId || child.groupLane.parentSessionId === parent.id) ? child : null;
        // Before a conversation acquires any parallel lanes, its first member can
        // have a normal binding on the parent. Never use it for a sibling.
        let session = lane;
        if (!session && !Object.keys(parent?.groupLanes || {}).length && parent?.memberId === member.id) {
          session = { ...parent, messages: (parent.messages || []).filter(message =>
            message.role !== 'agent' || message.memberId === member.id) };
        }
        const binding = member.id === args.memberId && args.selectedBinding || member;
        const data = project({ session, engine: binding.engine, model: binding.model || null, project: args.project,
          memberId: member.id, readOnly: args.readOnly,
          sourceConnectionId: binding.sourceConnectionId, sourceConnectionRevision: binding.sourceConnectionRevision,
          piContextPolicyMeta: args.piContextPolicyMeta, history: lane && M.nativeTranscriptContext?.(lane, binding.engine) });
        if (lane?._summary || laneId && !child) {
          data.coldLaneId = laneId;
          data.reason = M.sessionLoadState?.(laneId)?.error ? 'member_error' : 'member_loading';
        } else if (!session) data.reason = 'member_unreported';
        return { ...data, id: member.id, name: member.name || member.engine };
      };
      if (args.memberId) {
        const selected = args.groupMembers.find(member => member.id === args.memberId);
        if (selected) return projectMember(selected);
      }
      return { engine: null, model: null, reason: 'group', percent: null, context: null, usage: null, rosterUnavailable: !!args.rosterUnavailable,
        members: args.summaryOnly ? [] : args.groupMembers.map(projectMember) };
    }
    const s = args.session, engine = nullable(args.engine), model = nullable(args.model);
    const out = { engine, model, context: null, usage: null, percent: null, stale: false, reason: args.team ? 'team' : !s ? 'new' : 'unreported', sampleId: null };
    const history = args.history;
    function historicalOnly() {
      if (!s || args.team || !history || history.engine !== engine) return out;
      const bound = s.nativeHistories && s.nativeHistories[engine] || (s.nativeHistory && s.nativeHistory.engine === engine ? s.nativeHistory : null);
      const nativeId = nullable(args.nativeSessionId) || nullable(s.nativeIds && s.nativeIds[engine]) || (s.engine === engine ? nullable(s.nativeId) : null) || nullable(bound && bound.nativeId);
      const sourceId = nullable(history.sourceId), sourceRevision = nullable(history.sourceRevision);
      if (!sourceId || !nativeId || history.nativeSessionId !== nativeId || bound && bound.id && sourceId !== bound.id
        || norm(history.project) !== norm(args.project || s.project)) return out;
      const invalidations = ['compacted', 'rollback', 'info_unavailable', 'model_changed', 'turn_changed', 'identity_mismatch', 'malformed_record', 'invalid_capacity'];
      out.history = { loadedMessages: count(history.loadedMessages), partial: history.coverage && history.coverage.history === 'partial', loading: history.loading === true,
        invalidation: invalidations.includes(history.snapshotStatus && history.snapshotStatus.reason) ? history.snapshotStatus.reason : null };
      out.model = null;
      if (history.preview === true) {
        // The preview never donates measurements. A separately matched Huixin bill
        // may remain; authoritative live samples take precedence before fallback.
        out.reason = 'history_preview'; out.context = null; out.percent = null; out.sampleId = null; out.stale = false;
        return out;
      }
      if (history.stale) { out.reason = 'history_changed'; return out; }
      if (history.error) { out.reason = 'history_error'; return out; }
      out.reason = history.loading ? 'history_loading' : 'history_unreported';
      const c = history.snapshot;
      if (!c || !history.loaded || !sourceRevision || c.source !== 'codex_history_snapshot' || c.engine !== 'codex' || engine !== 'codex'
        || c.sourceId !== sourceId || c.sourceRevision !== sourceRevision || c.nativeSessionId !== nativeId || norm(c.project) !== norm(history.project)) return out;
      const selectedModel = Object.hasOwn(args, 'historyModel') ? nullable(args.historyModel) : args.modelExplicit === false ? null : model;
      if (selectedModel && nullable(c.model) !== selectedModel || nullable(history.model) && nullable(c.model) && history.model !== c.model
        || nullable(history.accountConnectionId) !== nullable(s.accountConnectionId) && nullable(history.accountConnectionId)
        || Object.hasOwn(c, 'accountConnectionId') && nullable(c.accountConnectionId) !== nullable(s.accountConnectionId)
        || nullable(s.accountConnectionId) && s.accountConnectionId !== 'local-native' && !nullable(history.accountConnectionId)) return out;
      const used = count(c.usedTokens), rawCapacity = count(c.capacityTokens), capacity = rawCapacity !== null && rawCapacity > 0 ? rawCapacity : null;
      if (used === null && capacity === null) return out;
      out.model = nullable(c.model);
      out.context = { usedTokens: used, capacityTokens: capacity, remainingTokens: used !== null && capacity !== null ? Math.max(0, capacity - used) : null,
        source: 'codex_history_snapshot', estimated: false, capacitySource: 'engine_reported', capacityVerified: false,
        providerCapacityTokens: capacity, observedAt: typeof c.observedAt === 'string' && Number.isFinite(Date.parse(c.observedAt)) ? c.observedAt : null,
        ...composition(c, used, capacity) };
      if (used !== null && capacity !== null) out.percent = used * 100 / capacity;
      if (!out.usage && c.usage && typeof c.usage === 'object') {
        out.usage = projectBill({ ...c.usage, usageSource: 'codex_history_last_call', inputIncludesCached: true });
        if (out.usage) out.usageOrigin = 'history_last_call';
      }
      out.sampleId = sourceId + ':' + sourceRevision;
      out.stale = true;
      out.reason = 'history_sample';
      return out;
    }
    const metadata = args.piContextPolicyMeta;
    out.metadataError = engine === 'pi' && metadata && metadata.status === 'error' ? true : false;
    function configuredOnly() {
      if (engine !== 'pi' || !model || !nullable(args.sourceConnectionId) || !revision(args.sourceConnectionRevision) || !metadata || metadata.status !== 'ready') return null;
      const rows = (Array.isArray(metadata.models) ? metadata.models : []).filter(row => row && row.sourceConnectionId === args.sourceConnectionId && row.sourceConnectionRevision === args.sourceConnectionRevision && row.modelId === model);
      const row = rows.length === 1 ? rows[0] : null, effective = row && !row.error && row.effective;
      if (!effective || count(effective.contextWindow) === null || effective.contextWindow < 1) return null;
      return { usedTokens: null, capacityTokens: effective.contextWindow, remainingTokens: null, source: 'pi_context_policy', estimated: false,
        capacitySource: nullable(effective.capacitySource) || 'unknown', capacityVerified: effective.providerValidated === true, providerCapacityTokens: null, observedAt: null };
    }
    function snapshotConfiguredOnly(candidateMsg) {
      if (engine !== 'pi') return null;
      const snap = (candidateMsg && candidateMsg.piContextSnapshot) || (s && s.piContextSnapshot);
      const b = snap && snap.binding, e = snap && snap.effective;
      if (!b || !e || count(e.contextWindow) === null || e.contextWindow < 1) return null;
      if (model && nullable(b.model) !== model) return null;
      if (nullable(args.sourceConnectionId) && nullable(b.sourceConnectionId) !== nullable(args.sourceConnectionId)) return null;
      if (revision(args.sourceConnectionRevision) && revision(b.sourceConnectionRevision) !== revision(args.sourceConnectionRevision)) return null;
      return { usedTokens: null, capacityTokens: e.contextWindow, remainingTokens: null, source: 'pi_context_policy', estimated: false,
        capacitySource: nullable(e.capacitySource) || 'unknown', capacityVerified: e.providerValidated === true, providerCapacityTokens: null, observedAt: null };
    }
    if (!s || !engine || args.team) { if (!args.team) out.context = configuredOnly(); return out; }
    const native = nullable(args.nativeSessionId) || nullable(s.nativeIds && s.nativeIds[engine]) || (s.engine === engine ? nullable(s.nativeId) : null);
    const expected = { model, sourceConnectionId: nullable(args.sourceConnectionId), sourceConnectionRevision: revision(args.sourceConnectionRevision), accountConnectionId: nullable(s.accountConnectionId), project: norm(args.project || s.project) };
    const messages = Array.isArray(s.messages) ? s.messages : [];
    const isAgentOfEngine = m => m && m.role === 'agent' && (m.engine || m.contextUsage && m.contextUsage.engine) === engine;
    let index = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (isAgentOfEngine(messages[i])) { index = i; break; }
    const latestTurnStreaming = index >= 0 && ['streaming', 'stopping'].includes(messages[index].status);
    // When a newly started streaming/stopping turn has not yet emitted its own
    // contextUsage, keep displaying the latest prior sampled turn of the same
    // session/binding (marked stale because newer messages follow it).
    if (latestTurnStreaming && messages[index].contextUsage === undefined) {
      for (let i = index - 1; i >= 0; i--) {
        if (isAgentOfEngine(messages[i]) && messages[i].contextUsage !== undefined) { index = i; break; }
      }
    }
    if (index < 0) {
      out.context = configuredOnly() || snapshotConfiguredOnly(null);
      return out.context || engine === 'pi' ? out : historicalOnly();
    }
    const msg = messages[index], c = msg.contextUsage;
    const sameModel = (recorded, target, m) => {
      const rec = nullable(recorded);
      if (rec === target) return true;
      const eff = nullable(m && m.confirmedEffort) || nullable(m && m.effort);
      return Boolean(rec && target && eff && target.toLowerCase() === (rec + '-' + eff).toLowerCase());
    };
    const sameFields = (value, m) => sameModel(value.model, expected.model, m) && nullable(value.sourceConnectionId) === expected.sourceConnectionId && revision(value.sourceConnectionRevision) === expected.sourceConnectionRevision;
    const contextMatches = (m) => {
      const mc = m && m.contextUsage;
      if (!mc || typeof mc !== 'object' || !native) return false;
      const defConfirmed = expected.model === null && m.requestedModel === null &&
        nullable(m.confirmedModel) && m.confirmedModel === m.model && m.model === mc.model;
      return mc.engine === engine && mc.nativeSessionId === native &&
        (sameModel(mc.model, expected.model, m) || expected.model === null && nullable(m.model) === null || defConfirmed) &&
        !(nullable(m.model) && nullable(mc.model) && m.model !== mc.model) &&
        nullable(mc.sourceConnectionId) === expected.sourceConnectionId && revision(mc.sourceConnectionRevision) === expected.sourceConnectionRevision &&
        nullable(mc.accountConnectionId) === expected.accountConnectionId && norm(mc.project) === expected.project &&
        !(nullable(m.turnId) && nullable(mc.turnId) && m.turnId !== mc.turnId);
    };
    const legacyBillMatchesFor = (m) => !m.contextUsage && sameFields(m, m) && (!nullable(m.nativeSessionId) || m.nativeSessionId === native) &&
      (!Object.hasOwn(m, 'accountConnectionId') || nullable(m.accountConnectionId) === expected.accountConnectionId) &&
      (!nullable(m.project) || norm(m.project) === expected.project);
    const matched = contextMatches(msg);
    // Billing records from old versions may not have native identity. They may
    // supply last-round details only after their engine/model/source match.
    const legacyBillMatches = legacyBillMatchesFor(msg);
    const isStreaming = ['streaming', 'stopping'].includes(msg.status);
    if (isStreaming || latestTurnStreaming || s.busy === true) out.streaming = true;
    if ((matched || legacyBillMatches) && msg.usage && typeof msg.usage === 'object') {
      out.usage = projectBill(msg.usage);
    } else if (matched && isStreaming) {
      // While the current turn is streaming live context updates (e.g. ACP usage_update)
      // before final turn billing arrives, keep showing the latest matching completed turn's bill.
      for (let i = index - 1; i >= 0; i--) {
        const prev = messages[i];
        if (!isAgentOfEngine(prev) || !prev.usage || typeof prev.usage !== 'object') continue;
        if (!contextMatches(prev) && !legacyBillMatchesFor(prev)) continue;
        const projected = projectBill(prev.usage);
        if (projected) {
          out.usage = projected;
          out.usageOrigin = 'previous_turn';
          break;
        }
      }
    }
    if (!matched) {
      if (['streaming', 'stopping'].includes(msg.status) && msg.contextUsage === undefined) {
        out.context = configuredOnly() || snapshotConfiguredOnly(msg);
      }
      return engine === 'pi' ? out : historicalOnly();
    }
    if (!model && nullable(c.model)) out.model = c.model;
    const used = count(c.usedTokens), maximum = count(c.capacityTokens);
    const capacity = maximum !== null && maximum > 0 ? maximum : null;
    const observed = typeof c.observedAt === 'string' && Number.isFinite(Date.parse(c.observedAt)) ? c.observedAt : null;
    out.context = { usedTokens: used, capacityTokens: capacity, remainingTokens: used !== null && capacity !== null ? Math.max(0, capacity - used) : null,
      source: nullable(c.source), estimated: c.estimated === true, capacitySource: nullable(c.capacitySource) || 'unknown', capacityVerified: c.capacityVerified === true,
      providerCapacityTokens: count(c.providerCapacityTokens), observedAt: observed, ...composition(c, used, capacity) };
    if (engine === 'pi' && c.source === 'pi_sdk_estimate' && out.context.budget.freeTokens === null) {
      const fallback = snapshotBudget(msg, used, capacity);
      if (fallback) out.context.budget = fallback;
    }
    if (used !== null && capacity !== null) out.percent = used * 100 / capacity;
    out.sampleId = msg.id || null;
    let isStale = false;
    for (let i = index + 1; i < messages.length; i++) {
      const m = messages[i];
      if (m && (m.role === 'user' || (m.role === 'agent' && m.engine === engine))) { isStale = true; break; }
    }
    out.stale = isStale;
    out.reason = used === null ? 'unreported' : 'sample';
    const agentCfg = engine && engine !== 'pi' && M && M.settings && M.settings.agentDefaults && M.settings.agentDefaults[engine];
    const configuredCompact = agentCfg ? count(agentCfg.autoCompactTokens) : null;
    const configuredRatio = agentCfg && typeof agentCfg.autoCompactRatio === 'number' && Number.isFinite(agentCfg.autoCompactRatio) && agentCfg.autoCompactRatio >= 0.1 && agentCfg.autoCompactRatio <= 0.95
      ? agentCfg.autoCompactRatio : null;
    if (configuredCompact !== null && configuredCompact > 0) out.configuredAutoCompactTokens = configuredCompact;
    else if (configuredRatio !== null) out.configuredAutoCompactRatio = configuredRatio;
    if (engine === 'antigravity' && used !== null && used >= 200000 && nullable(s.id)) {
      let histImages = 0;
      for (let i = 0; i < messages.length; i++) {
        const atts = messages[i] && messages[i].attachments;
        if (!Array.isArray(atts)) continue;
        for (let j = 0; j < atts.length; j++) if (atts[j] && atts[j].kind === 'image') histImages++;
      }
      out.sessionId = nullable(s.id);
      out.memberId = nullable(args.memberId) || nullable(s.groupLane && s.groupLane.memberId) || (s.spaceId ? nullable(s.memberId) : null);
      out.nativeId = native;
      out.readOnly = Boolean(
        args.readOnly === true || s.readOnly === true || s.readonly === true
        || (typeof M.nativeHistoryReadOnly === 'function' && M.nativeHistoryReadOnly(s, engine))
        || s.stopState === 'unconfirmed' || s.unverifiedRestartRecovery
      );
      out.histImages = histImages;
    }
    return out;
  }
  const compact = value => value === null ? '未知' : value >= 1000000 ? (value / 1000000).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + 'M' : value >= 1000 ? (value / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + 'k' : String(value);
  const full = value => value === null ? '未知' : value.toLocaleString('zh-CN');
  const percentText = value => value === null ? '未知' : (value > 999 ? '>999' : value > 0 && value < 1 ? '<1' : Math.round(value)) + '%';
  function body(data) {
    const c = data.context, u = data.usage;
    const row = (label, value, tip, metric, labelTip) => '<div class="cm-row' + (metric ? ' cm-m-' + metric : '') + (value === '未知' ? ' is-unknown' : '') + '"><span' + (labelTip ? ' title="' + esc(labelTip) + '"' : '') + '>' + esc(label) + '</span><b' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + esc(value) + '</b></div>';
    function memberNote(member) {
      if (member.reason === 'member_loading') return '正在读取成员用量';
      if (member.reason === 'member_error') return '读取失败，重新打开可重试';
      return '尚无采样';
    }
    if (data.reason === 'group') {
      const rows = data.members.map(member => {
        const context = member.context;
        const value = context && (context.usedTokens !== null || context.capacityTokens !== null)
          ? compact(context.usedTokens) + ' / ' + compact(context.capacityTokens) +
            (member.percent !== null ? ' (' + percentText(member.percent) + ')' : '') + (member.stale ? ' · 上次测量' : '')
          : memberNote(member);
        return row(member.name, value, member.model);
      }).join('');
      const note = data.rosterUnavailable ? '当前未取得团队成员名单。群聊按成员分别记录上下文与用量。' :
        '每位成员有独立的上下文窗口。选中单个成员可查看其详细用量。';
      const cache = data.members.map(member => {
        const tokens = key => member.usage?.[key] == null ? '未报告' : compact(member.usage[key]);
        return row(member.name, '读 ' + tokens('cachedInputTokens') + ' / 写 ' + tokens('cacheWriteInputTokens'));
      }).join('');
      return '<header class="cm-head"><span>成员上下文窗口</span></header>' + rows + '<div class="cm-note">' + note + '</div>' +
        (cache ? '<details class="cm-details"><summary>查看各成员缓存用量</summary><div class="cm-details-body"><div class="cm-note">各成员最近报告的缓存读取与写入量，单位为 Token。</div>' + cache + '</div></details>' : '');
    }
    if (data.reason === 'team') return '<header class="cm-head"><span>团队上下文窗口</span></header>' +
      '<div class="cm-note">团队工作流按步骤调用成员。打开相应步骤的成员对话可查看上下文与用量。</div>';
    const h = data.history, historical = !!h;
    const missingHistory = h && h.invalidation === 'compacted' ? '历史发生过压缩，压缩后尚未记录有效上下文采样。' : h && h.invalidation === 'rollback' ? '历史已回退，旧上下文采样不再适用。'
      : h && h.invalidation === 'info_unavailable' ? '原生日志最后一次统计为空，未沿用旧上下文采样。' : h && ['model_changed', 'turn_changed'].includes(h.invalidation) ? '模型或回合变化后尚未记录有效上下文采样。'
      : h && h.invalidation ? '历史中的上下文统计无效，未沿用旧采样。' : '历史未提供可用上下文采样。';
    const historyNote = data.reason === 'history_preview' ? '缓存预览，正在核对原生记录。' : data.reason === 'history_changed' ? '原生历史源已变化，刷新历史后重新读取采样。' : data.reason === 'history_error' ? '原生历史读取失败，不能沿用旧上下文采样。'
      : data.reason === 'history_loading' ? '正在读取原生历史，正文与上下文采样分别加载。' : data.reason === 'history_sample' ? c.usedTokens === null ? '上次原生采样仅记录了窗口上限，占用量未记录。'
        : c.capacityTokens === null ? '上次原生采样记录了占用量，窗口上限未记录，无法计算比例。' : '上次原生采样，后续消息尚未计入。' : missingHistory;
    const contextNote = historical ? historyNote : data.reason?.startsWith('member_') ? memberNote(data) : !c && data.metadataError ? '上下文配置暂时读取失败，占用与上限未知。' : data.reason === 'new' ? '开始对话后显示引擎返回的用量。' : !c ? '当前智能体尚未返回上下文信息。' : c.usedTokens === null ? '引擎尚未返回当前占用。' : [c.estimated ? 'SDK 估算' : '引擎报告', data.stale ? '上次测量，后续消息尚未计入' : '最近一次测量'].join(' · ');
    const hasPercent = data.percent !== null;
    const bindingName = data.model || (data.engine && MH.engineName ? MH.engineName(data.engine) : '当前对话');
    const top = '<header class="cm-head"><span>上下文窗口</span><span class="cm-model">' + esc(data.name ? data.name + ' · ' + bindingName : bindingName) + '</span></header>';
    const details = c && c.components, budget = c && c.budget;
    const values = details && details.categories;
    const legendRow = (key, label, tokens, status) => {
      const value = tokens === null ? status === 'unsupported' ? '未接入统计' : status === 'not_loaded' ? '未加载' : '未知' : compact(tokens);
      const pct = tokens !== null && c && c.capacityTokens ? ' · ' + percentText(tokens * 100 / c.capacityTokens) : '';
      return '<div class="cm-row cm-legend-row' + (tokens === null ? ' is-unknown' : '') + '" data-category="' + key + '"><span><i class="cm-swatch cm-color-' + key + '" aria-hidden="true"></i>' + esc(label) + '</span><b title="' + esc(tokens === null ? value : full(tokens) + ' tokens') + '">' + esc(value + pct) + '</b></div>';
    };
    let segments = '';
    const capacity = c && c.capacityTokens, used = c && c.usedTokens;
    // 有数的分类逐行列出；引擎只报总占用时直接展示「已占用上下文」，不再重复出现晦涩的「未分类」
    function legendRows() {
      const provided = !!(details && details.provided);
      if (provided) {
        // 引擎给了分类：逐类列出；技能 / 记忆文件 / MCP 标明「未接入统计」「未加载」而不是「未知」
        return categories.filter(([key]) => key !== 'unclassified' || (values[key].tokens !== null && values[key].tokens > 0))
          .map(([key, label]) => legendRow(key, key === 'unclassified' ? '其他占用' : label, values[key].tokens, values[key].status)).join('') + legendRow('mcp', 'MCP', null, 'unsupported');
      }
      // 引擎仅上报总占用（Antigravity / Codex / Claude 等主流引擎均不细分正文/工具）：直接标为「已占用上下文」
      return c && c.usedTokens !== null ? legendRow('unclassified', '已占用上下文', c.usedTokens, 'reported') : '';
    }
    function budgetLegend() {
      if (!c) return '';
      if (budget && budget.autoCompactEnabled === false) return legendRow('reserve', '自动压缩缓冲区（已停用）', budget.availableReserveTokens) + legendRow('free', '可用空间', budget.freeTokens);
      if (!budget || budget.availableReserveTokens === null) return '';
      return legendRow('reserve', '自动压缩缓冲区', budget.availableReserveTokens) + legendRow('free', '可用空间', budget.freeTokens);
    }
    // 距自动压缩触发点：用户最关心「还能聊多久才压缩」
    function triggerHtml() {
      if (historical || used === null || used === undefined) return '';
      if (budget && budget.autoCompactEnabled === false) return '<div class="cm-trigger is-off" data-context-trigger>自动压缩已关闭，上下文满后需手动 /compact 或新开对话。</div>';
      const trigger = budget ? budget.triggerTokens : null;
      if (trigger !== null && trigger !== undefined && capacity) {
        const left = trigger - used, pct = Math.round(trigger * 100 / capacity);
        return '<div class="cm-trigger' + (left <= 0 ? ' is-due' : '') + '" data-context-trigger>' + esc(left > 0
          ? '距自动压缩还剩 ' + compact(left) + '（在 ' + compact(trigger) + ' · ' + pct + '% 时触发）'
          : '已达到自动压缩触发点（' + compact(trigger) + ' · ' + pct + '%），下一回合开始前会先压缩') + '</div>';
      }
      const customRatio = typeof data.configuredAutoCompactRatio === 'number' && Number.isFinite(data.configuredAutoCompactRatio) && data.configuredAutoCompactRatio > 0
        ? data.configuredAutoCompactRatio : null;
      if (customRatio !== null) {
        const pct = Math.round(customRatio * 1000) / 10;
        if (capacity) {
          const trigger = Math.max(1024, Math.floor(capacity * customRatio));
          const left = trigger - used;
          return '<div class="cm-trigger' + (left <= 0 ? ' is-due' : '') + '" data-context-trigger>' + esc(left > 0
            ? '距自动压缩还剩 ' + compact(left) + '（已设阈值 ' + pct + '% · ' + compact(trigger) + '）'
            : '已达到设定压缩阈值（' + pct + '% · ' + compact(trigger) + '），下一轮发送前自动精简') + '</div>';
        }
        return '<div class="cm-trigger" data-context-trigger>' + esc('已设自动压缩比例 ' + pct + '%') + '</div>';
      }
      const customTrigger = count(data.configuredAutoCompactTokens);
      if (customTrigger !== null && customTrigger > 0) {
        const left = customTrigger - used;
        const pct = capacity ? ' · ' + Math.round(customTrigger * 100 / capacity) + '%' : '';
        return '<div class="cm-trigger' + (left <= 0 ? ' is-due' : '') + '" data-context-trigger>' + esc(left > 0
          ? '距自动压缩还剩 ' + compact(left) + '（已设阈值 ' + compact(customTrigger) + pct + '）'
          : '已达到设定压缩阈值（' + compact(customTrigger) + pct + '），下一轮发送前自动精简') + '</div>';
      }
      return '';
    }
    // Every segment and legend percentage uses the same configured capacity.
    // The container clips over-limit geometry; text preserves the actual value.
    const divisor = capacity && used !== null ? capacity : null;
    const segment = (key, tokens) => tokens !== null && tokens > 0 && divisor ? '<span class="cm-segment cm-color-' + key + '" data-category="' + key + '" data-tokens="' + tokens + '" style="width:' + (tokens * 100 / divisor) + '%"></span>' : '';
    for (const [key] of categories) segments += segment(key, values ? values[key].tokens : key === 'unclassified' && c ? c.usedTokens : null);
    if (budget && budget.availableReserveTokens !== null && budget.freeTokens !== null) {
      segments += segment('reserve', budget.availableReserveTokens) + segment('free', budget.freeTokens);
    } else if (c && c.remainingTokens !== null) segments += segment('remaining', c.remainingTokens);
    const meterAttrs = hasPercent ? ' role="meter" aria-label="上下文占用" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.min(100, Math.max(0, data.percent)) + '" aria-valuetext="' + esc(percentText(data.percent) + (c.estimated ? '，SDK 估算' : '')) + '"' : ' aria-label="上下文占用未知"';
    const contextRows = '<div class="cm-capacity' + (c && c.usedTokens !== null ? ' is-known' : '') + '" data-context-total>' + esc(c ? compact(c.usedTokens) : '未知') + '<span> / ' + esc(c ? compact(c.capacityTokens) : '未知') + (hasPercent ? ' (' + esc(percentText(data.percent)) + ')' : '') + '</span></div>' +
      '<div class="cm-composition' + (hasPercent ? '' : ' is-unknown') + '" data-context-composition' + meterAttrs + '>' + segments + '</div>' +
      '<div class="cm-legend">' + (historical ? used !== null && used !== undefined ? legendRow('unclassified', '已占用上下文', used, 'reported') : '' : legendRows()) +
      (historical ? '' : budgetLegend()) +
      (c && c.remainingTokens !== null && (!budget || budget.freeTokens === null) ? legendRow('remaining', '剩余空间', c.remainingTokens) : '') + '</div>' + triggerHtml();
    const source = c ? '<div class="cm-note">' + esc(sources[c.source] || '上下文测量') + '</div>' : '';
    const prevTurn = data.usageOrigin === 'previous_turn';
    const lastCall = data.usageOrigin === 'history_last_call' || ['codex_last_call', 'grok_last_call'].includes(u?.usageSource);
    const usageTitle = lastCall ? '最后一次原生 API 调用' : prevTurn ? '上一已完成回合用量' : '最近回合用量';
    let lastRows = '';
    const unreported = [];
    const pushMetric = (label, key, style, opts) => {
      const o = opts || {};
      const value = u?.[key] ?? null;
      if (value !== null) {
        if (o.hideZero && value === 0) return;
        lastRows += row(label, compact(value), full(value), style, o.tip || '');
      } else if (!o.optional) {
        unreported.push(label);
      }
    };
    if (u) {
      pushMetric('输入合计（含缓存）', 'promptInputTokens', 'input', { tip: '本轮完整输入（新输入 + 缓存命中）' });
      if (u.freshInputTokens != null) pushMetric('未缓存输入', 'freshInputTokens', 'input', { tip: '本轮新增且未命中提示词缓存的输入 Token' });
      else if (u.promptInputTokens == null && u.inputTokens != null) pushMetric('引擎上报输入', 'inputTokens', 'input');
      pushMetric('缓存读取', 'cachedInputTokens', 'read', { tip: '命中上游提示词缓存的输入 Token（复算更少、速度更快）' });
      // 仅在显式缓存计费引擎实际产生缓存写入（>0）时展示，避免在 Gemini/Codex 等隐式缓存引擎上显示无意义的「缓存写入 0」
      pushMetric('缓存写入', 'cacheWriteInputTokens', 'write', { hideZero: true, optional: true, tip: '首次写入显式提示词缓存的输入 Token（如 Claude 缓存创建）' });
      pushMetric('输出 Token', 'outputTokens', 'output');
      pushMetric('其中推理输出', 'reasoningOutputTokens', 'reason', { hideZero: true, optional: true, tip: '模型思考/推理过程消耗的输出 Token' });
      pushMetric('合计 Token', 'totalTokens', 'total');
    }
    const last = '<div class="cm-section">' + usageTitle + '</div>' + (lastRows
      ? lastRows + (unreported.length ? '<div class="cm-note">未上报项：' + esc(unreported.join('、')) + '</div>' : '')
      : '<div class="cm-note">' + (data.streaming ? '本回合进行中，结束后显示用量明细。' : '引擎暂未返回本回合用量明细。') + '</div>');
    const usageNote = u && ((data.usageOrigin === 'history_last_call' ? '原生日志最后一次 API 调用记录，不是累计用量。' :
      prevTurn ? '本回合进行中，完成后更新；以下为上一已完成回合明细。' :
      lastCall ? '仅此一次模型调用。' : '同一回合可多次调用模型，每次调用分别计入用量。') +
      (u.usageComplete === false ? ' 仅部分用量。' : ''));
    const at = c && c.observedAt ? new Date(c.observedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
    const compositionNote = (historical ? '原生历史仅记录总占用，不含细分构成。' : details && details.provided ? details.estimated ? '分类为 SDK 估算；缓冲区与可用空间不计入已用量。' : '分类来自上下文采样；缓冲区不计入已用量。' : '当前引擎仅上报总占用，不细分正文与工具构成。') +
      (budget && budget.fromSnapshot ? ' 压缩缓冲区按本轮提交时的上下文配置推算。' : '') + (data.percent > 100 ? ' 已超出配置上限，图条仅显示窗口范围。' : '');
    const showBudgetRows = budget && (data.engine === 'pi' || budget.configuredReserveTokens !== null || budget.triggerTokens !== null || budget.autoCompactEnabled !== null);
    const budgetRows = showBudgetRows ? row('配置压缩缓冲区', compact(budget.configuredReserveTokens), '', 'reserve') + row('自动压缩触发点', compact(budget.triggerTokens), '', 'trigger') : '';
    const remRow = c && c.remainingTokens !== null ? row('剩余空间', compact(c.remainingTokens), '', 'rem') : '';
    const histImages = count(data.histImages) ?? count(data.histImageCount) ?? 0;
    const showHeavyTip = !data.streaming && !data.readOnly && data.engine === 'antigravity' && c && c.usedTokens !== null && c.usedTokens >= 200000 && !!data.sessionId;
    const heavyTipHtml = showHeavyTip
      ? '<div class="cm-heavy-tip" data-cm-heavy-tip>' +
          '<div class="cm-heavy-desc">当前原生会话已累积 ' + esc(compact(c.usedTokens)) + ' tokens' +
            (histImages >= 4 ? '（含 ' + histImages + ' 张图片）' : '') + '，冷启动首包会明显变慢。</div>' +
          '<div class="cm-heavy-actions">' +
            '<button class="btn btn-primary btn-xs" type="button" data-action="th-recover-native" data-mode="fresh-handoff" data-engine="antigravity" data-member="' + esc(data.memberId || '') + '" data-native-id="' + esc(data.nativeId || '') + '">新开轻会话交接</button>' +
            '<button class="btn btn-plain btn-xs" type="button" data-action="th-recover-native" data-mode="compact" data-engine="antigravity" data-member="' + esc(data.memberId || '') + '" data-native-id="' + esc(data.nativeId || '') + '">压缩原生会话</button>' +
          '</div>' +
        '</div>'
      : '';
    return top + '<div class="cm-context">' + contextRows + '</div>' + (historical && h.loadedMessages !== null ? '<div class="cm-note">' + esc((data.reason === 'history_preview' ? '缓存预览 ' : '历史已加载 ') + h.loadedMessages + ' 条' + (h.partial ? '，仅部分历史' : '')) + '</div>' : '') + '<div class="cm-note">' + esc(contextNote) + '</div><div class="cm-note">' + esc(compositionNote) + '</div>' +
      heavyTipHtml +
      '<details class="cm-details"><summary>查看详细用量与来源</summary><div class="cm-details-body">' + last + (usageNote ? '<div class="cm-note">' + esc(usageNote) + '</div>' : '') +
      '<div class="cm-section">上下文采样</div>' + row(c ? capacitySources[c.capacitySource] || '配置上限' : '上下文上限', c ? compact(c.capacityTokens) : '未知', '', 'cap') + remRow + budgetRows + source +
      (at ? '<footer class="cm-time">更新于 ' + esc(at) + '</footer>' : '') + '</div></details>';
  }
  let sequence = 0;
  function mount(host, read) {
    let card = null, leavingCard = null, data = project({}), openTimer, closeTimer, pinned = false, destroyed = false, suppressFocus = false, painted = '', lastBtnSig = '';
    const isReduced = () => Boolean((MH.motion && MH.motion.reduced && MH.motion.reduced()) || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
    const attempted = new Set(), unavailable = new Set();
    let loading = 0;
    const button = document.createElement('button'), id = 'context-meter-' + (++sequence);
    button.type = 'button'; button.className = 'cmp-context-meter'; button.dataset.contextMeter = '';
    button.setAttribute('aria-haspopup', 'dialog'); button.setAttribute('aria-expanded', 'false');
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle class="cm-track" cx="12" cy="12" r="9"></circle><circle class="cm-arc" cx="12" cy="12" r="9" pathLength="100" stroke-dasharray="0 100"></circle></svg><span class="cm-value" aria-hidden="true">—</span>';
    host.appendChild(button);
    const arc = button.querySelector('.cm-arc'), value = button.querySelector('.cm-value');
    function place(event) {
      // Internal reading scroll does not move the anchor. The shared placement
      // helper temporarily removes max-height while measuring natural height.
      if (!card || !button.isConnected || event && event.target === card) return;
      const scroll = card.scrollTop;
      const cap = Math.max(200, (window.innerHeight || 720) - 24);
      MH.placePopover(card, button, { side: 'top', align: 'end', gap: 6, maxH: cap, travel: 8 });
      if (card.scrollTop !== scroll) card.scrollTop = scroll;
    }
    function update() {
      if (destroyed) return;
      const args = read() || {}; data = project({ ...args, summaryOnly: !card });
      const grouped = data.reason === 'group' || data.reason === 'team';
      const pctAttr = data.percent === null ? '' : String(data.percent);
      const valText = grouped ? '组' : data.percent === null ? '—' : data.percent > 999 ? '999+' : data.percent > 0 && data.percent < 1 ? '<1' : String(Math.round(data.percent));
      const estFlag = data.context && data.context.estimated ? 1 : 0;
      const btnSig = (data.percent === null ? 'u' : 'k') + '|' + (data.stale ? 1 : 0) + '|' + (grouped ? 1 : 0) + '|' + estFlag + '|' + pctAttr + '|' + valText;
      if (btnSig !== lastBtnSig) {
        lastBtnSig = btnSig;
        button.classList.toggle('is-unknown', data.percent === null);
        button.classList.toggle('is-known', data.percent !== null);
        button.classList.toggle('is-stale', data.stale);
        const arcVal = data.percent === null ? 0 : data.percent > 0 ? Math.max(3, Math.min(100, data.percent)) : 0;
        arc.setAttribute('stroke-dasharray', arcVal + ' 100');
        value.textContent = valText;
        button.dataset.percent = pctAttr;
        button.setAttribute('aria-label', grouped ? '查看团队上下文与用量' : '上下文与用量，' + (data.stale ? '上次测量 ' : '') + (data.percent === null ? '占用未知' : (estFlag ? '估算占用 ' : '占用 ') + percentText(data.percent)));
      }
      if (card) {
        for (const member of data.members || [data]) {
          const id = member.coldLaneId;
          if (id && loading < 2 && !attempted.has(id) && M.hydrateSession) {
            attempted.add(id); loading++;
            // hydrateSession records errors for display. Opening the card again retries.
            const settled = session => { if (!session || session._summary) unavailable.add(id); loading--; if (card) update(); };
            M.hydrateSession(id, { groupOwner: { parentId: args.session.id, memberId: member.id } }).then(settled, () => settled(null));
          }
          if (unavailable.has(id)) member.reason = 'member_error';
        }
        const signature = JSON.stringify(data);
        if (signature !== painted) {
          const details = card.querySelector('.cm-details'), expanded = !!(details && details.open), scroll = card.scrollTop;
          const focusedSummary = document.activeElement === card.querySelector('.cm-details > summary');
          card.innerHTML = body(data); painted = signature;
          const fresh = card.querySelector('.cm-details'); if (fresh) fresh.open = expanded;
          if (focusedSummary && fresh) fresh.querySelector('summary').focus({ preventScroll: true });
          card.scrollTop = scroll;
          place();
        }
      }
    }
    function cancelTimers() { clearTimeout(openTimer); clearTimeout(closeTimer); }
    function close(restore) {
      cancelTimers(); pinned = false;
      attempted.clear(); unavailable.clear();
      if (card) {
        const closing = card;
        card = null; painted = '';
        if (leavingCard && leavingCard.isConnected) {
          if (leavingCard._mhLeaveTimer) { clearTimeout(leavingCard._mhLeaveTimer); leavingCard._mhLeaveTimer = null; }
          leavingCard.remove();
        }
        leavingCard = null;
        if (isReduced() || !closing.isConnected) {
          closing.remove();
        } else {
          leavingCard = closing;
          if (MH.motion && MH.motion.leavePopover) {
            MH.motion.leavePopover(closing, 180);
            setTimeout(() => { if (leavingCard === closing) leavingCard = null; }, 185);
          } else {
            closing.removeAttribute('role');
            closing.setAttribute('aria-hidden', 'true');
            closing.inert = true;
            closing.style.pointerEvents = 'none';
            closing.classList.add('is-leaving');
            setTimeout(() => {
              if (leavingCard === closing) leavingCard = null;
              if (closing.isConnected) closing.remove();
            }, 180);
          }
        }
      }
      button.setAttribute('aria-expanded', 'false'); button.removeAttribute('aria-controls');
      document.removeEventListener('pointerdown', outside, true); document.removeEventListener('click', cardAction); document.removeEventListener('keydown', key, true);
      window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true);
      if (restore && button.isConnected) { suppressFocus = true; button.focus({ preventScroll: true }); suppressFocus = false; }
    }
    function later() { clearTimeout(openTimer); clearTimeout(closeTimer); if (!pinned) closeTimer = setTimeout(() => { if (document.activeElement !== button && !(card && card.contains(document.activeElement))) close(false); }, 220); }
    function open() {
      if (destroyed || !button.isConnected) return;
      cancelTimers();
      if (leavingCard && leavingCard.isConnected) {
        if (leavingCard._mhLeaveTimer) { clearTimeout(leavingCard._mhLeaveTimer); leavingCard._mhLeaveTimer = null; }
        leavingCard.remove();
      }
      leavingCard = null;
      if (!card) {
        const el = document.createElement('div');
        card = el;
        el.id = id; el.className = 'cm-card'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', '上下文与用量'); el.tabIndex = -1;
        el.addEventListener('pointerenter', () => { if (card === el) clearTimeout(closeTimer); });
        el.addEventListener('pointerleave', () => { if (card === el) later(); });
        el.addEventListener('focusin', () => { if (card === el) clearTimeout(closeTimer); });
        el.addEventListener('focusout', e => { if (card !== el) return; if (!e.relatedTarget || !el.contains(e.relatedTarget) && e.relatedTarget !== button) later(); });
        el.addEventListener('toggle', () => { if (card === el && !el.querySelector('details[data-anim]')) place(); }, true);
        el.addEventListener('mh-details-frame', () => {
          if (card !== el || !button.isConnected) return;
          if (el.dataset.side === 'top' && el.querySelector('details[data-anim]')) {
            const a = button.getBoundingClientRect();
            const h = el.offsetHeight;
            el.style.top = Math.round(Math.max(8, a.top - 6 - h)) + 'px';
          } else place();
        });
        document.body.appendChild(el);
        document.addEventListener('pointerdown', outside, true); document.addEventListener('click', cardAction); document.addEventListener('keydown', key, true); window.addEventListener('resize', place); window.addEventListener('scroll', place, true);
      }
      button.setAttribute('aria-expanded', 'true'); button.setAttribute('aria-controls', id); update();
    }
    function cardAction(e) {
      if (!card || !e.target || !card.contains(e.target)) return;
      if (e.target.closest && e.target.closest('[data-action="th-recover-native"]')) close(false);
    }
    function outside(e) { if (e.target !== button && !button.contains(e.target) && card && !card.contains(e.target)) close(false); }
    function key(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(true); } else if (e.key === 'ArrowDown' && e.target === button && card) { e.preventDefault(); card.focus({ preventScroll: true }); } }
    const enter = () => { clearTimeout(closeTimer); clearTimeout(openTimer); openTimer = setTimeout(open, 180); };
    const focus = () => { if (!suppressFocus) open(); };
    const blur = e => { if (!card || !e.relatedTarget || !card.contains(e.relatedTarget)) { if (!pinned) close(false); } };
    const click = e => { e.preventDefault(); e.stopPropagation(); if (pinned) close(false); else { pinned = true; open(); } };
    button.addEventListener('pointerenter', enter); button.addEventListener('pointerleave', later); button.addEventListener('focus', focus); button.addEventListener('blur', blur); button.addEventListener('click', click);
    update();
    return { button, update, close: () => close(false), destroy() { if (destroyed) return; close(false); destroyed = true; button.removeEventListener('pointerenter', enter); button.removeEventListener('pointerleave', later); button.removeEventListener('focus', focus); button.removeEventListener('blur', blur); button.removeEventListener('click', click); button.remove(); } };
  }
  MH.contextMeter = { project, body, mount };
})();
