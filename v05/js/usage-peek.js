/* 标题栏「用量」：悬停 250ms 或键盘聚焦时弹出小卡片（账号套餐与实时额度、今日 / 7 天 / 30 天 / 全部 token、迷你走势、智能体占比、管理额度/总览/明细入口）。
   点按钮只是固定/收起卡片，不跳转；只有底部按钮进入用量页。每日与累计均优先使用 GET /api/usage 汇总，账号额度走 GET /api/quota。 */
(function () {
  'use strict';
  const M = MH.model, esc = MH.esc;
  const DAYS = 14;
  let card = null, btn = null, pinned = false, tOpen = null, tClose = null, data = null, at = 0, loading = null, generation = 0, loadError = false;
  let quotaData = null, quotaAt = 0, quotaLoading = null, quotaError = null;
  const quotaEngineAt = new Map();
  const quotaEngineLoading = new Map();
  const compact = (n) => (MH.stKit && MH.stKit.compact ? MH.stKit.compact(n || 0) : String(n || 0));
  function mergeQuotaPayload(prev, next) {
    const base = Array.isArray(prev && prev.accounts) ? prev.accounts.slice() : [];
    const incoming = Array.isArray(next && next.accounts) ? next.accounts : (next && next.account ? [next.account] : []);
    incoming.forEach((acc) => {
      if (!acc || !acc.engine) return;
      const idx = base.findIndex((x) => x && x.engine === acc.engine);
      if (idx >= 0) base[idx] = acc;
      else base.push(acc);
    });
    return { accounts: base, fetchedAt: (next && next.fetchedAt) || (prev && prev.fetchedAt) || new Date().toISOString() };
  }
  function load(force) {
    if (force) at = 0;
    if (data && Date.now() - at < 60000) return Promise.resolve(data);
    if (!loading) {
      const version = generation;
      const operation = MH.api.get('/api/usage').then((r) => {
        if (version !== generation) { loading = null; return load(); }
        data = r; at = Date.now(); loadError = false;
        if (r && Array.isArray(r.accounts) && r.accounts.length && (!quotaData || !quotaData.fetchedAt)) {
          quotaData = { accounts: r.accounts, fetchedAt: r.quotaFetchedAt || null };
        }
        MH.emit('usage:updated', r); paint(r); return r;
      }, (error) => {
        if (version !== generation) { loading = null; return load(); }
        loadError = true; MH.emit('usage:error'); if (card) paint(data || { error: true }); throw error;
      })
        .finally(() => { if (loading === operation) loading = null; });
      loading = operation;
    }
    return loading;
  }
  function loadQuota(force, engine) {
    const eng = typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : '';
    if (eng) {
      if (force) quotaEngineAt.delete(eng);
      const cachedAt = quotaEngineAt.get(eng) || quotaAt;
      const hasAcc = quotaData && Array.isArray(quotaData.accounts) && quotaData.accounts.some((a) => a && a.engine === eng);
      if (!force && hasAcc && cachedAt && Date.now() - cachedAt < 180000) return Promise.resolve(quotaData);
      if (!quotaEngineLoading.has(eng)) {
        const qs = '?engine=' + encodeURIComponent(eng) + (force ? '&refresh=1' : '');
        const op = MH.api.get('/api/quota' + qs).then((r) => {
          if (quotaEngineLoading.get(eng) === op) quotaEngineLoading.delete(eng);
          quotaData = mergeQuotaPayload(quotaData, r);
          quotaEngineAt.set(eng, Date.now());
          quotaError = null;
          MH.emit('quota:updated', quotaData);
          return quotaData;
        }, (err) => {
          if (quotaEngineLoading.get(eng) === op) quotaEngineLoading.delete(eng);
          quotaError = (err && err.message) || '读取账户额度失败';
          MH.emit('quota:error', quotaError);
          return quotaData;
        }).finally(() => { if (quotaEngineLoading.get(eng) === op) quotaEngineLoading.delete(eng); });
        quotaEngineLoading.set(eng, op);
        MH.emit('quota:loading', eng);
      }
      return quotaEngineLoading.get(eng);
    }
    if (force) { quotaAt = 0; quotaEngineAt.clear(); }
    if (!force && quotaData && quotaAt && Date.now() - quotaAt < 180000) return Promise.resolve(quotaData);
    if (!quotaLoading) {
      const op = MH.api.get('/api/quota' + (force ? '?refresh=1' : '')).then((r) => {
        if (quotaLoading === op) quotaLoading = null;
        quotaData = r || { accounts: [], fetchedAt: null };
        quotaAt = Date.now();
        (quotaData.accounts || []).forEach((a) => { if (a && a.engine) quotaEngineAt.set(a.engine, quotaAt); });
        quotaError = null;
        MH.emit('quota:updated', quotaData);
        return quotaData;
      }, (err) => {
        if (quotaLoading === op) quotaLoading = null;
        quotaError = (err && err.message) || '读取账户额度失败';
        MH.emit('quota:error', quotaError);
        return quotaData;
      }).finally(() => { if (quotaLoading === op) quotaLoading = null; });
      quotaLoading = op;
      MH.emit('quota:loading', null);
    }
    return quotaLoading;
  }
  function currentQuota(r) {
    if (quotaData && Array.isArray(quotaData.accounts) && (quotaData.accounts.length || quotaData.fetchedAt)) return quotaData;
    const src = r || data;
    if (src && Array.isArray(src.accounts) && src.accounts.length) {
      return { accounts: src.accounts, fetchedAt: src.quotaFetchedAt || null };
    }
    return quotaData;
  }
  function windowTitle(w) {
    const mins = Number(w && w.windowDurationMins);
    if (mins === 10080 || w?.windowLabel === '7d') return '每周限额';
    if (mins === 300 || w?.windowLabel === '5h') return '5 小时限额';
    const m = String((w && w.windowLabel) || '').match(/^(\d+(?:\.\d+)?)([mhd])$/);
    if (m) return m[1] + ' ' + { m: '分钟', h: '小时', d: '天' }[m[2]] + '限额';
    if (w && w.kind === 'period') return '本周期限额';
    return w && w.kind === 'secondary' ? '长周期限额' : '短周期限额';
  }
  function remainingInfo(w) {
    const used = w && w.usedPercent != null && isFinite(Number(w.usedPercent)) ? Math.max(0, Math.min(100, Number(w.usedPercent))) : null;
    const rem = w && w.remainingPercent != null && isFinite(Number(w.remainingPercent))
      ? Math.max(0, Math.min(100, Math.round(Number(w.remainingPercent) * 10) / 10))
      : (used == null ? null : Math.max(0, Math.round((100 - used) * 10) / 10));
    const reached = Boolean((w && w.reached) || (rem != null && rem <= 0));
    const text = rem == null ? '未知' : reached ? '已用完' : '剩余 ' + rem + '%';
    return { used, rem, reached, text };
  }
  function creditsLabel(acc) {
    const ec = acc && acc.extraCredits;
    if (!ec || typeof ec !== 'object') return null;
    if (ec.unlimited) return '无限额度';
    const raw = ec.balance == null ? '' : String(ec.balance).trim();
    if (!raw || raw === '0' || raw === '0.0' || raw === '0.00' || raw === '$0' || raw === '$0.00') return '额度：0';
    return '额度：' + raw;
  }
  function resetLabel(w) {
    if (!w) return '';
    const iso = w.resetsAtIso || (w.resetsAt ? new Date(Number(w.resetsAt) * 1000).toISOString() : null);
    if (!iso) return w.resetsIn || '';
    const diff = Date.parse(iso) - Date.now();
    if (!isFinite(diff)) return w.resetsIn || '';
    if (diff <= 0) return '已到重置时间';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return mins + ' 分钟后重置';
    const hours = Math.round(mins / 60);
    if (hours < 48) return hours + ' 小时后重置';
    return Math.round(hours / 24) + ' 天后重置';
  }
  function formatCreditDate(isoOrUnix) {
    const ms = typeof isoOrUnix === 'number' ? isoOrUnix * 1000 : Date.parse(isoOrUnix || '');
    if (!isFinite(ms)) return '';
    const d = new Date(ms), now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const mdhm = pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    return d.getFullYear() === now.getFullYear() ? mdhm : d.getFullYear() + '-' + mdhm;
  }
  function expiresLabel(credit) {
    if (!credit) return '';
    const iso = credit.expiresAtIso || (credit.expiresAt ? new Date(Number(credit.expiresAt) * 1000).toISOString() : null);
    if (!iso) return credit.expiresIn || '不自动过期';
    const diff = Date.parse(iso) - Date.now();
    if (!isFinite(diff)) return credit.expiresIn || '';
    if (diff <= 0) return '已过期';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return mins + ' 分钟后到期';
    const hours = Math.round(mins / 60);
    if (hours < 48) return hours + ' 小时后到期';
    return Math.round(hours / 24) + ' 天后到期';
  }
  function expiresSoon(credit) {
    if (!credit) return false;
    const iso = credit.expiresAtIso || (credit.expiresAt ? new Date(Number(credit.expiresAt) * 1000).toISOString() : null);
    if (!iso) return false;
    const diff = Date.parse(iso) - Date.now();
    return isFinite(diff) && diff > 0 && diff <= 7 * 86400 * 1000;
  }
  function grantedLabel(credit) {
    if (!credit) return '';
    const iso = credit.grantedAtIso || (credit.grantedAt ? new Date(Number(credit.grantedAt) * 1000).toISOString() : null);
    if (!iso) return credit.grantedAgo || '';
    const diff = Date.now() - Date.parse(iso);
    if (!isFinite(diff)) return credit.grantedAgo || '';
    if (diff < 60000) return '刚刚获得';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return mins + ' 分钟前获得';
    const hours = Math.round(mins / 60);
    if (hours < 48) return hours + ' 小时前获得';
    return Math.round(hours / 24) + ' 天前获得';
  }
  const resetInFlight = new Set();
  function newResetKey() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    return 'rc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 12);
  }
  function resetCreditsHtml(acc) {
    const rc = acc && acc.resetCredits;
    const count = rc && Number(rc.availableCount) > 0 ? Number(rc.availableCount) : 0;
    if (!count) return '';
    const eng = acc.engine || 'codex';
    const list = Array.isArray(rc.credits) ? rc.credits.filter((c) => c && c.id) : [];
    const rows = list.map((c, idx) => {
      const grantedAt = formatCreditDate(c.grantedAtIso || c.grantedAt);
      const grantedRel = grantedLabel(c);
      const expiresAt = formatCreditDate(c.expiresAtIso || c.expiresAt);
      const expiresRel = expiresLabel(c);
      const soon = expiresSoon(c);
      const busy = resetInFlight.has(eng + ':' + c.id) || resetInFlight.has(eng + ':*');
      const grantedText = [grantedAt ? grantedAt + ' 获得' : '', grantedRel ? '（' + grantedRel.replace(/获得$/, '') + '）' : ''].join('');
      const expiresText = expiresAt ? (expiresRel + '（' + expiresAt + '）') : expiresRel;
      return '<div class="us-rc-row">' +
        '<div class="us-rc-info">' +
        '<span class="us-rc-idx">重置券 #' + (idx + 1) + '</span>' +
        (grantedText ? '<span class="us-rc-meta">' + esc(grantedText) + '</span>' : '') +
        (expiresText ? '<span class="us-rc-exp' + (soon ? ' is-soon' : '') + '">' + esc(expiresText) + '</span>' : '') +
        '</div>' +
        '<button class="btn btn-secondary btn-sm us-rc-btn" type="button" data-action="quota-reset-credit" data-engine="' + esc(eng) + '" data-credit-id="' + esc(c.id) + '"' + (busy ? ' disabled' : '') + '>' +
        (busy ? '<span class="spinner spinner-sm"></span>重置中' : '手动重置') + '</button></div>';
    }).join('');
    if (!rows) {
      const busy = resetInFlight.has(eng + ':*');
      return '<div class="us-rc-box"><div class="us-rc-row"><div class="us-rc-info"><span class="us-rc-idx">可用重置 ' + esc(String(count)) + ' 次</span><span class="us-rc-meta">未返回单张明细，可点击由官方按顺序消耗 1 次</span></div>' +
        '<button class="btn btn-secondary btn-sm us-rc-btn" type="button" data-action="quota-reset-credit" data-engine="' + esc(eng) + '"' + (busy ? ' disabled' : '') + '>' +
        (busy ? '<span class="spinner spinner-sm"></span>重置中' : '手动重置') + '</button></div></div>';
    }
    return '<div class="us-rc-box"><div class="us-rc-list">' + rows + '</div></div>';
  }
  function executeResetCredit(engine, creditId) {
    const eng = engine || 'codex';
    const key = eng + ':' + (creditId || '*');
    if (resetInFlight.has(key)) return Promise.resolve(null);
    const idempotencyKey = newResetKey();
    resetInFlight.add(key);
    MH.emit('quota:updated', currentQuota(data) || { accounts: [], fetchedAt: null });
    return MH.api.post('/api/quota/reset-credit', {
      engine: eng,
      ...(creditId ? { creditId } : {}),
      idempotencyKey
    }).then((res) => {
      const outcome = res && res.outcome;
      const msg = outcome === 'reset' ? '已使用 1 次重置券，限额已重置'
        : outcome === 'nothingToReset' ? '当前没有可重置的限额窗口，未消耗重置券'
          : outcome === 'noCredit' ? '当前没有可用的重置券'
            : outcome === 'alreadyRedeemed' ? '本次重置请求已经生效'
              : '重置请求已返回：' + (outcome || '未知状态');
      if (MH.toast) MH.toast(msg, outcome === 'reset' ? { icon: 'check-circle' } : undefined);
      if (res && res.quota) {
        quotaData = res.quota;
        quotaAt = Date.now();
        quotaError = null;
        MH.emit('quota:updated', quotaData);
        if (card) paint(data);
      } else {
        loadQuota(true).catch(() => {});
      }
      return res;
    }, (err) => {
      if (MH.toast) MH.toast('手动重置失败：' + ((err && err.message) || '未知错误'));
      throw err;
    }).finally(() => {
      resetInFlight.delete(key);
      MH.emit('quota:updated', currentQuota(data) || { accounts: [], fetchedAt: null });
      if (card) paint(data);
    });
  }
  MH.actions = MH.actions || {};
  MH.actions['quota-reset-credit'] = function (el) {
    const engine = (el && el.dataset && el.dataset.engine) || 'codex';
    const creditId = (el && el.dataset && el.dataset.creditId) || null;
    const q = currentQuota(data);
    const acc = q && Array.isArray(q.accounts) ? q.accounts.find((a) => a && a.engine === engine) : null;
    const credit = creditId && acc && acc.resetCredits && Array.isArray(acc.resetCredits.credits)
      ? acc.resetCredits.credits.find((c) => c && c.id === creditId) : null;
    const detailParts = [];
    if (credit) {
      const g = formatCreditDate(credit.grantedAtIso || credit.grantedAt);
      const e = formatCreditDate(credit.expiresAtIso || credit.expiresAt);
      const eRel = expiresLabel(credit);
      if (g) detailParts.push('获得于 ' + g);
      if (e) detailParts.push(eRel + '（' + e + '）');
      else if (eRel) detailParts.push(eRel);
    }
    const desc = '确认消耗 1 次 ' + MH.engineName(engine) + ' 重置券并尝试立即重置当前限额窗口吗？' +
      (detailParts.length ? '\n' + detailParts.join(' · ') : '') +
      '\n如果当前没有可重置的限额窗口，官方接口会返回提示且不会扣除重置券。';
    if (typeof MH.confirm === 'function') {
      MH.confirm({
        title: '确认手动重置限额？',
        desc,
        ok: '确认重置',
        onOk: () => executeResetCredit(engine, creditId).catch(() => {})
      });
    } else {
      executeResetCredit(engine, creditId).catch(() => {});
    }
  };
  function sourceTitle(acc) {
    if (acc && acc.planLabel) return '你的 ' + acc.planLabel + ' 套餐';
    if (acc && acc.auth === 'apiKey') return 'API 密钥';
    if (acc && acc.auth === 'google') return 'Google 账户';
    return '官方账户';
  }
  function parseAuthDetail(detail) {
    const raw = String(detail || '').trim();
    if (!raw) return { email: '', source: '', raw: '' };
    const parts = raw.split(' · ').map((s) => s.trim()).filter(Boolean);
    let email = '', source = '';
    parts.forEach((p) => {
      if (!email && /@[^\s@]+\.[^\s@]+/.test(p)) email = p;
      else if (!source) source = p;
    });
    if (!source && !email) source = raw;
    return { email, source, raw };
  }
  function credOf(engine) {
    const h = (M.harnesses || []).find((x) => x.id === engine) || null;
    const c = typeof M.connection === 'function' ? M.connection(engine) : null;
    const auth = (h && h.auth) || (c && c.auth) || null;
    const status = String((auth && auth.status) || '');
    const parsed = parseAuthDetail(auth && auth.detail);
    return {
      found: !!(h ? h.found : c && c.found),
      enabled: (c ? c.enabled !== false : true) && (h ? h.enabled !== false : true),
      status,
      ok: status === 'ok' || status === 'logged_in',
      needsLogin: /needs_login|logged_out|revoked|unauth/i.test(status),
      email: parsed.email,
      source: parsed.source,
      detail: parsed.raw,
      loginCmd: (h && h.loginCmd) || ''
    };
  }
  function invalidate() {
    at = 0; generation++;
    MH.emit('usage:stale');
    if (card) load().catch(() => {});
  }
  const terminal = (status) => ['completed', 'failed', 'cancelled', 'interrupted', 'stopped'].includes(status);
  const usageKeys = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens', 'usageComplete', 'usageSource', 'inputIncludesCached', 'cacheAccounting'];
  const sessionEnds = new Map(), sessionQuickSig = new Map(), taskEnds = new Map();
  let deferredSessionIds = null;
  function cacheAccountingSig(ca) {
    if (ca == null) return '';
    if (typeof ca !== 'object') return String(ca);
    try { return JSON.stringify(ca); } catch (_) { return ''; }
  }
  function sessionQuickSummary(session) {
    const msgs = session && session.messages;
    if (!Array.isArray(msgs) || !msgs.length) return '0';
    let count = 0, tokenSum = 0;
    const metaParts = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || m.role !== 'agent' || !terminal(m.status)) continue;
      count++;
      const u = m.usage;
      if (u) {
        tokenSum += (u.totalTokens || 0) + (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cachedInputTokens || 0)
          + (u.cacheWriteInputTokens || 0) + (u.reasoningOutputTokens || 0) + (u.usageComplete ? 1 : 0);
        metaParts.push((m.taskId || m.id || '') + ':' + m.status + ':' + (u.usageSource || '') + ':'
          + (u.inputIncludesCached == null ? '' : (u.inputIncludesCached ? '1' : '0')) + ':' + cacheAccountingSig(u.cacheAccounting));
      } else {
        metaParts.push((m.taskId || m.id || '') + ':' + m.status);
      }
    }
    return count + '|' + tokenSum + '|' + metaParts.join(';');
  }
  function sessionSignature(session) {
    return (session.messages || []).filter((m) => m && m.role === 'agent' && terminal(m.status)).map((m) =>
      [m.taskId || m.id, m.status, ...usageKeys.map((key) => m.usage && m.usage[key])]);
  }
  /* 第一次看到一个会话的已结束回合（例如用量页读取旧会话明细）时，若这些回合都早于上次读取汇总一分钟以上，
     后端汇总里早已包含它们，不必重新读取；其余变化（新回合、用量元数据补写、没有结束时间）一律失效重读。 */
  function discoveredOnly(session) {
    if (!data || !at) return false;
    const done = (session.messages || []).filter((m) => m && m.role === 'agent' && terminal(m.status));
    return done.length > 0 && done.every((m) => { const t = Date.parse(m.finishedAt || ''); return Number.isFinite(t) && t < at - 60000; });
  }
  function applySessionUsage(session) {
    if (!session || !session.id) return;
    const quick = sessionQuickSummary(session);
    if (sessionQuickSig.get(session.id) === quick) return;
    sessionQuickSig.set(session.id, quick);
    const rows = sessionSignature(session), signature = JSON.stringify(rows), previous = sessionEnds.get(session.id);
    sessionEnds.set(session.id, signature);
    if (!rows.length || previous === signature) return;
    if ((previous === undefined || previous === '[]') && discoveredOnly(session)) return;
    invalidate();
  }
  function onSession(session) {
    if (MH.embed || !session || !session.id) return;
    if (typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function') {
      if (!deferredSessionIds) {
        deferredSessionIds = new Set();
        MH.afterTyping(() => {
          const ids = deferredSessionIds;
          deferredSessionIds = null;
          if (!ids) return;
          ids.forEach((id) => {
            const fresh = (M.session && M.session(id)) || (M.children && M.children.get && M.children.get(id));
            if (fresh) applySessionUsage(fresh);
          });
        });
      }
      deferredSessionIds.add(session.id);
      return;
    }
    applySessionUsage(session);
  }
  function onTasks() {
    if (MH.embed) return;
    let changed = false;
    (M.tasks || []).forEach((task) => {
      if (!terminal(task.status)) return;
      const signature = [task.status, task.finishedAt, task.responseMessageId].join('|');
      if (taskEnds.get(task.id) !== signature) { taskEnds.set(task.id, signature); changed = true; }
    });
    if (changed) invalidate();
  }
  if (!MH.embed) {
    (M.sessions || []).forEach((s) => { sessionQuickSig.set(s.id, sessionQuickSummary(s)); sessionEnds.set(s.id, JSON.stringify(sessionSignature(s))); });
    if (M.children && typeof M.children.values === 'function') for (const s of M.children.values()) { sessionQuickSig.set(s.id, sessionQuickSummary(s)); sessionEnds.set(s.id, JSON.stringify(sessionSignature(s))); }
    (M.tasks || []).filter((t) => terminal(t.status)).forEach((t) => taskEnds.set(t.id, [t.status, t.finishedAt, t.responseMessageId].join('|')));
  }
  // refreshTasks emits one tasks event per batch, even for multiple status alerts.
  MH.on('session', onSession); MH.on('tasks', onTasks); MH.on('usage:dirty', invalidate);
  MH.on('quota:updated', (q) => { if (q && q !== quotaData) { quotaData = q; quotaAt = Date.now(); quotaError = null; if (card) paint(data); } });
  MH.usagePeek = Object.assign(MH.usagePeek || {}, {
    load, current: () => data, invalidate,
    loadQuota, quota: () => currentQuota(data),
    quotaStatus: (engine) => {
      const eng = typeof engine === 'string' && engine.trim() ? engine.trim().toLowerCase() : '';
      return { loading: Boolean(quotaLoading || (eng ? quotaEngineLoading.has(eng) : quotaEngineLoading.size > 0)), error: quotaError };
    },
    quotaHelpers: { windowTitle, remainingInfo, creditsLabel, resetLabel, formatCreditDate, expiresLabel, expiresSoon, grantedLabel, resetCreditsHtml, executeResetCredit, sourceTitle, parseAuthDetail, credOf }
  });
  function spark(vals) {
    const w = 112, h = 30, n = vals.length, bw = w / (n || 1), max = Math.max(0, ...vals.map((v) => v || 0));
    const r = (x) => Math.round(x * 10) / 10;
    return '<svg viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" aria-hidden="true">' + vals.map((v, i) => {
      const hh = v > 0 && max > 0 ? Math.max(2, (v / max) * h) : 2;
      return '<rect' + (v > 0 ? (i === n - 1 ? ' class="is-today"' : '') : ' class="is-zero"') + ' x="' + r(i * bw + 1) + '" y="' + r(h - hh) + '" width="' + r(Math.max(1, bw - 2)) + '" height="' + r(hh) + '" rx="1.5"/>';
    }).join('') + '</svg>';
  }
  /** 当前打开的对话（含并行小组成员）已记录的用量：按任务去重，未返回用量的回合单独计数 */
  function sessionUsage(sid) {
    const s = sid && M.session ? M.session(sid) : null;
    if (!s) return null;
    const kids = M.childrenOf ? M.childrenOf(s.id) : [];
    const seen = new Set();
    const out = { title: s.title || '新任务', total: 0, input: null, output: null, turns: 0, unknown: 0, known: false };
    // Prefer a member's own receipt. Parent mirrors provide a fallback while
    // the directory only contains a summary of that member's session.
    kids.concat(s).forEach((x) => (x.messages || []).forEach((m) => {
      if (!MH.usagePeek.isUsageMessage(m) || !terminal(m.status)) return;
      const id = m.taskId || (m.laneSessionId && m.laneMessageId ? m.laneSessionId + ':' + m.laneMessageId : x.id + ':' + m.id);
      if (seen.has(id)) return;
      seen.add(id);
      out.turns++;
      const facts = MH.usagePeek.turnAccounting(m.usage);
      if (facts.totalTokens == null) out.unknown++;
      else { out.known = true; out.total += facts.totalTokens; }
      if (facts.promptInputTokens != null) out.input = (out.input || 0) + facts.promptInputTokens;
      if (facts.outputTokens != null) out.output = (out.output || 0) + facts.outputTokens;
    }));
    return out;
  }
  // Paired counters describe eligible samples; coverage is a separate fact.
  function cacheCoverageFacts(t) {
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const read = count(t.cacheHitReadTokens), input = count(t.cacheHitInputTokens);
    const recorded = count(t.recordedTurns), unknown = count(t.unknownTurns), partial = count(t.partialTurns), missing = count(t.cacheHitUnknownTurns);
    const sum = recorded !== null && unknown !== null ? recorded + unknown : null;
    const total = t.turnCountKnown === false || !Number.isSafeInteger(sum) ? null : sum;
    const invalidValue = key => t[key] != null && count(t[key]) === null;
    const invalid = t.cacheSampleInvalid === true || ['cacheHitReadTokens', 'cacheHitInputTokens', 'recordedTurns', 'unknownTurns', 'partialTurns', 'cacheHitUnknownTurns'].some(invalidValue)
      || sum !== null && !Number.isSafeInteger(sum) || read !== null && input !== null && read > input
      || total !== null && missing !== null && missing > total || recorded !== null && partial !== null && partial > recorded
      || unknown !== null && missing !== null && missing < unknown;
    const coverageKnown = !t.unavailable && !invalid && !t.cachePairIncomplete && t.cacheCoverageKnown !== false && total !== null && missing !== null && partial !== null
      && (read !== null && input !== null || missing === total);
    const known = coverageKnown ? total - missing : null;
    const conflict = invalid || known === 0 && input !== null && input > 0;
    const rate = !t.unavailable && !conflict && !t.cachePairIncomplete && read !== null && input !== null && input > 0 ? (Math.round(read / input * 1000) / 10) + '%' : null;
    const complete = coverageKnown && !conflict && missing === 0 && unknown === 0 && partial === 0;
    const overall = complete && read !== null && input !== null ? input === 0 ? '—' : rate || '未知' : '未知';
    const coverage = conflict ? '缓存口径无效或冲突' : coverageKnown ? '缓存口径已知 ' + known + '/' + total + ' 轮 · 未知 ' + missing + ' 轮（缺失或无效）' : '缓存覆盖轮次未知';
    return { read, input, rate, overall, coverage, conflict, partial, coverageKnown };
  }
  /** 缓存一行：累计缓存读取 + 已知样本；完整口径只在悬停提示里 */
  function cacheRow(t) {
    if (!(t.recordedTurns || t.unknownTurns || t.cacheHitReadTokens != null || t.cacheHitInputTokens != null)) return '';
    const cache = cacheCoverageFacts(t), hitRate = cache.overall;
    const sample = cache.overall === '未知' && cache.rate !== null;
    const parts = [hitRate === '未知' ? '累计缓存命中率未知' : hitRate === '—' ? '没有可用于计算比例的输入 Token' : '累计缓存命中率 ' + hitRate];
    if (sample) parts.push('已知样本命中率 ' + cache.rate, '已知样本缓存读取 ' + cache.read + ' token', '样本逻辑输入 ' + cache.input + ' token');
    parts.push(cache.coverage);
    if (cache.partial > 0) parts.push(cache.partial + ' 轮用量不完整');
    if (cache.overall === '未知') parts.push('总体命中率未知');
    const tip = parts.join(' · ') + '。按累计缓存读取 ÷ 已知完整逻辑输入计算，不是当前回合或计费节省比例。';
    return '<div class="up-cache" data-cache-sample><span>累计缓存命中率</span><b' + (hitRate === '未知' ? ' class="is-unknown"' : '') + '>' + esc(hitRate) + '</b>' +
      (sample ? '<span class="up-cache-sample">· <span>已知样本命中率</span> <b>' + esc(cache.rate) + '</b></span>' : '') +
      '<button class="up-info" type="button" data-tip="' + esc(tip) + '" aria-label="' + esc('缓存口径：' + tip) + '">' + MH.icon('info') + '</button></div>';
  }
  const SERIES = { pi: 1, codex: 1, claude: 1, grok: 1, gemini: 1, kimi: 1, qwen: 1 };
  function body(r) {
    const t = (r && r.totals) || {};
    const inpVal = t.promptInputTokens != null ? t.promptInputTokens
      : (t.inputTokens != null && t.cachedInputTokens != null && t.inputTokens < t.cachedInputTokens && t.totalTokens != null && t.outputTokens != null && t.totalTokens >= t.outputTokens)
        ? t.totalTokens - t.outputTokens : t.inputTokens;
    const head = '<div class="up-head"><span class="up-head-title">' + MH.sym('mod-usage', 16, 'chart') + '用量概览</span>' +
      (r && !r.error && at ? '<span class="up-head-time">' + esc(MH.clockTime(new Date(at).toISOString())) + ' 更新</span>' : '') + '</div>';
    const cache = r && !r.error ? cacheRow(t) : '';
    const more = '<div class="up-foot"><button class="up-more" type="button" data-up="more">用量总览' + MH.icon('arrow-right') + '</button>' +
      '<button class="up-more" type="button" data-up="detail">调用明细' + MH.icon('arrow-right') + '</button></div>';
    const emptyBox = (icName, title, desc) => '<div class="mh-empty is-compact"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon(icName) + '</div><div class="mh-empty-title">' + esc(title) + '</div>' + (desc ? '<div class="mh-empty-desc">' + esc(desc) + '</div>' : '') + '</div>';
    if (!r) return head + '<div class="up-empty"><span class="spinner spinner-sm"></span> 正在读取…</div>' + more;
    if (r.error) return head + emptyBox('alert-circle', '读取用量失败', '请稍后重试或检查本机服务状态') + more;
    if (t.recordedTurns == null || t.unknownTurns == null) return head + emptyBox('chart', '回合覆盖尚未返回', '保留已报告的用量事实') + cache + more;
    if (!t.recordedTurns) return head + emptyBox('chart', t.unknownTurns ? '没有返回 token 用量' : '还没有用量记录', t.unknownTurns ? '已运行 ' + t.unknownTurns + ' 轮，但没有返回 token 用量' : '发起对话后这里会自动统计 token 消耗') + cache + more;
    const d30 = MH.usagePeek && MH.usagePeek.computeDaily ? MH.usagePeek.computeDaily(30, r).days : [];
    const dd = d30.slice(-DAYS);
    const vals = dd.map((d) => d.total || 0), today = d30.length ? d30[d30.length - 1] : { total: 0, turns: 0 };
    const sumOf = (list) => {
      const turns = list.reduce((a, d) => a + (d.turns || 0), 0);
      const hasKnown = list.some((d) => d.turns > 0 && d.total != null);
      return { total: list.reduce((a, d) => a + (d.total || 0), 0), turns, unknown: turns > 0 && !hasKnown };
    };
    const w7 = sumOf(d30.slice(-7)), w30 = sumOf(d30);
    const sum = vals.reduce((a, b) => a + (b || 0), 0);
    const rangeUnknown = dd.some((d) => d.turns && d.total != null) === false && dd.some((d) => d.turns > 0);
    const allTurns = (t.recordedTurns || 0) + (t.unknownTurns || 0);
    const cell = (val, label) => '<div class="up-kpi-cell tnum"><b' + (val === '总量未知' ? ' class="is-unknown"' : '') + '>' + esc(val) + '</b><span>' + label + '</span></div>';
    const route = MH.state && MH.state.route;
    const cur = route && route.name === 'task' ? sessionUsage(route.params.id) : null;
    const coverage = [t.partialTurns ? t.partialTurns + ' 轮用量不完整' : '', t.unknownTurns ? t.unknownTurns + ' 轮没有返回 token 用量' : '',
      '缓存读取 ' + (t.cachedInputTokens == null ? '未知' : compact(t.cachedInputTokens)),
      t.costUsd == null ? '费用未知' : '费用 $' + Number(t.costUsd).toFixed(4)].filter(Boolean).join(' · ');
    const strip = [
      inpVal != null ? '<span>输入<b>' + esc(compact(inpVal)) + '</b></span>' : '',
      t.outputTokens != null ? '<span>输出<b>' + esc(compact(t.outputTokens)) + '</b></span>' : '',
      '<span>缓存读取<b>' + esc(t.cachedInputTokens == null ? '未知' : compact(t.cachedInputTokens)) + '</b></span>',
      t.costUsd != null ? '<span>费用<b>$' + esc(Number(t.costUsd).toFixed(4)) + '</b></span>' : ''
    ].filter(Boolean).join('');
    const top = (r.engines || []).filter((e) => e.totalTokens).sort((a, b) => b.totalTokens - a.totalTokens).slice(0, 3);
    const topMax = top.reduce((m, e) => Math.max(m, e.totalTokens || 0), 0);
    const engTotal = (r.engines || []).reduce((s, e) => s + (e.totalTokens || 0), 0) || t.totalTokens || 0;
    const hero = '<div class="upk-hero">' + cell(today.total == null && today.turns ? '总量未知' : compact(today.total), '今天 · ' + today.turns + ' 轮') +
      '<div class="upk-spark">' + (sum ? spark(vals) + '<span>近 ' + DAYS + ' 天 · ' + esc(compact(sum)) + '</span>' : '<span>' + (rangeUnknown ? '近 ' + DAYS + ' 天未返回 token' : '近 ' + DAYS + ' 天没有用量') + '</span>') + '</div></div>';
    return head +
      (cur ? '<div class="up-cur tnum"><span class="up-cur-label">当前对话累计</span><span class="up-cur-title">' + esc(cur.title) + '</span><b>' + esc(cur.known ? compact(cur.total) : cur.turns ? '未知' : '0') + '</b>' +
        '<span class="up-cur-sub">' + cur.turns + ' 轮' + (cur.known ? ' · 输入 ' + esc(cur.input == null ? '未知' : compact(cur.input)) + ' · 输出 ' + esc(cur.output == null ? '未知' : compact(cur.output)) : '') + (cur.unknown ? ' · ' + cur.unknown + ' 轮未返回总量' : '') + '</span></div>' : '') +
      '<div class="up-sub">全部空间 · 全部模型</div>' +
      '<div class="upk">' + hero + '<div class="upk-row">' +
      cell(w7.unknown ? '总量未知' : compact(w7.total), '7 天 · ' + w7.turns + ' 轮') +
      cell(w30.unknown ? '总量未知' : compact(w30.total), '30 天 · ' + w30.turns + ' 轮') +
      cell(t.totalTokens == null ? '总量未知' : compact(t.totalTokens), '全部 · ' + allTurns + ' 轮') + '</div></div>' +
      (top.length ? '<div class="up-list upk-list">' + top.map((e) => {
        const pct = topMax && e.totalTokens ? Math.max(3, Math.round((e.totalTokens / topMax) * 100)) : 0, id = e.engine || 'unknown';
        const share = engTotal > 0 && e.totalTokens ? Math.round((e.totalTokens / engTotal) * 100) : null;
        const name = id !== 'unknown' ? MH.engineName(id) : '未记录智能体';
        const tip = name + ' · ' + compact(e.totalTokens) + ' tokens' + (share != null ? '（占比 ' + share + '%）' : '') + (e.turns ? ' · ' + e.turns + ' 轮' : '');
        return '<div class="up-row us-k-' + (SERIES[id] ? id : 'other') + '" title="' + esc(tip) + '">' + MH.tile(id, 18) +
          '<span class="up-name">' + esc(name) + (share != null ? ' <span class="t-4 tnum">' + share + '%</span>' : '') + '</span>' +
          '<span class="up-bar" aria-hidden="true"><i style="width:' + pct + '%"></i></span>' +
          '<span class="up-num tnum">' + esc(compact(e.totalTokens)) + '</span></div>';
      }).join('') + '</div>' : '') +
      '<div class="upk-strip" title="' + esc(coverage) + '">' + strip + '</div>' +
      (loadError ? '<div class="up-sub up-err" role="status">刷新失败，显示已缓存用量</div>' : '') +
      cache + more;
  }
  function place() {
    if (!card || !btn) return;
    const side = MH.placePopover(card, btn, { side: 'bottom', align: 'end', gap: 6, maxH: 600 }) || (card.dataset && card.dataset.side) || 'bottom';
    if (card.style && typeof card.style.setProperty === 'function') {
      const a = typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
      const left = parseFloat(card.style.left);
      const mw = card.offsetWidth || 316;
      let ox = 'right';
      if (a && Number.isFinite(left) && mw > 0) {
        const cx = (a.left || 0) + (a.width || 0) / 2;
        ox = Math.max(16, Math.min(Math.max(16, mw - 16), Math.round(cx - left))) + 'px';
      }
      card.style.setProperty('--origin', ox + ' ' + (side === 'top' ? '100%' : '0%'));
      card.style.setProperty('--pop-x', '0px');
      card.style.setProperty('--pop-y', side === 'top' ? '10px' : '-10px');
    }
  }
  function paint(r) {
    if (!card) return;
    const prevTop = card.scrollTop || 0;
    card.innerHTML = body(r);
    place();
    if (prevTop > 0) card.scrollTop = Math.min(prevTop, Math.max(0, card.scrollHeight - card.clientHeight));
  }
  function open(b) {
    clearTimeout(tClose); btn = b;
    if (card) return;
    card = document.createElement('div'); card.className = 'qpop up-card'; card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', '用量概览'); card.id = 'up-card';
    document.body.appendChild(card); b.setAttribute('aria-expanded', 'true'); b.setAttribute('aria-controls', 'up-card');
    paint(data);
    requestAnimationFrame(() => card && card.classList.add('is-in'));
    load().then(paint, () => paint(data || { error: true }));
    card.addEventListener('pointerenter', () => clearTimeout(tClose));
    card.addEventListener('pointerleave', () => { if (!pinned) later(); });
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-up="more"]')) { close(); MH.go('#/usage'); }
      else if (e.target.closest('[data-up="detail"]')) { close(); MH.go('#/usage/detail'); }
    });
    document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', key, true);
  }
  function close() {
    clearTimeout(tOpen); clearTimeout(tClose); pinned = false;
    if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.classList.remove('is-open'); }
    if (!card) return; const c = card; card = null;
    const reduced = !!((MH.motion && MH.motion.reduced && MH.motion.reduced()) || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
    const ms = reduced ? 0 : 180;
    if (ms) {
      c.classList.remove('is-in');
      c.classList.add('is-out');
      c.classList.add('is-leaving');
      if (c.style) c.style.pointerEvents = 'none';
      setTimeout(() => c.remove(), ms);
    } else c.remove();
    document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', key, true);
  }
  const later = () => { clearTimeout(tClose); tClose = setTimeout(close, 220); };
  function outside(e) { if (card && !card.contains(e.target) && !(btn && btn.contains(e.target))) close(); }
  function key(e) { if (e.key === 'Escape' && card) { e.preventDefault(); e.stopPropagation(); const b = btn; close(); if (b) b.focus(); } }
  MH.actions['usage-peek'] = (b) => {
    if (card && pinned) { close(); return; }
    pinned = true; b.classList.add('is-open'); open(b);
  };
  document.addEventListener('pointerover', (e) => {
    const b = e.target.closest && e.target.closest('.usage-btn'); if (!b || b.contains(e.relatedTarget)) return;
    load().catch(() => {});
    clearTimeout(tClose); clearTimeout(tOpen); tOpen = setTimeout(() => open(b), 250);
  });
  document.addEventListener('pointerout', (e) => {
    const b = e.target.closest && e.target.closest('.usage-btn'); if (!b || b.contains(e.relatedTarget)) return;
    clearTimeout(tOpen); if (!pinned) later();
  });
  document.addEventListener('focusin', (e) => { const b = e.target.closest && e.target.closest('.usage-btn'); if (b && b.matches(':focus-visible')) open(b); });
  document.addEventListener('focusout', (e) => { const b = e.target.closest && e.target.closest('.usage-btn'); if (b && !pinned && !(card && card.contains(e.relatedTarget))) later(); });
  MH.on('route', close);
})();
