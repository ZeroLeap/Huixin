/* Antigravity 多账号切换、统一套餐色标、Editorial 头像降级、Google OAuth 授权、本机 CLI 绑定与 RT JSON 导入导出 */
(function () {
  const MH = window.MH;
  if (!MH) return;
  const esc = MH.esc;

  const TIER_OVERRIDE_KEY = 'mh_agy_tier_overrides_v1';
  const CLI_LOGIN_TIMEOUT_MS = 180000;

  const TIER_META = {
    'ultra-20x':     { key: 'ultra-20x',     label: 'Ultra 20x',     cls: 'is-tier-ultra-20x', ringCls: 'is-ring-ultra-20x', order: 1, crown: true },
    'ultra-5x':      { key: 'ultra-5x',      label: 'Ultra 5x',      cls: 'is-tier-ultra-5x',  ringCls: 'is-ring-ultra-5x',  order: 2 },
    'ultra':         { key: 'ultra',         label: 'Ultra',         cls: 'is-tier-ultra',     ringCls: 'is-ring-ultra',     order: 3 },
    'pro':           { key: 'pro',           label: 'Pro',           cls: 'is-tier-pro',       ringCls: 'is-ring-pro',       order: 4 },
    'team-premium':  { key: 'team-premium',  label: 'Team Premium',  cls: 'is-tier-team',      ringCls: '',                  order: 4.6 },
    'team-standard': { key: 'team-standard', label: 'Team Standard', cls: 'is-tier-team',      ringCls: '',                  order: 4.8 },
    'team':          { key: 'team',          label: 'Team',          cls: 'is-tier-team',      ringCls: '',                  order: 5 },
    'enterprise':    { key: 'enterprise',    label: 'Enterprise',    cls: 'is-tier-team',      ringCls: '',                  order: 5.2 },
    'payg':          { key: 'payg',          label: 'PAYG',          cls: 'is-tier-pro',       ringCls: '',                  order: 5.4 },
    'plus':          { key: 'plus',          label: 'Plus',          cls: 'is-tier-team',      ringCls: '',                  order: 5.5 },
    'free':          { key: 'free',          label: 'Free',          cls: 'is-tier-free',      ringCls: '',                  order: 6 },
    'unknown':       { key: 'unknown',       label: '待识别套餐',     cls: 'is-tier-unknown',   ringCls: '',                  order: 7 },
  };

  const EDIT_TIER_CHOICES = [
    { key: '',              label: '自动识别' },
    { key: 'ultra-20x',     label: 'Ultra 20x' },
    { key: 'ultra-5x',      label: 'Ultra 5x' },
    { key: 'ultra',         label: 'Ultra' },
    { key: 'pro',           label: 'Pro' },
    { key: 'team-premium',  label: 'Team Premium' },
    { key: 'team-standard', label: 'Team Standard' },
    { key: 'team',          label: 'Team' },
    { key: 'enterprise',    label: 'Enterprise' },
    { key: 'payg',          label: 'PAYG' },
    { key: 'plus',          label: 'Plus' },
    { key: 'free',          label: 'Free' },
  ];

  const OAUTH_TIER_CHOICES = [
    { key: '',          label: '自动识别' },
    { key: 'ultra-20x', label: 'Ultra 20x' },
    { key: 'ultra-5x',  label: 'Ultra 5x' },
    { key: 'pro',       label: 'Pro' },
    { key: 'free',      label: 'Free' },
  ];

  const S = {
    loaded: false,
    loading: false,
    switchingId: null,
    capturing: false,
    refreshingAll: false,
    refreshingIds: {},
    activeAccountId: null,
    activeCli: null,
    storage: null,
    accounts: [],
    error: null,
    inflight: null,
    lastSwitchError: null,
    tierFilter: 'all',
    oauthExperimentalEnabled: false,
    savingOAuthExperimental: false,
  };

  function isOAuthExperimentalEnabled() {
    if (MH.model && MH.model.settings && typeof MH.model.settings.antigravityOAuthExperimentalEnabled === 'boolean') {
      return MH.model.settings.antigravityOAuthExperimentalEnabled === true;
    }
    return S.oauthExperimentalEnabled === true;
  }

  function syncOAuthSettingFromModel() {
    if (MH.model && MH.model.settings && typeof MH.model.settings.antigravityOAuthExperimentalEnabled === 'boolean') {
      const next = MH.model.settings.antigravityOAuthExperimentalEnabled === true;
      if (S.oauthExperimentalEnabled !== next) {
        S.oauthExperimentalEnabled = next;
        emit();
      }
    }
  }
  if (typeof MH.on === 'function') {
    MH.on('settings', syncOAuthSettingFromModel);
    MH.on('model:ready', syncOAuthSettingFromModel);
  }

  function loadTierOverrides() {
    try {
      if (typeof localStorage === 'undefined') return {};
      const raw = localStorage.getItem(TIER_OVERRIDE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveTierOverride(idOrAcc, emailOrTier, maybeTier) {
    let id = '', email = '', tierKey = '';
    if (idOrAcc && typeof idOrAcc === 'object') {
      id = String(idOrAcc.id || '').trim();
      email = String(idOrAcc.email || '').trim().toLowerCase();
      tierKey = String(emailOrTier || '').trim().toLowerCase();
    } else {
      id = String(idOrAcc || '').trim();
      if (arguments.length >= 3) {
        email = String(emailOrTier || '').trim().toLowerCase();
        tierKey = String(maybeTier || '').trim().toLowerCase();
      } else {
        tierKey = String(emailOrTier || '').trim().toLowerCase();
      }
    }
    const map = loadTierOverrides();
    const valid = Boolean(tierKey && Object.prototype.hasOwnProperty.call(TIER_META, tierKey) && tierKey !== 'unknown');
    if (valid) {
      if (id) map[id] = tierKey;
      if (email) map['email:' + email] = tierKey;
    } else {
      if (id) delete map[id];
      if (email) {
        delete map['email:' + email];
        delete map[email];
      }
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(TIER_OVERRIDE_KEY, JSON.stringify(map));
      }
    } catch (_) {}
    return map;
  }

  function lookupTierOverride(acc) {
    if (!acc || typeof acc !== 'object') return '';
    const map = loadTierOverrides();
    if (acc.id && map[acc.id] && TIER_META[map[acc.id]]) return map[acc.id];
    const em = acc.email ? String(acc.email).trim().toLowerCase() : '';
    if (em) {
      if (map['email:' + em] && TIER_META[map['email:' + em]]) return map['email:' + em];
      if (map[em] && TIER_META[map[em]]) return map[em];
    }
    return '';
  }

  function parseTierString(raw, multiplier) {
    const text = String(raw == null ? '' : raw).trim();
    const s = text.toLowerCase();
    const mult = Number(multiplier || 0);
    if (mult >= 20 || /ultra[\s_-]*20\s*[x×]|max[\s_-]*20\s*[x×]|\b20\s*[x×]\b|\bheavy\b/.test(s)) {
      return { ...TIER_META['ultra-20x'], raw: text || 'Ultra 20x', isUnknown: false };
    }
    if (mult >= 5 || /ultra[\s_-]*5\s*[x×]|max[\s_-]*5\s*[x×]|\b5\s*[x×]\b/.test(s)) {
      return { ...TIER_META['ultra-5x'], raw: text || 'Ultra 5x', isUnknown: false };
    }
    if (!s) return null;
    if (/ultra/.test(s)) {
      return { ...TIER_META.ultra, raw: text, isUnknown: false };
    }
    if (/\bpro\b|pro[\s_-]*tier|prolite|google[\s_-]*ai[\s_-]*pro|supergrok[\s_-]*pro|ai[\s_-]*premium|google[\s_-]*one[\s_-]*ai[\s_-]*premium/.test(s)) {
      return { ...TIER_META.pro, raw: text, isUnknown: false };
    }
    if (/team[\s_-]*premium|business[\s_-]*premium/.test(s)) {
      return { ...TIER_META['team-premium'], raw: text, isUnknown: false };
    }
    if (/team[\s_-]*standard|business[\s_-]*standard/.test(s)) {
      return { ...TIER_META['team-standard'], raw: text, isUnknown: false };
    }
    if (/\bpayg\b|pay[\s_-]*as[\s_-]*you[\s_-]*go/.test(s)) {
      return { ...TIER_META.payg, raw: text, isUnknown: false };
    }
    if (/\bplus\b/.test(s)) {
      return { ...TIER_META.plus, raw: text, isUnknown: false };
    }
    if (/\benterprise\b/.test(s)) {
      return { ...TIER_META.team, label: 'Enterprise', raw: text, isUnknown: false };
    }
    if (/\bteam\b|\bbusiness\b/.test(s)) {
      return { ...TIER_META.team, label: 'Team', raw: text, isUnknown: false };
    }
    if (/\bfree\b|\bstandard\b|\bgo\b|\blegacy\b|\bbasic\b|\bstarter\b/.test(s)) {
      return { ...TIER_META.free, raw: text, isUnknown: false };
    }
    return null;
  }

  function resolveTierInfo(accOrRaw, opts) {
    const o = opts || {};
    if (typeof accOrRaw === 'string') {
      const parsed = parseTierString(accOrRaw, o.quotaMultiplier);
      if (parsed) return { ...parsed, source: 'raw' };
      const trimmed = accOrRaw.trim();
      if (trimmed) {
        return { key: 'unknown', label: trimmed.length > 18 ? trimmed.slice(0, 18) + '…' : trimmed, raw: trimmed, cls: 'is-tier-unknown', ringCls: '', order: 7, source: 'raw', isUnknown: false };
      }
      return { ...TIER_META.unknown, raw: '', source: 'none', isUnknown: true };
    }
    const acc = accOrRaw && typeof accOrRaw === 'object' ? accOrRaw : null;
    if (!acc) return { ...TIER_META.unknown, raw: '', source: 'none', isUnknown: true };

    if (!o.ignoreOverride) {
      if (acc.tierSource === 'manual' && acc.tierOverride) {
        const backendOv = parseTierString(acc.tierOverride.tier || acc.tierOverride.tierLabel || '', 0);
        if (backendOv && TIER_META[backendOv.key]) {
          return { ...backendOv, raw: acc.tierOverride.tierLabel || backendOv.label, source: 'backend-override', isOverride: true, isUnknown: false };
        }
      }
      const ov = lookupTierOverride(acc);
      if (ov && TIER_META[ov]) {
        const rawBackend = String(acc.tierLabel || acc.planLabel || acc.tier || acc.plan || '').trim();
        return { ...TIER_META[ov], raw: rawBackend || TIER_META[ov].label, source: 'override', isOverride: true, isUnknown: false };
      }
    }

    const mult = Number(acc.quotaMultiplier || (acc.quota && acc.quota.quotaMultiplier) || o.quotaMultiplier || 0);
    const fields = [
      acc.tier, acc.tierLabel, acc.planTier, acc.plan, acc.planLabel,
      acc.quota && acc.quota.tier, acc.quota && acc.quota.tierLabel,
      acc.quota && acc.quota.plan, acc.quota && acc.quota.planLabel,
    ].filter((v) => v != null && String(v).trim() !== '');

    let firstCanonical = null;
    for (let i = 0; i < fields.length; i++) {
      const hit = parseTierString(fields[i], 0);
      if (!hit) continue;
      if (hit.key === 'ultra-20x' || hit.key === 'ultra-5x') return { ...hit, source: 'backend', isOverride: acc.tierSource === 'manual' };
      if (!firstCanonical) firstCanonical = hit;
    }
    if (mult >= 20) return { ...TIER_META['ultra-20x'], raw: String(fields[0] || 'Ultra 20x'), source: 'backend', isOverride: acc.tierSource === 'manual', isUnknown: false };
    if (mult >= 5) return { ...TIER_META['ultra-5x'], raw: String(fields[0] || 'Ultra 5x'), source: 'backend', isOverride: acc.tierSource === 'manual', isUnknown: false };

    const labelHint = acc.label ? parseTierString(acc.label, 0) : null;
    if (firstCanonical) {
      if (firstCanonical.key === 'ultra' && labelHint && (labelHint.key === 'ultra-20x' || labelHint.key === 'ultra-5x')) {
        return { ...labelHint, raw: firstCanonical.raw || labelHint.label, source: 'label-hint' };
      }
      return { ...firstCanonical, source: 'backend', isOverride: acc.tierSource === 'manual' };
    }
    if (labelHint) return { ...labelHint, source: 'label-hint' };

    if (fields.length) {
      const raw = String(fields[0]).trim();
      return { key: 'unknown', label: raw.length > 18 ? raw.slice(0, 18) + '…' : raw, raw, cls: 'is-tier-unknown', ringCls: '', order: 7, source: 'backend', isUnknown: false };
    }
    return { ...TIER_META.unknown, raw: '', source: 'none', isUnknown: true };
  }

  function renderTierBadge(accOrRaw, opts) {
    const o = opts || {};
    const info = resolveTierInfo(accOrRaw, o);
    if (info.isUnknown && !o.showUnknown) return '';
    const classes = ['mh-tier-badge', info.cls];
    if (o.compact) classes.push('is-compact');
    if (o.extraClass) classes.push(o.extraClass);
    const tipParts = [];
    if (info.raw && info.raw !== info.label) tipParts.push(info.raw);
    else tipParts.push(info.label);
    if (info.isOverride) tipParts.push('手动标注');
    else if (info.isUnknown) {
      const hasErr = Boolean(accOrRaw && typeof accOrRaw === 'object' && accOrRaw.status === 'error' && !accOrRaw.quota);
      tipParts.push(hasErr ? '额度拉取失败，刷新成功后自动识别，也可点击手动标注' : '点击手动标注或刷新识别套餐');
    }
    const tip = tipParts.join(' · ');
    const crown = info.crown ? '<i class="mh-tier-crown" aria-hidden="true"></i>' : '';
    if (info.isUnknown && o.clickableId) {
      return '<button class="' + classes.join(' ') + ' is-clickable" type="button" data-tier="' + esc(info.key) + '" data-agy-act="label" data-id="' + esc(o.clickableId) + '" title="' + esc(tip) + '">' + esc(info.label) + '</button>';
    }
    return '<span class="' + classes.join(' ') + '" data-tier="' + esc(info.key) + '" title="' + esc(tip) + '">' + crown + '<span>' + esc(info.label) + '</span></span>';
  }

  /* ---------- Bulletproof Editorial Avatars (Monogram + Tier Ring + CSP-Safe Image Fade-In) ---------- */
  function avatarToneIndex(acc) {
    const seed = String((acc && (acc.email || acc.name || acc.id)) || 'antigravity').trim().toLowerCase();
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) % 8;
  }

  function initials(acc) {
    const s = String((acc && (acc.name || acc.email)) || 'A').trim();
    const m = s.match(/[A-Za-z0-9\u4e00-\u9fa5]/);
    return m ? m[0].toUpperCase() : 'A';
  }

  function safeAvatarUrl(acc) {
    if (!acc || typeof acc !== 'object') return '';
    let raw = '';
    if (Object.prototype.hasOwnProperty.call(acc, 'avatarUrl')) {
      raw = typeof acc.avatarUrl === 'string' ? acc.avatarUrl.trim() : '';
      if (!raw) return '';
      if (/^\/api\/antigravity\/accounts\/[^/?#]+\/avatar(?:[?#]|$)/i.test(raw) && raw.indexOf('?') >= 0) {
        raw = raw.split('?')[0];
      }
    } else {
      raw = typeof acc.picture === 'string' ? acc.picture.trim() : '';
    }
    if (!raw) return '';
    if (/^(?:https?:\/\/|\/|data:image\/)/i.test(raw)) return raw;
    return '';
  }

  function renderAvatar(acc, opts) {
    const o = opts || {};
    const sizeCls = o.size === 'sm' ? 'is-sm' : 'is-lg';
    const toneIdx = avatarToneIndex(acc);
    const tierInfo = acc ? resolveTierInfo(acc) : null;
    const ringCls = tierInfo && tierInfo.ringCls ? ' ' + tierInfo.ringCls : '';
    const showDot = o.showDot !== undefined ? Boolean(o.showDot) : Boolean(acc && acc.isActive);
    const picUrl = safeAvatarUrl(acc);
    const imgHtml = picUrl
      ? '<img class="agy-av-img" src="' + esc(picUrl) + '" alt="" referrerpolicy="no-referrer" decoding="async">'
      : '';
    const dotHtml = showDot ? '<i class="agy-av-dot" aria-hidden="true"></i>' : '';
    const avRev = acc ? [acc.updatedAt || '', acc.lastCheckedAt || ''].filter(Boolean).join('|') : '';
    return '<span class="agy-av ' + sizeCls + ' agy-av-tone-' + toneIdx + ringCls + '"' +
      (avRev ? ' data-av-rev="' + esc(avRev) + '"' : '') + ' aria-hidden="true">' +
      '<span class="agy-av-frame">' +
        '<span class="agy-av-mono">' + esc(initials(acc)) + '</span>' +
        imgHtml +
      '</span>' +
      dotHtml +
      '</span>';
  }

  function hydrateAvatars(root) {
    if (typeof document === 'undefined') return;
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    const imgs = scope.querySelectorAll('img.agy-av-img');
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      if (img.dataset && img.dataset.agyAvBound === '1') {
        if (img.complete && img.naturalWidth > 0) img.classList.add('is-loaded');
        else if (img.complete && img.naturalWidth === 0) img.remove();
        continue;
      }
      if (img.dataset) img.dataset.agyAvBound = '1';
      if (img.complete) {
        if (img.naturalWidth > 0) img.classList.add('is-loaded');
        else img.remove();
        continue;
      }
      img.addEventListener('load', () => {
        if (!img.isConnected) return;
        if (img.naturalWidth > 0) img.classList.add('is-loaded');
        else img.remove();
      }, { once: true });
      img.addEventListener('error', () => {
        if (img.isConnected) img.remove();
      }, { once: true });
    }
  }

  let pendingTierSwapDir = null;

  function emit() {
    MH.emit('agy-accounts:updated', snapshot());
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        hydrateAvatars();
        if (pendingTierSwapDir != null) {
          const dir = pendingTierSwapDir;
          pendingTierSwapDir = null;
          if (MH.motion && typeof MH.motion.swapPane === 'function') {
            document.querySelectorAll('[data-agy-manager-host] .agy-acct-list').forEach((el) => MH.motion.swapPane(el, dir));
          }
        }
      });
    }
  }

  function snapshot() {
    return {
      loaded: S.loaded,
      loading: S.loading,
      switchingId: S.switchingId,
      capturing: S.capturing,
      refreshingAll: S.refreshingAll,
      refreshingIds: { ...S.refreshingIds },
      activeAccountId: S.activeAccountId,
      activeCli: S.activeCli,
      storage: S.storage,
      accounts: S.accounts.slice(),
      error: S.error,
      lastSwitchError: S.lastSwitchError ? { ...S.lastSwitchError } : null,
      tierFilter: S.tierFilter,
      oauthExperimentalEnabled: isOAuthExperimentalEnabled(),
      savingOAuthExperimental: S.savingOAuthExperimental,
    };
  }

  function applyListResponse(res) {
    if (!res || typeof res !== 'object') return;
    if (Array.isArray(res.accounts)) S.accounts = res.accounts;
    if (Object.prototype.hasOwnProperty.call(res, 'activeAccountId')) S.activeAccountId = res.activeAccountId || null;
    if (Object.prototype.hasOwnProperty.call(res, 'activeCli') && res.activeCli) S.activeCli = res.activeCli;
    if (typeof res.oauthExperimentalEnabled === 'boolean') {
      S.oauthExperimentalEnabled = res.oauthExperimentalEnabled;
      if (MH.model && MH.model.settings) {
        MH.model.settings.antigravityOAuthExperimentalEnabled = res.oauthExperimentalEnabled;
      }
    }
    if (res.storage) S.storage = res.storage;
    S.loaded = true;
    S.error = null;
  }

  function load(opts) {
    const o = opts || {};
    if (S.inflight && !o.force) return S.inflight;
    S.loading = true;
    emit();
    const qs = o.detect ? '?detect=1' : '';
    const p = MH.api.get('/api/antigravity/accounts' + qs).then((res) => {
      applyListResponse(res);
      return snapshot();
    }, (err) => {
      S.error = (err && err.message) || '读取 Antigravity 账号列表失败';
      return snapshot();
    }).finally(() => {
      S.loading = false;
      if (S.inflight === p) S.inflight = null;
      emit();
    });
    S.inflight = p;
    return p;
  }

  function copyStr(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(String(text || ''));
    }
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = String(text || '');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        resolve();
      } catch (err) { reject(err); }
    });
  }

  function isCliReady(acc) {
    if (!acc || typeof acc !== 'object') return false;
    if (typeof acc.cliReady === 'boolean') return acc.cliReady;
    return Boolean(acc.hasCliSnapshot === true);
  }

  function isCliRebindNeeded(acc) {
    return Boolean(acc && !isCliReady(acc) && acc.hasCliSnapshot === true);
  }

  function isOAuthOnly(acc) {
    return Boolean(acc && !isCliReady(acc) && !isCliRebindNeeded(acc) && acc.hasRefreshToken);
  }

  function readinessInlineHtml(acc, compact) {
    if (isCliReady(acc)) {
      return '<span class="agy-meta-ok' + (compact ? ' is-compact' : '') + '" title="已绑定本机 CLI 快照，支持稳定一键切换">✓ ' + (compact ? 'CLI' : 'CLI 就绪') + '</span>';
    }
    if (isCliRebindNeeded(acc)) {
      return '<span class="agy-ready-tag is-oauth' + (compact ? ' is-compact' : '') + '" title="本机 CLI 快照已失效，请重新完成一次 CLI 绑定以恢复一键切换">' + (compact ? '需重绑' : 'CLI 需重绑') + '</span>';
    }
    if (isOAuthOnly(acc)) {
      return '<span class="agy-ready-tag is-oauth' + (compact ? ' is-compact' : '') + '" title="已保存 Refresh Token 可查额度；完成本机 CLI 绑定后可一键切换">仅 OAuth</span>';
    }
    return '';
  }

  function humanizeStatusMessage(msg, status) {
    const raw = String(msg || '').trim();
    if (!raw) return '';
    if (/socket disconnected|secure TLS|ECONNRESET|ECONNREFUSED|ENOTFOUND|network|fetch failed/i.test(raw)) {
      return '代理或 TLS 连接中断，未能拉取额度';
    }
    if (/timeout|timed out|请求超时|ETIMEDOUT/i.test(raw)) {
      return '查询额度超时，请检查本机代理后重试';
    }
    if (status === 'auth_expired' || /invalid_grant|unauthorized|\b401\b|token.*expired/i.test(raw)) {
      return 'Google 授权已失效，请重新授权后再刷新额度';
    }
    return raw;
  }

  function dedupeErrorText(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    const parts = str.split(/\r?\n|(?<=[。；;])\s+|\s+(?=Error:)/i).map((x) => x.trim()).filter(Boolean);
    const out = [];
    const seen = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      const norm = p.replace(/^Error:\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!norm) continue;
      if (seen.some((prev) => prev === norm || prev.includes(norm))) continue;
      seen.push(norm);
      out.push(p);
    }
    return out.join(' ');
  }

  function formatSwitchError(err, acc) {
    const email = (acc && (acc.email || acc.label)) || '目标账号';
    const bodyMsg = err && err.body && typeof err.body === 'object'
      ? (err.body.message || (typeof err.body.error === 'string' ? err.body.error : ''))
      : '';
    const raw = String(bodyMsg || (err && err.message) || '切换账号失败').trim();
    const code = String((err && (err.code || (err.body && (err.body.code || err.body.errorCode)))) || '').toUpperCase();
    const detail = dedupeErrorText(raw);

    if (code === 'CLI_ROLLBACK_FAILED') {
      return {
        email, code,
        summary: '切换失败，且无法确认原 CLI 凭据已恢复',
        guidance: '请先检查当前本机 CLI 登录状态后再继续操作。',
        toastText: '无法确认原 CLI 凭据已恢复，请先检查本机登录状态',
        detail, needsCliBind: false, needsReauth: false, clearActive: true,
      };
    }

    if (code === 'CLI_BINDING_REQUIRED') {
      return {
        email, code,
        summary: '该账号尚未绑定本机 CLI 快照',
        guidance: '当前本机登录态未改动。点击下方「CLI 登录并收录」完成一次本机绑定即可稳定切换。',
        toastText: '该账号需先完成本机 CLI 绑定（当前账号未改动）',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'CLI_ACCOUNT_MISMATCH') {
      return {
        email, code,
        summary: '本机 CLI 登录邮箱与目标账号不一致',
        guidance: '请核对浏览器登录的 Google 邮箱后重试。',
        toastText: '登录邮箱不匹配，未切换账号',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'ANTIGRAVITY_SWITCH_BUSY' || /任务正在运行|当前有任务|switch[_\s-]*busy|空闲时/i.test(raw)) {
      return {
        email, code: code || 'ANTIGRAVITY_SWITCH_BUSY',
        summary: 'Antigravity 当前正忙，暂无法切换',
        guidance: '请等待正在运行的任务、CLI 登录或旧进程释放完成后再试（当前登录态未改动）。',
        toastText: 'Antigravity 当前正忙，请稍后切换',
        detail, needsCliBind: false, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'CLI_LOGIN_TIMEOUT' || code === 'CLI_LOGIN_CANCELLED') {
      const isTimeout = code === 'CLI_LOGIN_TIMEOUT';
      return {
        email, code,
        summary: isTimeout ? '本机 CLI 登录等待超时' : '已取消本机 CLI 登录',
        guidance: '可重新发起「CLI 登录并收录」。',
        toastText: isTimeout ? '本机 CLI 登录等待超时' : '已取消本机 CLI 登录',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'CLI_KEYRING_SYNC_FAILED'
        || /已自动回滚|saved credentials are expired or revoked|keyring/i.test(raw)) {
      return {
        email, code: code || 'CLI_KEYRING_SYNC_FAILED',
        summary: '本机 CLI 尚未确认切换到 ' + email + '，已自动回滚原登录态',
        guidance: isOAuthOnly(acc)
          ? '该账号当前仅含 OAuth 令牌，点击下方「CLI 登录并收录」完成一次本机绑定即可稳定切换。'
          : '请点击下方「CLI 登录并收录」重新绑定一次本机 CLI 快照后再尝试切换。',
        toastText: '未能切换到 ' + email + '，已自动回滚原登录态',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'ANTIGRAVITY_OAUTH_EXPERIMENTAL_DISABLED') {
      return {
        email, code,
        summary: 'Google OAuth / RT 批量管理当前处于待启用状态',
        guidance: '该功能因官方条款与 403 风险默认关闭；请优先使用本机 CLI 绑定，或自行评估风险后在开关中手动启用。',
        toastText: 'Google OAuth / RT 功能默认关闭，请先评估风险后启用',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'NOT_INSTALLED') {
      return {
        email, code,
        summary: '未检测到本机 Antigravity CLI（agy）',
        guidance: '请先安装官方 agy CLI 并完成初始化后再试。',
        toastText: '未检测到 Antigravity CLI（agy）',
        detail, needsCliBind: false, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'CLI_LOGIN_FAILED') {
      return {
        email, code,
        summary: '本机 CLI 登录未完成或尚未确认',
        guidance: '若浏览器已显示「Sign-in complete」，请稍候或点击「检测并收录当前 CLI」完成绑定；否则请重新发起登录。',
        toastText: '本机 CLI 登录未完成，请重试或点击检测收录',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'CLI_STATUS_UNAVAILABLE') {
      return {
        email, code,
        summary: '暂时无法核验本机 CLI 登录状态',
        guidance: '请确认本机 agy CLI 可正常运行后重试。',
        toastText: '暂时无法核验本机 CLI 登录状态',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'KEYRING_READ_FAILED' || code === 'KEYRING_READ_UNAVAILABLE' || code === 'KEYRING_WRITE_FAILED') {
      return {
        email, code,
        summary: '未能读写本机系统凭据快照',
        guidance: '请检查 Windows 凭据管理器状态与 CLI 版本，确认已在终端完成 agy login 后重试。',
        toastText: '读写本机 CLI 凭据失败，请稍后重试',
        detail, needsCliBind: true, needsReauth: false, clearActive: false,
      };
    }

    if (code === 'AUTH_EXPIRED' || code === 'INVALID_GRANT' || /授权已失效|授权失效|invalid_grant|重新授权/i.test(raw)) {
      return {
        email, code: code || 'AUTH_EXPIRED',
        summary: '该账号 Google 授权已失效，请重新授权登录',
        guidance: isOAuthExperimentalEnabled()
          ? '重新完成一次 Google OAuth 授权即可恢复额度查询，或使用本机 CLI 绑定。'
          : '可使用本机 CLI 绑定刷新登录态，或在风险开关启用后重新进行 Google OAuth 授权。',
        toastText: '该账号 Google 授权已失效，请重新授权',
        detail, needsCliBind: false, needsReauth: true, clearActive: false,
      };
    }

    return {
      email, code: code || 'SWITCH_FAILED',
      summary: '未能切换到 ' + email,
      guidance: detail || '请检查本机 Antigravity CLI 状态后重试。',
      toastText: '未能切换到 ' + email,
      detail, needsCliBind: isOAuthOnly(acc) || isCliRebindNeeded(acc), needsReauth: false, clearActive: false,
    };
  }

  function validateManualCallbackInput(val) {
    const s = String(val || '').trim();
    if (!s) return { ok: false, reason: 'empty', message: '' };
    const isGoogleAuthEntry = /accounts\.google\.com\/(?:o\/oauth2|signin|v3\/signin)/i.test(s) && !/[?&]code=/.test(s);
    if (isGoogleAuthEntry) {
      return {
        ok: false,
        reason: 'auth_entry_url',
        message: '你粘贴的是 Google 授权入口链接，请先在浏览器打开它完成登录，再粘贴跳转后的 localhost 回调地址（含 code=）。',
      };
    }
    return { ok: true, reason: '', message: '' };
  }

  /* 仅在异常状态显示状态徽标，彻底消除健康账号上冗余的绿色「正常」徽标 */
  function statusBadge(acc) {
    const st = acc && acc.status;
    if (st === 'rate_limited') return '<span class="agy-pill is-wait">限流</span>';
    if (st === 'auth_expired') return '<span class="agy-pill is-err">授权失效</span>';
    if (st === 'forbidden') return '<span class="agy-pill is-err">无权限</span>';
    if (st === 'validation_required') return '<span class="agy-pill is-wait">需验证</span>';
    if (st === 'error') return '<span class="agy-pill is-err">异常</span>';
    return '';
  }

  function formatReset(w) {
    if (!w) return '';
    if (w.resetsIn) return w.resetsIn;
    const iso = w.resetsAtIso;
    if (!iso) return '';
    const diff = Date.parse(iso) - Date.now();
    if (!isFinite(diff)) return '';
    if (diff <= 0) return '已到重置时间';
    const mins = Math.round(diff / 60000);
    if (mins < 60) return mins + ' 分钟后重置';
    const hours = Math.round(mins / 60);
    if (hours < 48) return hours + ' 小时后重置';
    return Math.round(hours / 24) + ' 天后重置';
  }

  function shortGroupName(name) {
    const s = String(name || '').trim();
    if (!s) return '';
    if (/gemini/i.test(s)) return 'Gemini';
    if (/claude|3p/i.test(s)) return 'Claude';
    return s;
  }

  function windowTitle(w) {
    const mins = Number(w && w.windowDurationMins);
    const kindTxt = mins === 10080 || w?.windowLabel === '7d' ? '周额度'
      : mins === 300 || w?.windowLabel === '5h' ? '5h 额度'
      : (w?.windowLabel ? w.windowLabel + ' 额度' : '剩余额度');
    const grp = shortGroupName(w && w.name);
    return (grp ? grp + ' · ' : '') + kindTxt;
  }

  function pickMiniQuotaItems(acc) {
    const wins = acc && acc.quota && Array.isArray(acc.quota.windows) ? acc.quota.windows : [];
    if (!wins.length) return [];
    const pick = (re) => wins.find((w) => re.test(String(w.name || w.id || '')) && Number(w.windowDurationMins) === 10080)
      || wins.find((w) => re.test(String(w.name || w.id || '')));
    const g = pick(/gemini/i);
    const c = pick(/claude|3p|gpt/i);
    const out = [];
    if (g && g.remainingPercent != null) out.push({ name: 'Gemini', rem: Math.round(Number(g.remainingPercent)), reached: !!g.reached });
    if (c && c.remainingPercent != null) out.push({ name: 'Claude', rem: Math.round(Number(c.remainingPercent)), reached: !!c.reached });
    if (!out.length && wins[0] && wins[0].remainingPercent != null) {
      out.push({ name: shortGroupName(wins[0].name) || '额度', rem: Math.round(Number(wins[0].remainingPercent)), reached: !!wins[0].reached });
    }
    return out;
  }

  function renderMiniQuotaBars(acc) {
    const items = pickMiniQuotaItems(acc);
    if (!items.length) return '';
    return items.map((it) => {
      const pct = Math.max(it.rem > 0 ? 4 : 0, Math.min(100, it.rem));
      const cls = (it.reached || it.rem <= 0) ? ' is-full' : (it.rem <= 20 ? ' is-low' : '');
      return '<span class="agy-mq' + cls + '"><span class="agy-mq-lbl">' + esc(it.name) + '</span>' +
        '<span class="agy-mq-bar"><i style="width:' + pct + '%"></i></span>' +
        '<b class="agy-mq-pct">' + esc(it.rem + '%') + '</b></span>';
    }).join('');
  }

  function notifyPostSwitch() {
    const M = MH.model;
    if (M) {
      if (typeof M.refreshHarnesses === 'function') M.refreshHarnesses(true, { auth: true }).catch(() => {});
      if (typeof M.refreshConnections === 'function') M.refreshConnections(true, { auth: true }).catch(() => {});
      if (typeof M.refreshModels === 'function') M.refreshModels('antigravity', M.settings?.defaultProject || null).catch(() => {});
    }
    if (MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') {
      MH.usagePeek.loadQuota(true, 'antigravity').catch(() => {});
    }
  }

  function switchAccount(id) {
    if (!id || S.switchingId) return Promise.resolve(null);
    const acc = S.accounts.find((x) => x && x.id === id) || null;
    if (S.lastSwitchError && S.lastSwitchError.id === id) S.lastSwitchError = null;
    S.switchingId = id;
    emit();
    return MH.api.post('/api/antigravity/accounts/' + encodeURIComponent(id) + '/switch', {}).then((res) => {
      S.lastSwitchError = null;
      applyListResponse(res);
      const email = (res && (res.verifiedEmail || (res.account && res.account.email))) || (acc && acc.email) || '目标账号';
      MH.toast('已切换到 Antigravity 账号：' + email, { icon: 'check-circle' });
      notifyPostSwitch();
      return res;
    }, (err) => {
      const info = formatSwitchError(err, acc);
      S.lastSwitchError = { id, at: Date.now(), ...info };
      if (info.clearActive) {
        S.activeAccountId = null;
        S.accounts = S.accounts.map((a) => (a ? { ...a, isActive: false } : a));
        load({ force: true, detect: true });
      }
      MH.toast(info.toastText || info.summary, {
        tone: 'err',
        icon: 'alert-circle',
        duration: 4800,
        action: { label: '去处理', run: () => openManagerModal(id) },
      });
      throw err;
    }).finally(() => {
      S.switchingId = null;
      emit();
    });
  }

  function captureCurrent(opts) {
    if (S.capturing) return Promise.resolve(null);
    const o = opts && typeof opts === 'object' ? opts : {};
    const body = o.accountId
      ? { accountId: String(o.accountId).trim() }
      : (o.email ? { email: String(o.email).trim() } : {});
    S.capturing = true;
    emit();
    return MH.api.post('/api/antigravity/accounts/capture-current', body).then((res) => {
      applyListResponse(res);
      const email = (res && res.account && res.account.email) || '';
      if (S.lastSwitchError && (
        (o.accountId && S.lastSwitchError.id === o.accountId)
        || (email && S.lastSwitchError.email && S.lastSwitchError.email.toLowerCase() === email.toLowerCase())
      )) {
        S.lastSwitchError = null;
      }
      MH.toast(email ? '已收录当前 CLI 账号：' + email : '已收录当前 CLI 账号', { icon: 'check-circle' });
      notifyPostSwitch();
      return res;
    }, (err) => {
      const info = formatSwitchError(err, o.email ? { email: o.email } : null);
      const hasCode = Boolean((err && err.code) || (err && err.body && (err.body.code || err.body.errorCode)));
      const msg = hasCode
        ? (info.summary + (info.guidance && info.guidance !== info.summary ? '：' + info.guidance : ''))
        : ((err && err.body && typeof err.body === 'object' && (err.body.message || (typeof err.body.error === 'string' ? err.body.error : '')))
          || (err && err.message) || '收录当前 CLI 账号失败');
      if (!o.silentToast) MH.toast(hasCode ? (info.toastText || info.summary) : msg, { tone: 'err', icon: 'alert-circle' });
      if (o.rethrow) {
        const wrapped = err instanceof Error ? err : new Error(msg);
        wrapped._humanized = msg;
        throw wrapped;
      }
      return null;
    }).finally(() => {
      S.capturing = false;
      emit();
    });
  }

  function refreshOne(id) {
    if (!id || S.refreshingIds[id]) return Promise.resolve(null);
    S.refreshingIds[id] = true;
    emit();
    return MH.api.post('/api/antigravity/accounts/' + encodeURIComponent(id) + '/refresh', {}).then((res) => {
      applyListResponse(res);
      if (id === S.activeAccountId && MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') {
        MH.usagePeek.loadQuota(true, 'antigravity').catch(() => {});
      }
      return res;
    }, (err) => {
      MH.toast(humanizeStatusMessage(err && err.message) || '刷新额度失败', { icon: 'alert-circle' });
      return null;
    }).finally(() => {
      delete S.refreshingIds[id];
      emit();
    });
  }

  function refreshAll() {
    if (S.refreshingAll) return Promise.resolve(null);
    S.refreshingAll = true;
    emit();
    return MH.api.post('/api/antigravity/accounts/refresh-all', {}).then((res) => {
      applyListResponse(res);
      MH.toast('已刷新全部 ' + ((res && res.refreshed) || S.accounts.length) + ' 个账号额度', { icon: 'check-circle' });
      if (MH.usagePeek && typeof MH.usagePeek.loadQuota === 'function') {
        MH.usagePeek.loadQuota(true, 'antigravity').catch(() => {});
      }
      return res;
    }, (err) => {
      MH.toast(humanizeStatusMessage(err && err.message) || '批量刷新额度失败', { icon: 'alert-circle' });
      return null;
    }).finally(() => {
      S.refreshingAll = false;
      emit();
    });
  }

  function removeAccount(id) {
    const acc = S.accounts.find((x) => x.id === id);
    if (!acc) return;
    MH.confirm({
      title: '移除 Antigravity 账号？',
      desc: '将从彗心本地加密凭据库中移除 ' + (acc.email || acc.id) + '，不会退出你浏览器中的 Google 登录。',
      ok: '确认移除',
      danger: true,
      onOk: () => {
        MH.api.del('/api/antigravity/accounts/' + encodeURIComponent(id)).then((res) => {
          saveTierOverride(acc, '');
          if (S.lastSwitchError && S.lastSwitchError.id === id) S.lastSwitchError = null;
          applyListResponse(res);
          MH.toast('已移除账号', { icon: 'check-circle' });
          emit();
        }, (err) => {
          MH.toast((err && err.message) || '移除账号失败', { icon: 'alert-circle' });
        });
      },
    });
  }

  function backendManualTierKey(acc) {
    if (!acc || typeof acc !== 'object' || acc.tierSource !== 'manual') return '';
    const ov = acc.tierOverride;
    if (ov && typeof ov === 'object') {
      const exactKey = String(ov.tier || '').trim().toLowerCase();
      if (exactKey && exactKey !== 'unknown' && TIER_META[exactKey]) return exactKey;
      const hit = parseTierString(ov.tier || ov.tierLabel || '', 0);
      if (hit) return hit.key;
    } else if (typeof ov === 'string' && ov.trim()) {
      const exactKey = ov.trim().toLowerCase();
      if (exactKey !== 'unknown' && TIER_META[exactKey]) return exactKey;
      const hit = parseTierString(ov, 0);
      if (hit) return hit.key;
    }
    const fallbackKey = String(acc.tier || '').trim().toLowerCase();
    if (fallbackKey && fallbackKey !== 'unknown' && TIER_META[fallbackKey]) return fallbackKey;
    const fallback = parseTierString(acc.tier || acc.tierLabel || '', 0);
    return fallback ? fallback.key : '';
  }

  function editLabel(id) {
    const acc = S.accounts.find((x) => x.id === id);
    if (!acc) return;
    const currentOv = lookupTierOverride(acc);
    const backendManualKey = backendManualTierKey(acc);
    const detectedInfo = resolveTierInfo(acc, { ignoreOverride: true });
    const detectedNote = backendManualKey && TIER_META[backendManualKey]
      ? '当前手动标注：' + TIER_META[backendManualKey].label
      : (detectedInfo && !detectedInfo.isUnknown
        ? '当前自动识别：' + detectedInfo.label
        : '当前尚未自动识别出 5x / 20x 等级，可手动标注');
    let selectedTier = currentOv || backendManualKey || '';

    const chipsHtml = EDIT_TIER_CHOICES.map((ch) => {
      const active = selectedTier === ch.key;
      const toneCls = ch.key && TIER_META[ch.key] ? ' ' + TIER_META[ch.key].cls : '';
      return '<button type="button" class="agy-tier-opt' + toneCls + (active ? ' is-on' : '') + '" data-tier-pick="' + esc(ch.key) + '" aria-pressed="' + active + '">' + esc(ch.label) + '</button>';
    }).join('');

    MH.modal({
      title: '编辑账号备注与套餐标签',
      desc: acc.email || acc.id,
      width: 460,
      body: '<div class="agy-modal-stack">' +
        '<label class="agy-modal-field"><span>账号备注（例如：主力 Ultra 20x / 备用 Pro）</span>' +
        '<input class="input" type="text" data-agy-label maxlength="80" value="' + esc(acc.label || '') + '" placeholder="留空则不显示备注" autofocus></label>' +
        '<div class="agy-modal-field"><span>套餐等级标签 <em class="agy-field-hint">' + esc(detectedNote) + '</em></span>' +
        '<div class="agy-tier-picker" role="group" aria-label="选择套餐等级">' + chipsHtml + '</div></div>' +
        '</div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>取消</button>' +
        '<button class="btn btn-primary" type="button" data-agy-save-label>保存</button>',
      onMount: (dlg, close) => {
        const input = dlg.querySelector('[data-agy-label]');
        const saveBtn = dlg.querySelector('[data-agy-save-label]');
        const picker = dlg.querySelector('.agy-tier-picker');
        picker.addEventListener('click', (e) => {
          const btn = e.target && e.target.closest && e.target.closest('[data-tier-pick]');
          if (!btn) return;
          selectedTier = btn.dataset.tierPick || '';
          picker.querySelectorAll('[data-tier-pick]').forEach((b) => {
            const on = (b.dataset.tierPick || '') === selectedTier;
            b.classList.toggle('is-on', on);
            b.setAttribute('aria-pressed', String(on));
          });
        });
        const save = () => {
          saveBtn.disabled = true;
          const label = input.value.trim();
          const tierMeta = selectedTier && TIER_META[selectedTier] ? TIER_META[selectedTier] : null;
          saveTierOverride(acc, selectedTier);
          const payload = { label };
          if (tierMeta) {
            payload.tier = tierMeta.key;
            payload.tierLabel = tierMeta.label;
          } else {
            payload.tier = null;
            payload.tierLabel = null;
          }
          const doneOk = (res) => {
            applyListResponse(res);
            emit();
            close();
            MH.toast('账号信息已更新', { icon: 'check-circle' });
          };
          MH.api.patch('/api/antigravity/accounts/' + encodeURIComponent(id), payload).then(doneOk, (err) => {
            if (err && err.status === 400) {
              return MH.api.patch('/api/antigravity/accounts/' + encodeURIComponent(id), { label }).then(doneOk, (e2) => {
                saveBtn.disabled = false;
                MH.toast((e2 && e2.message) || '保存失败', { icon: 'alert-circle' });
              });
            }
            saveBtn.disabled = false;
            MH.toast((err && err.message) || '保存失败', { icon: 'alert-circle' });
          });
        };
        saveBtn.addEventListener('click', save);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
      },
    });
  }

  function persistOAuthExperimental(enabled) {
    const next = Boolean(enabled);
    if (S.savingOAuthExperimental) return Promise.resolve(isOAuthExperimentalEnabled());
    S.savingOAuthExperimental = true;
    emit();
    const savePromise = MH.model && typeof MH.model.patchSettings === 'function'
      ? MH.model.patchSettings({ antigravityOAuthExperimentalEnabled: next })
      : MH.api.patch('/api/settings', { antigravityOAuthExperimentalEnabled: next });
    return Promise.resolve(savePromise).then((updated) => {
      const resolved = updated && typeof updated.antigravityOAuthExperimentalEnabled === 'boolean'
        ? updated.antigravityOAuthExperimentalEnabled
        : next;
      S.oauthExperimentalEnabled = resolved;
      if (MH.model && MH.model.settings) MH.model.settings.antigravityOAuthExperimentalEnabled = resolved;
      MH.toast(
        resolved
          ? '已启用 Google OAuth / RT 实验性功能（请留意官方条款风险）'
          : '已关闭 Google OAuth / RT 实验性功能，当前仅使用官方本机 CLI 绑定',
        { icon: resolved ? 'shield-check' : 'shield' }
      );
      return resolved;
    }, (err) => {
      MH.toast((err && err.message) || '更新实验性功能开关失败', { tone: 'err', icon: 'alert-circle' });
      throw err;
    }).finally(() => {
      S.savingOAuthExperimental = false;
      emit();
    });
  }

  function openOAuthRiskConfirmModal(onEnabled) {
    MH.modal({
      title: '启用 Google OAuth / RT 实验性功能？',
      desc: '该模块默认关闭，仅供自行评估风险后按需启用。',
      width: 500,
      className: 'agy-risk-modal',
      body: '<div class="agy-modal-stack">' +
        '<div class="agy-risk-box">' +
          '<div class="agy-risk-head">' + MH.icon('alert-triangle', 'ic-sm') + '<strong>风险提示与自担声明</strong></div>' +
          '<ul class="agy-risk-list">' +
            '<li><strong>服务条款与 403 风险：</strong>Google OAuth 快捷授权与 RT 批量导入/导出使用公开桌面端 OAuth 客户端调用内部配额接口，不属于官方 CLI 认证方式，可能违反 Google Antigravity 服务条款，存在触发 <code>403</code> 无权限、限流或账号受限的风险。</li>' +
            '<li><strong>推荐安全路径：</strong>日常多账号登录与切换请优先使用官方「本机 CLI 绑定（<code>agy login</code>）」，仅依赖官方 CLI 与本机系统凭据快照。</li>' +
            '<li><strong>自主评估与随时关闭：</strong>开启即表示你已充分知悉上述风险并自行承担使用后果；你可随时将该开关恢复关闭，关闭后将立即停止 OAuth 授权与 RT 导入/导出。</li>' +
          '</ul>' +
        '</div>' +
        '<label class="agy-risk-check">' +
          '<input type="checkbox" data-agy-risk-ack>' +
          '<span>我已了解 Google OAuth / RT 批量管理的官方条款与 403 风险，自行评估并确认启用</span>' +
        '</label>' +
      '</div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>暂不启用</button>' +
        '<button class="btn btn-primary" type="button" data-agy-risk-confirm disabled>确认启用</button>',
      onMount: (dlg, close) => {
        const ack = dlg.querySelector('[data-agy-risk-ack]');
        const confirmBtn = dlg.querySelector('[data-agy-risk-confirm]');
        ack.addEventListener('change', () => {
          confirmBtn.disabled = !ack.checked;
        });
        confirmBtn.addEventListener('click', () => {
          if (!ack.checked) return;
          confirmBtn.disabled = true;
          ack.disabled = true;
          persistOAuthExperimental(true).then((enabled) => {
            close();
            if (enabled && typeof onEnabled === 'function') onEnabled();
          }, () => {
            confirmBtn.disabled = !ack.checked;
            ack.disabled = false;
          });
        });
      },
    });
  }

  function setOAuthExperimentalEnabled(next, opts) {
    const o = opts || {};
    const want = Boolean(next);
    if (want) {
      if (isOAuthExperimentalEnabled()) {
        if (typeof o.onEnabled === 'function') o.onEnabled();
        return Promise.resolve(true);
      }
      openOAuthRiskConfirmModal(o.onEnabled);
      return Promise.resolve(false);
    }
    return persistOAuthExperimental(false);
  }

  function openOAuthModal(opts) {
    const o = opts || {};
    const initialOAuthEnabled = isOAuthExperimentalEnabled();
    let activeMode = !initialOAuthEnabled ? 'cli' : (o.mode === 'cli' ? 'cli' : 'oauth');
    const targetId = o.targetId ? String(o.targetId).trim() : '';
    const targetEmail = o.targetEmail ? String(o.targetEmail).trim() : '';
    let flowId = null;
    let pollTimer = 0;
    let closedModal = false;
    let offCli = null;
    let cliAbortCtrl = null;
    let cliRunning = false;
    let removeBackdropGuard = null;
    let selectedTier = '';
    let currentUrl = '';

    const cleanupFlow = (cancelRemote) => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
      if (cancelRemote && flowId) {
        MH.api.post('/api/antigravity/accounts/oauth/' + encodeURIComponent(flowId) + '/cancel', {}).catch(() => {});
      }
      flowId = null;
    };

    const abortCliLogin = () => {
      if (cliAbortCtrl) {
        try { cliAbortCtrl.abort(); } catch (_) {}
        cliAbortCtrl = null;
      }
      cliRunning = false;
    };

    const tierPresetHtml = OAUTH_TIER_CHOICES.map((ch) => {
      const on = selectedTier === ch.key;
      const toneCls = ch.key && TIER_META[ch.key] ? ' ' + TIER_META[ch.key].cls : '';
      return '<button type="button" class="agy-tier-opt' + toneCls + (on ? ' is-on' : '') + '" data-oa-tier="' + esc(ch.key) + '" aria-pressed="' + on + '">' + esc(ch.label) + '</button>';
    }).join('');

    const cliDetected = S.activeCli && S.activeCli.signedIn && S.activeCli.email ? S.activeCli.email : '';

    MH.modal({
      title: '添加 Antigravity 账号',
      desc: initialOAuthEnabled
        ? '推荐使用官方本机 CLI 绑定稳定切换；也支持已手动开启的实验性 Google OAuth 授权。'
        : '通过官方本机 CLI 绑定（agy login）安全收录与切换账号；Google OAuth 为默认关闭的待启用风险功能。',
      width: 560,
      className: 'agy-add-modal',
      body: '<div class="agy-modal-stack">' +
        '<div class="agy-mode-tabs" role="tablist" aria-label="添加方式" data-glide="pill" data-glide-key="agy-mode">' +
          '<button type="button" class="agy-mode-tab' + (activeMode === 'cli' ? ' is-on' : '') + '" role="tab" aria-selected="' + (activeMode === 'cli') + '" data-add-tab="cli">' +
            '<b>本机 CLI 绑定<em>官方推荐</em></b><span>执行 agy login 并固化快照，安全稳定切换</span>' +
          '</button>' +
          '<button type="button" class="agy-mode-tab' + (activeMode === 'oauth' ? ' is-on' : '') + (!initialOAuthEnabled ? ' is-locked' : '') + '" role="tab" aria-selected="' + (activeMode === 'oauth') + '" data-add-tab="oauth">' +
            '<b data-oa-tab-title>Google OAuth 授权' + (!initialOAuthEnabled ? '<em class="is-locked">待启用</em>' : '') + '</b>' +
            '<span data-oa-tab-sub>' + (initialOAuthEnabled ? '查额度 / 保存 RT / 批量管理' : '需自行评估风险后启用') + '</span>' +
          '</button>' +
        '</div>' +

        /* Tab 1: CLI Bind (Default safe path) */
        '<div class="agy-tab-pane" data-add-pane="cli"' + (activeMode === 'cli' ? '' : ' hidden') + '>' +
          '<div class="agy-cli-live">' +
            '<span class="agy-cli-dot' + (cliDetected ? '' : ' is-off') + '" data-cli-dot aria-hidden="true"></span>' +
            '<div class="agy-cli-live-txt">' +
              '<span>当前本机 CLI 登录状态</span>' +
              '<strong data-cli-email>' + esc(cliDetected || '未检测到已登录的本机 CLI 账号') + '</strong>' +
            '</div>' +
          '</div>' +
          (targetEmail ? '<div class="agy-cli-target">目标绑定账号：<strong>' + esc(targetEmail) + '</strong></div>' : '') +
          '<ol class="agy-cli-steps">' +
            '<li>点击下方「CLI 登录并收录」自动发起 <code>agy login</code>（或在终端手动运行）并完成 Google 登录</li>' +
            '<li>浏览器提示 <code>Sign-in complete</code> 后请稍候数秒，彗心会自动核验身份、固化本机快照并激活；也可点「检测并收录当前 CLI」手动完成收录</li>' +
          '</ol>' +
          '<div class="agy-modal-row">' +
            '<button class="btn btn-primary btn-sm" type="button" data-cli-launch>' + MH.icon('terminal', 'ic-sm') + 'CLI 登录并收录</button>' +
            '<button class="btn btn-ghost btn-sm" type="button" data-cli-cancel hidden>取消登录</button>' +
            '<button class="btn btn-secondary btn-sm" type="button" data-cli-copy>' + MH.icon('copy', 'ic-sm') + '复制 agy login</button>' +
            '<button class="btn btn-secondary btn-sm" type="button" data-cli-capture>' + MH.icon('refresh', 'ic-sm') + '检测并收录当前 CLI</button>' +
          '</div>' +
          '<div class="agy-modal-box" data-cli-status hidden></div>' +
        '</div>' +

        /* Tab 2: Google OAuth (Opt-in experimental/risk gated) */
        '<div class="agy-tab-pane" data-add-pane="oauth"' + (activeMode === 'oauth' ? '' : ' hidden') + '>' +
          '<div class="agy-exp-gate" data-oa-locked-gate' + (initialOAuthEnabled ? ' hidden' : '') + '>' +
            '<div class="agy-exp-gate-head">' + MH.icon('lock', 'ic-sm') +
              '<div><strong>Google OAuth 授权默认关闭</strong><span>待启用 · 需自行评估风险</span></div>' +
            '</div>' +
            '<p class="agy-exp-gate-desc">该方式通过公开桌面端 OAuth 客户端访问 Google 内部配额接口，存在违反 Google Antigravity 服务条款或触发 <code>403</code> 封禁风险。日常切换请优先使用官方「本机 CLI 绑定」；如自行评估后仍需使用 OAuth 与 RT 批量管理，可手动启用。</p>' +
            '<div class="agy-modal-row">' +
              '<button class="btn btn-primary btn-sm" type="button" data-oa-goto-cli>' + MH.icon('terminal', 'ic-sm') + '使用本机 CLI 绑定</button>' +
              '<button class="btn btn-secondary btn-sm" type="button" data-oa-enable-exp>' + MH.icon('shield', 'ic-sm') + '评估风险并启用此功能…</button>' +
            '</div>' +
          '</div>' +
          '<div class="agy-oa-unlocked" data-oa-unlocked-body' + (initialOAuthEnabled ? '' : ' hidden') + '>' +
            '<label class="agy-modal-field"><span>账号备注（可选）</span>' +
            '<input class="input" type="text" data-oa-label maxlength="80" placeholder="例如：主力 Ultra 20x / 个人备用"></label>' +
            '<div class="agy-modal-field"><span>套餐等级预设（可选）</span>' +
            '<div class="agy-tier-picker" data-oa-tier-picker role="group" aria-label="套餐等级预设">' + tierPresetHtml + '</div></div>' +
            '<div class="agy-modal-row" data-oa-idle-acts>' +
              '<button class="btn btn-primary" type="button" data-oa-start>' + MH.icon('user-plus', 'ic-sm') + '打开 Google 授权页</button>' +
              '<button class="btn btn-secondary" type="button" data-oa-copy-only>' + MH.icon('copy', 'ic-sm') + '仅复制授权链接（无痕/指定浏览器）</button>' +
            '</div>' +
            '<div class="agy-modal-row" data-oa-wait-acts hidden>' +
              '<button class="btn btn-primary btn-sm" type="button" data-oa-reopen>' + MH.icon('external-link', 'ic-sm') + '再次打开授权页</button>' +
              '<button class="btn btn-secondary btn-sm" type="button" data-oa-copy>' + MH.icon('copy', 'ic-sm') + '复制授权链接</button>' +
              '<button class="btn btn-ghost btn-sm" type="button" data-oa-cancel>取消等待</button>' +
            '</div>' +
            '<div class="agy-modal-box" data-oa-status hidden></div>' +
            '<details class="agy-manual-fold" data-oa-manual hidden>' +
              '<summary>浏览器未自动跳回？展开手动粘贴回调链接</summary>' +
              '<div class="agy-manual-inner">' +
                '<span class="agy-manual-tip">完成授权后，请复制浏览器跳转后的 <code>http://localhost:.../oauth-callback?code=...</code> 地址栏链接粘贴到此处：</span>' +
                '<div class="agy-modal-row"><input class="input" style="flex:1" type="text" data-oa-code placeholder="粘贴 localhost 回调链接（含 code=）">' +
                '<button class="btn btn-secondary btn-sm" type="button" data-oa-submit>手动提交</button></div>' +
                '<div class="agy-inline-warn" data-oa-warn hidden role="alert"></div>' +
              '</div>' +
            '</details>' +
          '</div>' +
        '</div>' +
        '</div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button>',
      onClose: () => {
        closedModal = true;
        if (removeBackdropGuard) { removeBackdropGuard(); removeBackdropGuard = null; }
        if (offCli) { offCli(); offCli = null; }
        cleanupFlow(true);
        abortCliLogin();
      },
      onMount: (dlg, close) => {
        const tabs = dlg.querySelectorAll('[data-add-tab]');
        const panes = dlg.querySelectorAll('[data-add-pane]');
        const modeBar = dlg.querySelector('.agy-mode-tabs');
        const oauthTabBtn = dlg.querySelector('[data-add-tab="oauth"]');
        const oauthTabTitle = dlg.querySelector('[data-oa-tab-title]');
        const oauthTabSub = dlg.querySelector('[data-oa-tab-sub]');
        const lockedGate = dlg.querySelector('[data-oa-locked-gate]');
        const unlockedBody = dlg.querySelector('[data-oa-unlocked-body]');
        const gotoCliBtn = dlg.querySelector('[data-oa-goto-cli]');
        const enableExpBtn = dlg.querySelector('[data-oa-enable-exp]');

        const backdropEl = dlg.previousElementSibling && dlg.previousElementSibling.classList && dlg.previousElementSibling.classList.contains('backdrop')
          ? dlg.previousElementSibling : null;
        if (backdropEl) {
          const guardBackdropClick = (ev) => {
            if (!cliRunning) return;
            ev.preventDefault();
            ev.stopImmediatePropagation();
            MH.toast('本机 CLI 登录核验进行中，如需中止请点「取消登录」或右上角关闭按钮', { icon: 'info', duration: 3200 });
          };
          backdropEl.addEventListener('click', guardBackdropClick, true);
          removeBackdropGuard = () => backdropEl.removeEventListener('click', guardBackdropClick, true);
        }

        const switchTab = (nextMode) => {
          if (activeMode === nextMode) return;
          const dir = nextMode === 'oauth' ? 1 : -1;
          if (modeBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(modeBar);
          activeMode = nextMode;
          tabs.forEach((b) => {
            const on = b.dataset.addTab === activeMode;
            b.classList.toggle('is-on', on);
            b.setAttribute('aria-selected', String(on));
          });
          let activePane = null;
          panes.forEach((p) => {
            const show = p.dataset.addPane === activeMode;
            p.hidden = !show;
            if (show) activePane = p;
          });
          if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg);
          if (activePane && MH.motion && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(activePane, dir);
        };
        tabs.forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.addTab)));
        if (gotoCliBtn) gotoCliBtn.addEventListener('click', () => switchTab('cli'));
        if (enableExpBtn) {
          enableExpBtn.addEventListener('click', () => {
            openOAuthRiskConfirmModal(() => {
              if (!closedModal) syncOAuthGateUi();
            });
          });
        }
        if (MH.motion && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(dlg, { instant: true });

        // OAuth controls
        const labelInput = dlg.querySelector('[data-oa-label]');
        const tierPicker = dlg.querySelector('[data-oa-tier-picker]');
        const idleActs = dlg.querySelector('[data-oa-idle-acts]');
        const waitActs = dlg.querySelector('[data-oa-wait-acts]');
        const startBtn = dlg.querySelector('[data-oa-start]');
        const copyOnlyBtn = dlg.querySelector('[data-oa-copy-only]');
        const reopenBtn = dlg.querySelector('[data-oa-reopen]');
        const copyBtn = dlg.querySelector('[data-oa-copy]');
        const cancelBtn = dlg.querySelector('[data-oa-cancel]');
        const statusBox = dlg.querySelector('[data-oa-status]');
        const manualFold = dlg.querySelector('[data-oa-manual]');
        const codeInput = dlg.querySelector('[data-oa-code]');
        const submitBtn = dlg.querySelector('[data-oa-submit]');
        const warnBox = dlg.querySelector('[data-oa-warn]');

        const syncOAuthGateUi = () => {
          const enabled = isOAuthExperimentalEnabled();
          if (oauthTabBtn) oauthTabBtn.classList.toggle('is-locked', !enabled);
          if (oauthTabTitle) oauthTabTitle.innerHTML = 'Google OAuth 授权' + (!enabled ? '<em class="is-locked">待启用</em>' : '');
          if (oauthTabSub) oauthTabSub.textContent = enabled ? '查额度 / 保存 RT / 批量管理' : '需自行评估风险后启用';
          if (lockedGate) lockedGate.hidden = enabled;
          if (unlockedBody) unlockedBody.hidden = !enabled;
          if (!enabled && flowId) {
            cleanupFlow(true);
            setWaitingUi(false);
            if (manualFold) manualFold.hidden = true;
            if (statusBox) statusBox.hidden = true;
          }
        };

        tierPicker.addEventListener('click', (e) => {
          const btn = e.target && e.target.closest && e.target.closest('[data-oa-tier]');
          if (!btn) return;
          selectedTier = btn.dataset.oaTier || '';
          tierPicker.querySelectorAll('[data-oa-tier]').forEach((b) => {
            const on = (b.dataset.oaTier || '') === selectedTier;
            b.classList.toggle('is-on', on);
            b.setAttribute('aria-pressed', String(on));
          });
        });

        const setStatus = (cls, html) => {
          statusBox.hidden = false;
          statusBox.className = 'agy-modal-box' + (cls ? ' ' + cls : '');
          statusBox.innerHTML = html;
        };

        const setWaitingUi = (waiting) => {
          idleActs.hidden = !!waiting;
          waitActs.hidden = !waiting;
          startBtn.disabled = !!waiting;
          copyOnlyBtn.disabled = !!waiting;
        };

        const finishSuccess = (acc) => {
          cleanupFlow(false);
          if (selectedTier && acc) saveTierOverride(acc, selectedTier);
          load({ force: true, detect: true });
          const email = (acc && acc.email) || '新账号';
          const tierInfo = acc ? resolveTierInfo(acc) : null;
          const tierStr = tierInfo && !tierInfo.isUnknown ? '（' + tierInfo.label + '）' : '';
          setWaitingUi(false);
          manualFold.hidden = true;
          setStatus('is-ok', '授权成功：<strong>' + esc(email) + '</strong>' + esc(tierStr) + '，已加密保存并刷新额度。');
          MH.toast('已授权添加账号：' + email, { icon: 'check-circle' });
          setTimeout(() => { if (!closedModal) close(); }, 900);
        };

        const begin = (openBrowser) => {
          if (!isOAuthExperimentalEnabled()) {
            syncOAuthGateUi();
            openOAuthRiskConfirmModal(() => { if (!closedModal) syncOAuthGateUi(); });
            return;
          }
          cleanupFlow(true);
          startBtn.disabled = true;
          copyOnlyBtn.disabled = true;
          warnBox.hidden = true;
          setStatus('', '<span class="spinner spinner-sm"></span> 正在启动本机 OAuth 回调监听…');
          MH.api.post('/api/antigravity/accounts/oauth/start', {
            label: labelInput.value.trim(),
            openBrowser,
          }).then((res) => {
            if (closedModal) return;
            flowId = res.flowId;
            currentUrl = res.authUrl || '';
            setWaitingUi(true);
            manualFold.hidden = false;
            manualFold.open = false;
            if (!openBrowser && currentUrl) {
              copyStr(currentUrl).then(() => MH.toast('已复制 Google 授权链接，可粘贴到无痕窗口打开', { icon: 'check-circle' }), () => {});
            }
            setStatus('', '<span class="spinner spinner-sm"></span> ' +
              (openBrowser ? '已在浏览器打开 Google 授权页，完成登录后将自动保存账号与额度…' : '已复制授权链接，请在目标浏览器打开并完成授权…'));
            pollTimer = setInterval(() => {
              if (!flowId || closedModal) return;
              MH.api.get('/api/antigravity/accounts/oauth/' + encodeURIComponent(flowId)).then((st) => {
                if (!st || closedModal) return;
                if (st.status === 'exchanging') {
                  setStatus('', '<span class="spinner spinner-sm"></span> 已收到浏览器授权回调，正在换取令牌并查询账号额度…');
                } else if (st.status === 'completed') finishSuccess(st.account);
                else if (st.status === 'failed' || st.status === 'expired' || st.status === 'cancelled') {
                  cleanupFlow(false);
                  setWaitingUi(false);
                  setStatus('is-err', esc(st.error || '授权未完成，请重试'));
                }
              }, () => {});
            }, 1200);
          }, (err) => {
            setWaitingUi(false);
            setStatus('is-err', esc((err && err.message) || '启动 OAuth 授权失败'));
          });
        };

        startBtn.addEventListener('click', () => begin(true));
        copyOnlyBtn.addEventListener('click', () => begin(false));
        reopenBtn.addEventListener('click', () => {
          if (currentUrl) {
            try { window.open(currentUrl, '_blank', 'noopener,noreferrer'); } catch (_) {}
            MH.toast('已重新打开 Google 授权页', { icon: 'info' });
          } else {
            begin(true);
          }
        });
        copyBtn.addEventListener('click', () => {
          if (!currentUrl) return;
          copyStr(currentUrl).then(() => MH.toast('已复制授权链接', { icon: 'check-circle' }), () => MH.toast('复制失败'));
        });
        cancelBtn.addEventListener('click', () => {
          cleanupFlow(true);
          currentUrl = '';
          setWaitingUi(false);
          manualFold.hidden = true;
          warnBox.hidden = true;
          statusBox.hidden = true;
        });

        const checkManualInput = () => {
          const check = validateManualCallbackInput(codeInput.value);
          if (!check.ok && check.message) {
            warnBox.hidden = false;
            warnBox.textContent = check.message;
            return false;
          }
          warnBox.hidden = true;
          warnBox.textContent = '';
          return check.ok;
        };
        codeInput.addEventListener('input', () => { checkManualInput(); });
        submitBtn.addEventListener('click', () => {
          if (!flowId) return;
          const val = codeInput.value.trim();
          if (!val) {
            warnBox.hidden = false;
            warnBox.textContent = '请先粘贴跳转后的 localhost 回调地址（含 code=）。';
            return;
          }
          if (!checkManualInput()) return;
          submitBtn.disabled = true;
          setStatus('', '<span class="spinner spinner-sm"></span> 正在换取令牌并查询账号额度…');
          MH.api.post('/api/antigravity/accounts/oauth/' + encodeURIComponent(flowId) + '/complete', { codeOrUrl: val }).then((st) => {
            if (st && st.status === 'completed') finishSuccess(st.account);
            else {
              setStatus('is-err', esc((st && st.error) || '授权码校验失败'));
              submitBtn.disabled = false;
            }
          }, (err) => {
            setStatus('is-err', esc((err && err.message) || '提交授权码失败'));
            submitBtn.disabled = false;
          });
        });

        // CLI Bind controls
        const cliDot = dlg.querySelector('[data-cli-dot]');
        const cliEmailEl = dlg.querySelector('[data-cli-email]');
        const cliLaunchBtn = dlg.querySelector('[data-cli-launch]');
        const cliCancelBtn = dlg.querySelector('[data-cli-cancel]');
        const cliCopyBtn = dlg.querySelector('[data-cli-copy]');
        const cliCaptureBtn = dlg.querySelector('[data-cli-capture]');
        const cliStatusBox = dlg.querySelector('[data-cli-status]');

        const syncCliUi = () => {
          const em = S.activeCli && S.activeCli.signedIn && S.activeCli.email ? S.activeCli.email : '';
          cliDot.classList.toggle('is-off', !em);
          cliEmailEl.textContent = em || '未检测到已登录的本机 CLI 账号';
          syncOAuthGateUi();
        };
        offCli = MH.on('agy-accounts:updated', syncCliUi);
        if (!S.loaded && !S.loading) load({ detect: true }).catch(() => {});

        const setCliStatus = (cls, html) => {
          cliStatusBox.hidden = false;
          cliStatusBox.className = 'agy-modal-box' + (cls ? ' ' + cls : '');
          cliStatusBox.innerHTML = html;
        };

        const setCliRunning = (running) => {
          cliRunning = !!running;
          cliLaunchBtn.disabled = !!running;
          cliCancelBtn.hidden = !running;
          cliCaptureBtn.disabled = !!running;
        };

        cliCopyBtn.addEventListener('click', () => {
          copyStr('agy login').then(
            () => MH.toast('已复制 agy login，可在终端粘贴运行', { icon: 'check-circle' }),
            () => MH.toast('复制失败', { icon: 'alert-circle' })
          );
        });

        cliCancelBtn.addEventListener('click', () => {
          abortCliLogin();
          setCliRunning(false);
          setCliStatus('', '已取消本机 CLI 登录，可重新发起「CLI 登录并收录」。');
        });

        cliLaunchBtn.addEventListener('click', () => {
          abortCliLogin();
          const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
          cliAbortCtrl = ctrl;
          setCliRunning(true);
          setCliStatus('', '<span class="spinner spinner-sm"></span> 正在执行本机 <code>agy login</code>，请在弹出的浏览器中完成登录。网页显示 <code>Sign-in complete</code> 后请稍候数秒等待自动核验与保存（点击「取消登录」或关闭按钮可中止）…');
          const cliBody = targetId ? { accountId: targetId } : (targetEmail ? { email: targetEmail } : {});
          const reqOpts = { timeoutMs: CLI_LOGIN_TIMEOUT_MS };
          if (ctrl) reqOpts.signal = ctrl.signal;
          MH.api.post('/api/antigravity/accounts/cli-login', cliBody, reqOpts).then((res) => {
            if (cliAbortCtrl === ctrl) cliAbortCtrl = null;
            if (closedModal) return;
            setCliRunning(false);
            const boundAcc = (res && res.account) || null;
            const boundEmail = (boundAcc && boundAcc.email) || (res && res.verifiedEmail) || (res && res.activeCli && res.activeCli.email) || targetEmail || '';
            if (res && (Array.isArray(res.accounts) || boundAcc || res.captured)) {
              applyListResponse(res);
              if (S.lastSwitchError && (
                (targetId && S.lastSwitchError.id === targetId)
                || (boundAcc && boundAcc.id && S.lastSwitchError.id === boundAcc.id)
                || (boundEmail && S.lastSwitchError.email && S.lastSwitchError.email.toLowerCase() === boundEmail.toLowerCase())
              )) {
                S.lastSwitchError = null;
              }
              emit();
              syncCliUi();
              notifyPostSwitch();
              MH.toast(boundEmail ? '已完成本机 CLI 绑定并激活：' + boundEmail : '已完成本机 CLI 绑定并收录账号', { icon: 'check-circle' });
            }
            const msg = (res && res.message) || (boundEmail
              ? '已绑定本机 CLI 快照并激活 ' + boundEmail + '，现在可稳定一键切换。'
              : '已唤起本机 CLI 登录，请在弹出的终端/浏览器中完成登录后点击「检测并收录当前 CLI」。');
            setCliStatus('is-ok', esc(msg));
          }, (err) => {
            if (cliAbortCtrl === ctrl) cliAbortCtrl = null;
            if (closedModal) return;
            setCliRunning(false);
            const code = String((err && (err.code || (err.body && (err.body.code || err.body.errorCode)))) || '').toUpperCase();
            if (err && (err.name === 'AbortError' || code === 'LOCAL_REQUEST_CANCELLED' || code === 'CLI_LOGIN_CANCELLED')) {
              setCliStatus('', '已取消本机 CLI 登录，可重新发起「CLI 登录并收录」。');
              return;
            }
            if (code === 'CLI_LOGIN_TIMEOUT' || code === 'LOCAL_REQUEST_TIMEOUT') {
              setCliStatus('is-err', '本机 CLI 登录等待超时。若浏览器刚显示完成，可点击「检测并收录当前 CLI」确认，或重新发起登录。');
              return;
            }
            if (code === 'CLI_ROLLBACK_FAILED') {
              S.activeAccountId = null;
              S.accounts = S.accounts.map((a) => (a ? { ...a, isActive: false } : a));
              load({ force: true, detect: true });
              setCliStatus('is-err', '登录失败且无法确认原 CLI 凭据已恢复，请先检查当前本机 CLI 登录状态。');
              return;
            }
            if (err && (err.status === 404 || err.status === 405 || err.status === 501)) {
              copyStr('agy login').catch(() => {});
              setCliStatus('', '已为你复制 <code>agy login</code>：1. 在终端粘贴运行 <code>agy login</code> 完成目标账号登录 → 2. 点击「检测并收录当前 CLI」完成绑定。');
              MH.toast('已复制 agy login，请在终端运行后点击收录', { icon: 'info' });
            } else {
              const info = formatSwitchError(err, targetEmail ? { email: targetEmail } : null);
              setCliStatus('is-err', esc(info.summary + (info.guidance && info.guidance !== info.summary ? '：' + info.guidance : '')));
            }
          });
        });

        cliCaptureBtn.addEventListener('click', () => {
          cliCaptureBtn.disabled = true;
          setCliStatus('', '<span class="spinner spinner-sm"></span> 正在检测并收录当前本机 CLI 账号快照…');
          const capOpts = targetId
            ? { accountId: targetId, rethrow: true }
            : (targetEmail ? { email: targetEmail, rethrow: true } : { rethrow: true });
          captureCurrent(capOpts).then((res) => {
            if (closedModal) return;
            cliCaptureBtn.disabled = false;
            syncCliUi();
            if (res && res.account) {
              const em = res.account.email || '当前 CLI 账号';
              setCliStatus('is-ok', '已成功绑定本机 CLI 快照：<strong>' + esc(em) + '</strong>，现在可稳定一键切换。');
            } else {
              setCliStatus('is-err', '未检测到新的本机 CLI 登录态，请先确认已在终端完成 agy login。');
            }
          }, (err) => {
            if (closedModal) return;
            cliCaptureBtn.disabled = false;
            syncCliUi();
            const info = formatSwitchError(err, targetEmail ? { email: targetEmail } : null);
            const msg = (err && err._humanized)
              || (info.summary + (info.guidance && info.guidance !== info.summary ? '：' + info.guidance : ''));
            setCliStatus('is-err', esc(msg));
          });
        });
      },
    });
  }

  function openImportModal() {
    if (!isOAuthExperimentalEnabled()) {
      openOAuthRiskConfirmModal(() => openImportModal());
      return;
    }
    MH.modal({
      title: '导入 RT JSON / Refresh Token',
      desc: '兼容 Antigravity Tools / Antigravity Manager 导出的 JSON 数组、对象，或每行一个 1//... Refresh Token。',
      width: 560,
      body: '<div class="agy-modal-stack">' +
        '<div class="agy-modal-row">' +
        '<input type="file" accept=".json,.txt,application/json,text/plain" data-imp-file hidden>' +
        '<button class="btn btn-secondary btn-sm" type="button" data-imp-pick>' + MH.icon('upload', 'ic-sm') + '选择 JSON / TXT 文件</button>' +
        '<span class="t-3" style="font-size:12px" data-imp-fname>支持批量导入，同邮箱自动更新</span>' +
        '</div>' +
        '<label class="agy-modal-field"><span>粘贴 RT JSON 或 Refresh Token</span>' +
        '<textarea class="input" data-imp-text placeholder=\'[{"email":"user@gmail.com","refresh_token":"1//04..."}]\'></textarea></label>' +
        '<label class="agy-modal-row" style="font-size:12.5px;color:var(--text-2);cursor:pointer">' +
        '<input type="checkbox" data-imp-verify checked> 导入后自动联网校验账号邮箱、套餐等级与剩余额度</label>' +
        '<div class="agy-modal-box" data-imp-res hidden></div>' +
        '</div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button>' +
        '<button class="btn btn-primary" type="button" data-imp-go>开始导入</button>',
      onMount: (dlg, close) => {
        const fileIn = dlg.querySelector('[data-imp-file]');
        const pickBtn = dlg.querySelector('[data-imp-pick]');
        const fnameEl = dlg.querySelector('[data-imp-fname]');
        const ta = dlg.querySelector('[data-imp-text]');
        const verifyChk = dlg.querySelector('[data-imp-verify]');
        const resBox = dlg.querySelector('[data-imp-res]');
        const goBtn = dlg.querySelector('[data-imp-go]');

        pickBtn.addEventListener('click', () => fileIn.click());
        fileIn.addEventListener('change', () => {
          const f = fileIn.files && fileIn.files[0];
          if (!f) return;
          fnameEl.textContent = f.name + ' (' + Math.ceil(f.size / 1024) + ' KB)';
          const reader = new FileReader();
          reader.onload = () => { ta.value = String(reader.result || ''); };
          reader.readAsText(f, 'utf-8');
        });

        goBtn.addEventListener('click', () => {
          const text = ta.value.trim();
          if (!text) { MH.toast('请先选择文件或粘贴 RT JSON'); return; }
          goBtn.disabled = true;
          resBox.hidden = false;
          resBox.className = 'agy-modal-box';
          resBox.innerHTML = '<span class="spinner spinner-sm"></span> 正在导入并' + (verifyChk.checked ? '核验额度…' : '加密保存…');
          MH.api.post('/api/antigravity/accounts/import', {
            text,
            verify: !!verifyChk.checked,
          }).then((res) => {
            applyListResponse(res);
            emit();
            const msg = '导入完成：新增 ' + (res.imported || 0) + ' 个，更新 ' + (res.updated || 0) + ' 个' + (res.skipped ? '，跳过 ' + res.skipped + ' 项无效条目' : '') + '。';
            resBox.className = 'agy-modal-box is-ok';
            resBox.textContent = msg;
            MH.toast(msg, { icon: 'check-circle' });
            setTimeout(() => close(), 900);
          }, (err) => {
            resBox.className = 'agy-modal-box is-err';
            resBox.textContent = (err && err.message) || '导入失败';
            goBtn.disabled = false;
          });
        });
      },
    });
  }

  function openExportModal() {
    if (!isOAuthExperimentalEnabled()) {
      openOAuthRiskConfirmModal(() => openExportModal());
      return;
    }
    MH.modal({
      title: '导出 RT JSON',
      desc: 'Refresh Token 属于敏感登录凭据，请勿公开分享导出文件。',
      width: 560,
      body: '<div class="agy-modal-stack">' +
        '<div class="agy-modal-row">' +
        '<label style="font-size:12.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;cursor:pointer"><input type="radio" name="agy-exp-fmt" value="rt" checked> 标准 RT JSON（兼容 Antigravity Tools）</label>' +
        '<label style="font-size:12.5px;color:var(--text-2);display:flex;align-items:center;gap:6px;cursor:pointer"><input type="radio" name="agy-exp-fmt" value="full"> 完整备份 JSON（含套餐/项目 ID）</label>' +
        '</div>' +
        '<div class="agy-modal-box" data-exp-meta>正在从加密凭据库准备导出数据…</div>' +
        '<label class="agy-modal-field"><textarea class="input" data-exp-text readonly></textarea></label>' +
        '</div>',
      foot: '<button class="btn btn-secondary" type="button" data-close>关闭</button>' +
        '<button class="btn btn-secondary" type="button" data-exp-copy disabled>' + MH.icon('copy', 'ic-sm') + '复制 JSON</button>' +
        '<button class="btn btn-primary" type="button" data-exp-dl disabled>' + MH.icon('download', 'ic-sm') + '下载 .json 文件</button>',
      onMount: (dlg) => {
        const metaEl = dlg.querySelector('[data-exp-meta]');
        const ta = dlg.querySelector('[data-exp-text]');
        const copyBtn = dlg.querySelector('[data-exp-copy]');
        const dlBtn = dlg.querySelector('[data-exp-dl]');
        let latestJson = '[]';

        const fetchExport = (format) => {
          copyBtn.disabled = true;
          dlBtn.disabled = true;
          metaEl.className = 'agy-modal-box';
          metaEl.innerHTML = '<span class="spinner spinner-sm"></span> 正在解密导出…';
          MH.api.post('/api/antigravity/accounts/export', { format }).then((res) => {
            latestJson = (res && res.json) || '[]';
            ta.value = latestJson;
            const skipNote = res && Array.isArray(res.skippedNoRt) && res.skippedNoRt.length
              ? '（另有 ' + res.skippedNoRt.length + ' 个仅含 CLI 快照、无 RT 的账号未包含）'
              : '';
            metaEl.className = 'agy-modal-box' + (res.count ? ' is-ok' : '');
            metaEl.textContent = '共可导出 ' + (res.count || 0) + ' 个含 Refresh Token 的账号' + skipNote + '。';
            copyBtn.disabled = !res.count;
            dlBtn.disabled = !res.count;
          }, (err) => {
            metaEl.className = 'agy-modal-box is-err';
            metaEl.textContent = (err && err.message) || '导出失败';
          });
        };

        dlg.querySelectorAll('input[name="agy-exp-fmt"]').forEach((r) => {
          r.addEventListener('change', () => { if (r.checked) fetchExport(r.value); });
        });
        copyBtn.addEventListener('click', () => {
          copyStr(latestJson).then(() => MH.toast('已复制 RT JSON 到剪贴板', { icon: 'check-circle' }), () => MH.toast('复制失败'));
        });
        dlBtn.addEventListener('click', () => {
          const blob = new Blob([latestJson], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
          a.href = url;
          a.download = 'antigravity-rt-accounts-' + day + '.json';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          MH.toast('已开始下载 RT JSON 文件', { icon: 'check-circle' });
        });
        fetchExport('rt');
      },
    });
  }

  function renderSwitchAlertHtml(acc, compact) {
    const err = S.lastSwitchError;
    if (!err || !acc || err.id !== acc.id) return '';
    const acts = [];
    if (err.needsCliBind) {
      acts.push('<button class="btn btn-primary btn-xs" type="button" data-agy-act="open-cli-bind" data-id="' + esc(acc.id) + '">CLI 登录并收录</button>');
      acts.push('<button class="btn btn-plain btn-xs" type="button" data-agy-act="copy-cli-login">复制 agy login</button>');
    } else if (err.needsReauth) {
      if (isOAuthExperimentalEnabled()) {
        acts.push('<button class="btn btn-primary btn-xs" type="button" data-agy-act="oauth">重新授权</button>');
      } else {
        acts.push('<button class="btn btn-primary btn-xs" type="button" data-agy-act="open-cli-bind" data-id="' + esc(acc.id) + '">CLI 登录并收录</button>');
      }
    } else {
      acts.push('<button class="btn btn-plain btn-xs" type="button" data-agy-act="switch" data-id="' + esc(acc.id) + '">重试切换</button>');
    }
    acts.push('<button class="btn btn-ghost btn-xs" type="button" data-agy-act="dismiss-switch-err">关闭</button>');
    const showTech = Boolean(err.detail && err.detail !== err.summary && err.detail !== err.guidance);
    return '<div class="agy-switch-alert' + (compact ? ' is-compact' : '') + '" role="alert" data-agy-switch-alert="' + esc(acc.id) + '">' +
      '<div class="agy-switch-alert-head">' + MH.icon('alert-circle', 'ic-sm') +
        '<div class="agy-switch-alert-copy"><b>' + esc(err.summary) + '</b>' +
        (err.guidance ? '<span>' + esc(err.guidance) + '</span>' : '') + '</div></div>' +
      (showTech ? '<details class="agy-switch-err-detail"><summary>技术详情</summary><code>' + esc(err.detail) + '</code></details>' : '') +
      '<div class="agy-switch-alert-acts">' + acts.join('') + '</div>' +
      '</div>';
  }

  function renderAccountRow(acc) {
    const switching = S.switchingId === acc.id;
    const refreshing = !!S.refreshingIds[acc.id] || S.refreshingAll;
    const wins = acc.quota && Array.isArray(acc.quota.windows) ? acc.quota.windows : [];
    const models = acc.quota && Array.isArray(acc.quota.models) ? acc.quota.models.filter((m) => m && m.remainingPercent != null) : [];
    const avatar = renderAvatar(acc, { size: 'lg' });

    const subTokens = [];
    const readyHtml = readinessInlineHtml(acc, false);
    if (readyHtml) subTokens.push(readyHtml);
    if (acc.label) subTokens.push('<span class="agy-meta-remark">' + esc(acc.label) + '</span>');
    if (acc.name && acc.name !== acc.email) subTokens.push('<span>' + esc(acc.name) + '</span>');
    if (acc.hasRefreshToken) subTokens.push('<span>含 RT</span>');
    if (acc.lastCheckedAt) subTokens.push('<span>' + esc(MH.clockTime(acc.lastCheckedAt) + ' 刷新') + '</span>');
    const subHtml = subTokens.length ? subTokens.join('<span class="agy-sep" aria-hidden="true">·</span>') : '<span>尚未检测额度</span>';

    const quotasHtml = wins.length
      ? '<div class="agy-acct-quotas">' + wins.map((w) => {
          const rem = w.remainingPercent != null ? Math.round(Number(w.remainingPercent) * 10) / 10 : null;
          const reached = !!(w.reached || (rem != null && rem <= 0));
          const low = !reached && rem != null && rem <= 20;
          const pct = rem == null ? 0 : Math.max(rem > 0 ? 2 : 0, Math.min(100, rem));
          const valTxt = rem == null ? '未知' : reached ? '已用完' : '剩 ' + rem + '%';
          const reset = formatReset(w);
          return '<div class="agy-qitem">' +
            '<div class="agy-qitem-head"><span title="' + esc(windowTitle(w)) + '">' + esc(windowTitle(w)) + '</span>' +
            '<b class="' + (reached ? 'is-full' : low ? 'is-low' : '') + '">' + esc(valTxt) + '</b></div>' +
            '<div class="agy-qbar' + (reached ? ' is-full' : low ? ' is-low' : '') + '"><i style="width:' + pct + '%"></i></div>' +
            (reset ? '<span class="agy-qitem-reset">' + esc(reset) + '</span>' : '') +
            '</div>';
        }).join('') + '</div>'
      : '';

    const modelsHtml = models.length
      ? '<details class="agy-models-details"><summary class="agy-models-toggle"><span>查看 ' + models.length + ' 个模型额度</span>' + MH.icon('chevron-down', 'ic-xs') + '</summary>' +
        '<div class="agy-models-grid">' + models.slice(0, 16).map((m) => {
          const rem = Math.round(Number(m.remainingPercent) * 10) / 10;
          const cls = rem <= 0 ? ' is-full' : rem <= 20 ? ' is-low' : '';
          return '<span class="agy-mchip' + cls + '" title="' + esc(m.id) + '"><span>' + esc(m.name || m.id) + '</span><b>' + esc(rem + '%') + '</b></span>';
        }).join('') + '</div></details>'
      : '';

    const tierHtml = renderTierBadge(acc, { showUnknown: true, clickableId: acc.id });
    const humanizedErr = acc.statusMessage && acc.status !== 'ok' ? humanizeStatusMessage(acc.statusMessage, acc.status) : '';
    const statusErrHtml = humanizedErr
      ? '<div class="agy-acct-err" title="' + esc(acc.statusMessage) + '">' +
          '<span class="agy-acct-err-main">' + MH.icon('alert-circle', 'ic-sm') + '<span>' + esc(humanizedErr) + '</span></span>' +
          '<button class="btn btn-plain btn-xs" type="button" data-agy-act="refresh" data-id="' + esc(acc.id) + '"' + (refreshing ? ' disabled' : '') + '>' + (refreshing ? '刷新中…' : '重试') + '</button>' +
        '</div>'
      : '';

    return '<div class="agy-acct-row' + (acc.isActive ? ' is-active' : '') + (switching ? ' is-switching' : '') + '" data-agy-row="' + esc(acc.id) + '">' +
      '<div class="agy-acct-top">' + avatar +
      '<div class="agy-acct-id">' +
        '<div class="agy-acct-title">' +
          '<span class="agy-acct-email">' + esc(acc.email || '(未获取邮箱，请点击刷新)') + '</span>' +
          tierHtml +
          (acc.isActive ? '<span class="agy-pill is-active">当前使用</span>' : '') +
          statusBadge(acc) +
        '</div>' +
        '<div class="agy-acct-sub">' + subHtml + '</div>' +
      '</div>' +
      '<div class="agy-acct-acts">' +
        (acc.isActive
          ? '<button class="btn btn-plain btn-sm" type="button" disabled>已激活</button>'
          : '<button class="btn btn-primary btn-sm" type="button" data-agy-act="switch" data-id="' + esc(acc.id) + '"' + (S.switchingId ? ' disabled' : '') + '>' + (switching ? '<span class="spinner spinner-sm"></span>切换中…' : '切换') + '</button>') +
        '<button class="btn btn-plain btn-sm" type="button" data-agy-act="refresh" data-id="' + esc(acc.id) + '"' + (refreshing ? ' disabled' : '') + ' data-tip="刷新该账号额度">' + (refreshing ? '<span class="spinner spinner-sm"></span>' : MH.icon('refresh', 'ic-sm')) + '</button>' +
        '<button class="btn btn-plain btn-sm" type="button" data-agy-act="label" data-id="' + esc(acc.id) + '" data-tip="编辑备注与套餐标签">编辑</button>' +
        '<button class="btn btn-ghost btn-sm" type="button" data-agy-act="remove" data-id="' + esc(acc.id) + '" data-tip="移除账号">' + MH.icon('trash', 'ic-sm') + '</button>' +
      '</div></div>' +
      renderSwitchAlertHtml(acc, false) +
      statusErrHtml +
      quotasHtml + modelsHtml +
      '</div>';
  }

  function renderTierFilterBar() {
    if (S.accounts.length < 3) return '';
    const counts = new Map();
    for (let i = 0; i < S.accounts.length; i++) {
      const info = resolveTierInfo(S.accounts[i]);
      counts.set(info.key, (counts.get(info.key) || 0) + 1);
    }
    if (counts.size < 2) return '';
    if (S.tierFilter !== 'all' && !counts.has(S.tierFilter)) S.tierFilter = 'all';
    const keys = Array.from(counts.keys()).sort((a, b) => ((TIER_META[a]?.order || 99) - (TIER_META[b]?.order || 99)));
    const tabs = ['<button type="button" class="agy-filter-chip' + (S.tierFilter === 'all' ? ' is-on' : '') + '" role="tab" aria-selected="' + (S.tierFilter === 'all') + '" data-agy-act="filter-tier" data-tier="all">全部<span>' + S.accounts.length + '</span></button>'];
    keys.forEach((k) => {
      const meta = TIER_META[k] || { label: k, cls: '' };
      tabs.push('<button type="button" class="agy-filter-chip ' + meta.cls + (S.tierFilter === k ? ' is-on' : '') + '" role="tab" aria-selected="' + (S.tierFilter === k) + '" data-agy-act="filter-tier" data-tier="' + esc(k) + '">' + esc(meta.label) + '<span>' + counts.get(k) + '</span></button>');
    });
    return '<div class="agy-tier-filters" role="tablist" aria-label="按套餐筛选账号" data-glide="pill" data-glide-key="agy-tier">' + tabs.join('') + '</div>';
  }

  function renderManagerInner() {
    const cli = S.activeCli;
    const cliEmail = cli && cli.signedIn && cli.email ? String(cli.email) : '';
    const matchedCliAcc = cliEmail
      ? S.accounts.find((a) => a && a.email && a.email.toLowerCase() === cliEmail.toLowerCase())
      : null;
    const cliTierHtml = matchedCliAcc
      ? renderTierBadge(matchedCliAcc, { compact: true })
      : (cli && (cli.tier || cli.tierLabel) ? renderTierBadge(cli, { compact: true }) : '');
    const cliAvHtml = cliEmail
      ? renderAvatar(matchedCliAcc || { email: cliEmail, isActive: true }, { size: 'sm', showDot: true })
      : '<span class="agy-cli-dot is-off" aria-hidden="true"></span>';
    const needCaptureBanner = Boolean(cliEmail && (!matchedCliAcc || !isCliReady(matchedCliAcc)));
    const cliBanner = '<div class="agy-acct-cli-note">' +
      cliAvHtml +
      '<span class="agy-cli-note-txt">当前本机 CLI：' +
      (cliEmail ? '<strong>' + esc(cliEmail) + '</strong>' : (S.loading ? '正在检测…' : '未检测到或未登录')) +
      '</span>' +
      cliTierHtml +
      (needCaptureBanner
        ? '<button class="btn btn-plain btn-xs agy-cli-capture-btn" type="button" data-agy-act="capture"' + (S.capturing ? ' disabled' : '') + '>' + (S.capturing ? '收录中…' : '收录当前 CLI') + '</button>'
        : '') +
      '</div>';

    const oauthEnabled = isOAuthExperimentalEnabled();
    const bar = '<div class="agy-acct-bar">' +
      (oauthEnabled
        ? '<button class="btn btn-primary btn-sm" type="button" data-agy-act="oauth">' + MH.icon('user-plus', 'ic-sm') + '添加账号</button>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-agy-act="open-cli-bind">' + MH.icon('terminal', 'ic-sm') + 'CLI 登录并收录</button>' +
          '<button class="btn btn-plain btn-sm" type="button" data-agy-act="import">' + MH.icon('upload', 'ic-sm') + '导入 RT</button>' +
          '<button class="btn btn-plain btn-sm" type="button" data-agy-act="export"' + (!S.accounts.length ? ' disabled' : '') + '>' + MH.icon('download', 'ic-sm') + '导出 RT</button>'
        : '<button class="btn btn-primary btn-sm" type="button" data-agy-act="open-cli-bind">' + MH.icon('terminal', 'ic-sm') + 'CLI 登录并收录</button>' +
          '<button class="btn btn-secondary btn-sm" type="button" data-agy-act="oauth">' + MH.icon('user-plus', 'ic-sm') + '添加账号</button>' +
          '<button class="btn btn-plain btn-sm agy-exp-locked-btn" type="button" data-agy-act="toggle-oauth-exp" title="待启用 · 需自行评估风险，点击查看风险说明与开关">' +
            MH.icon('lock', 'ic-xs') + 'OAuth / RT<span class="agy-exp-micro">待启用</span></button>') +
      '<span class="grow"></span>' +
      '<button class="btn btn-plain btn-sm" type="button" data-agy-act="refresh-all"' + (!S.accounts.length || S.refreshingAll ? ' disabled' : '') + '>' +
      (S.refreshingAll ? '<span class="spinner spinner-sm"></span>刷新中…' : MH.icon('refresh', 'ic-sm') + '全部刷新') + '</button>' +
      '</div>';

    const filterBar = renderTierFilterBar();
    const visibleAccounts = S.tierFilter === 'all'
      ? S.accounts
      : S.accounts.filter((a) => resolveTierInfo(a).key === S.tierFilter);

    let listHtml = '';
    if (S.loading && !S.loaded) {
      listHtml = '<div class="agy-acct-empty"><span class="spinner spinner-sm"></span> 正在读取已保存的 Antigravity 账号…</div>';
    } else if (S.error) {
      listHtml = '<div class="agy-acct-empty"><strong>读取失败</strong>' + esc(S.error) + '</div>';
    } else if (!S.accounts.length) {
      listHtml = '<div class="agy-acct-empty"><strong>还没有保存多个 Antigravity 账号</strong>' +
        (oauthEnabled
          ? '你可以点上方「CLI 登录并收录」（官方推荐切换）、或使用已启用的 Google OAuth 授权与「导入 RT」，登录后可查看各账号套餐与剩余额度并一键切换。'
          : '推荐使用上方「CLI 登录并收录」或「收录当前 CLI」通过官方本机 CLI 安全绑定多账号并稳定一键切换；Google OAuth 与 RT 批量管理默认关闭，可在下方自行评估风险后按需启用。') +
        '<div class="agy-acct-empty-acts">' +
        '<button class="btn btn-primary btn-sm" type="button" data-agy-act="open-cli-bind">CLI 登录并收录</button>' +
        '<button class="btn btn-secondary btn-sm" type="button" data-agy-act="capture">收录当前 CLI</button>' +
        (oauthEnabled
          ? '<button class="btn btn-secondary btn-sm" type="button" data-agy-act="oauth">Google OAuth 授权</button>' +
            '<button class="btn btn-secondary btn-sm" type="button" data-agy-act="import">导入 RT JSON</button>'
          : '<button class="btn btn-plain btn-sm" type="button" data-agy-act="toggle-oauth-exp">' + MH.icon('lock', 'ic-xs') + '了解 OAuth / RT 风险开关</button>') +
        '</div></div>';
    } else {
      listHtml = '<div class="agy-acct-list">' + visibleAccounts.map(renderAccountRow).join('') + '</div>';
    }

    const expStrip = '<div class="agy-exp-strip' + (oauthEnabled ? ' is-on' : '') + '" data-agy-exp-strip>' +
      '<div class="agy-exp-main">' +
        '<div class="agy-exp-head">' +
          MH.icon(oauthEnabled ? 'shield-check' : 'shield', 'ic-sm agy-exp-ic') +
          '<strong>Google OAuth 与 RT 批量管理</strong>' +
          '<span class="agy-exp-tag' + (oauthEnabled ? ' is-on' : '') + '">' + (oauthEnabled ? '已自行评估启用' : '待启用 · 需自行评估风险') + '</span>' +
        '</div>' +
        '<p class="agy-exp-desc">调用公开桌面端 OAuth 客户端与内部配额接口，存在 Google Antigravity 服务条款及 403 风险；默认关闭，日常切换推荐仅使用官方本机 CLI 绑定。</p>' +
      '</div>' +
      '<div class="agy-exp-ctrl">' +
        '<button class="switch" type="button" role="switch" aria-checked="' + oauthEnabled + '" aria-label="启用 Google OAuth 与 RT 批量管理实验性功能" data-agy-act="toggle-oauth-exp"' + (S.savingOAuthExperimental ? ' disabled' : '') + '></button>' +
      '</div>' +
    '</div>';

    return '<div class="agy-mgr-sticky">' + cliBanner + bar + filterBar + '</div>' + listHtml + expStrip;
  }

  function renderSettingsCard() {
    const count = S.accounts.length;
    const oauthEnabled = isOAuthExperimentalEnabled();
    const note = count
      ? count + ' 个账号 · 凭据经本机 DPAPI 加密保存'
      : (oauthEnabled ? '支持本机 CLI 登录绑定、OAuth 授权与一键切换' : '通过官方本机 CLI 绑定安全管理与一键切换多账号');
    return '<section class="st-group" data-g="agy-accounts">' +
      '<div class="st-group-head"><h2 class="st-group-title">多账号切换与管理</h2><span class="st-group-note">' + esc(note) + '</span></div>' +
      '<div class="st-card agy-card-flush" data-agy-manager-host>' + renderManagerInner() + '</div>' +
      '<p class="st-foot">切换仅使用官方本机 CLI 快照并在 Antigravity 空闲时生效；Google OAuth 与 RT 批量管理默认关闭，可在上方开关中自行评估风险后决定是否开启。</p>' +
      '</section>';
  }

  function renderPopoverSection() {
    const oauthEnabled = isOAuthExperimentalEnabled();
    const list = S.accounts;
    let body = '';
    if (!S.loaded && S.loading) {
      body = '<p class="th-cp-note"><span class="spinner spinner-sm"></span> 正在加载已保存账号…</p>';
    } else if (!list.length) {
      body = '<p class="th-cp-note">' + (oauthEnabled
        ? '尚未收录多账号。点击下方可 CLI 登录收录、添加账号或导入 RT JSON。'
        : '尚未收录多账号。点击下方「CLI 登录」或「收录当前 CLI」完成官方本机绑定。') + '</p>';
    } else {
      body = '<div class="agy-pop-list">' + list.map((acc) => {
        const switching = S.switchingId === acc.id;
        const canRowSwitch = !acc.isActive && !S.switchingId;
        const avHtml = renderAvatar(acc, { size: 'sm' });
        const tierHtml = renderTierBadge(acc, { compact: true });
        const barsHtml = renderMiniQuotaBars(acc);
        const readyHtml = readinessInlineHtml(acc, true);
        const fallbackStatus = !barsHtml
          ? '<span class="agy-pop-status">' + esc(acc.status === 'auth_expired' ? '授权已失效' : '待刷新额度') + '</span>'
          : '';
        const remarkHtml = acc.label ? '<span class="agy-pop-remark" title="' + esc(acc.label) + '">' + esc(acc.label) + '</span>' : '';
        const alertHtml = renderSwitchAlertHtml(acc, true);
        return '<div class="agy-pop-item">' +
          '<div class="agy-pop-row' + (acc.isActive ? ' is-active' : '') + (switching ? ' is-switching' : '') + (canRowSwitch ? ' is-clickable' : '') + '"' +
            (canRowSwitch ? ' data-agy-row-switch="' + esc(acc.id) + '" role="button" tabindex="0"' : '') + '>' +
            avHtml +
            '<div class="agy-pop-main">' +
              '<div class="agy-pop-head">' +
                '<span class="agy-pop-email" title="' + esc(acc.email || acc.id) + '">' + esc(acc.email || '(未核验邮箱)') + '</span>' +
                tierHtml +
              '</div>' +
              '<div class="agy-pop-sub">' + (barsHtml || fallbackStatus) + readyHtml + remarkHtml + '</div>' +
            '</div>' +
            (acc.isActive
              ? '<span class="agy-pill is-active">当前</span>'
              : '<button class="btn btn-primary btn-xs" type="button" data-agy-act="switch" data-id="' + esc(acc.id) + '"' + (S.switchingId ? ' disabled' : '') + '>' + (switching ? '<span class="spinner spinner-xs"></span>切换中' : '切换') + '</button>') +
          '</div>' +
          alertHtml +
          '</div>';
      }).join('') + '</div>';
    }

    return '<div class="th-cp-sec" data-agy-manager-host>' +
      '<div class="th-cp-sec-h"><span>多账号快捷切换' + (list.length ? '（' + list.length + '）' : '') + '</span>' +
      '<button class="link-btn" type="button" data-agy-act="open-manager">' + (oauthEnabled ? '管理 / RT' : '管理账号') + '</button></div>' +
      body +
      '<div class="agy-pop-acts">' +
        (oauthEnabled
          ? '<button class="btn btn-plain btn-xs" type="button" data-agy-act="oauth">+ 添加账号</button>' +
            '<button class="btn btn-plain btn-xs" type="button" data-agy-act="open-cli-bind">CLI 登录</button>' +
            '<button class="btn btn-plain btn-xs" type="button" data-agy-act="import">导入 RT</button>' +
            '<button class="btn btn-plain btn-xs" type="button" data-agy-act="export"' + (!list.length ? ' disabled' : '') + '>导出 RT</button>'
          : '<button class="btn btn-plain btn-xs" type="button" data-agy-act="open-cli-bind">CLI 登录</button>' +
            '<button class="btn btn-plain btn-xs" type="button" data-agy-act="capture"' + (S.capturing ? ' disabled' : '') + '>收录当前 CLI</button>' +
            '<button class="btn btn-plain btn-xs agy-exp-locked-btn" type="button" data-agy-act="toggle-oauth-exp" title="待启用 · 需自行评估风险">' + MH.icon('lock', 'ic-xs') + 'OAuth / RT（待启用）</button>') +
      '</div></div>';
  }

  function handleAction(act, id, el) {
    if (act === 'oauth') openOAuthModal({ mode: isOAuthExperimentalEnabled() ? 'oauth' : 'cli' });
    else if (act === 'toggle-oauth-exp') setOAuthExperimentalEnabled(!isOAuthExperimentalEnabled());
    else if (act === 'open-cli-bind') {
      const acc = id ? S.accounts.find((x) => x && x.id === id) : null;
      openOAuthModal({ mode: 'cli', targetId: acc ? acc.id : '', targetEmail: acc ? acc.email : '' });
    } else if (act === 'copy-cli-login') {
      copyStr('agy login').then(
        () => MH.toast('已复制 agy login，可在终端粘贴运行', { icon: 'check-circle' }),
        () => MH.toast('复制失败', { icon: 'alert-circle' })
      );
    } else if (act === 'dismiss-switch-err') {
      S.lastSwitchError = null;
      emit();
    } else if (act === 'filter-tier') {
      const nextTier = (el && el.dataset && el.dataset.tier) || 'all';
      if (S.tierFilter === nextTier) return;
      const bar = el && el.closest && el.closest('.agy-tier-filters');
      let dir = 0;
      if (bar) {
        const chips = Array.from(bar.querySelectorAll('.agy-filter-chip'));
        const prevIdx = chips.findIndex((c) => c.classList.contains('is-on'));
        const nextIdx = chips.indexOf(el);
        if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) dir = nextIdx > prevIdx ? 1 : -1;
        if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
      }
      S.tierFilter = nextTier;
      pendingTierSwapDir = dir;
      emit();
    } else if (act === 'capture') captureCurrent();
    else if (act === 'import') openImportModal();
    else if (act === 'export') openExportModal();
    else if (act === 'refresh-all') refreshAll();
    else if (act === 'refresh' && id) refreshOne(id);
    else if (act === 'switch' && id) switchAccount(id).catch(() => {});
    else if (act === 'label' && id) editLabel(id);
    else if (act === 'remove' && id) removeAccount(id);
    else if (act === 'open-manager') openManagerModal(id || '');
  }

  function handleClick(e) {
    if (!e || !e.target || !e.target.closest) return false;
    const btn = e.target.closest('[data-agy-act]');
    if (btn) {
      e.preventDefault();
      e.stopPropagation();
      handleAction(btn.dataset.agyAct, btn.dataset.id || '', btn);
      return true;
    }
    const row = e.target.closest('[data-agy-row-switch]');
    if (row && !e.target.closest('button, a, details, summary')) {
      e.preventDefault();
      e.stopPropagation();
      const targetId = row.dataset.agyRowSwitch;
      if (targetId && !S.switchingId) switchAccount(targetId).catch(() => {});
      return true;
    }
    return false;
  }

  function handleKeydown(e) {
    if (!e || (e.key !== 'Enter' && e.key !== ' ') || !e.target || !e.target.closest) return false;
    const row = e.target.closest('[data-agy-row-switch]');
    if (!row || e.target.closest('button, a, input, textarea, details, summary')) return false;
    e.preventDefault();
    e.stopPropagation();
    const targetId = row.dataset.agyRowSwitch;
    if (targetId && !S.switchingId) switchAccount(targetId).catch(() => {});
    return true;
  }

  function openManagerModal(focusId) {
    load({ force: true, detect: true });
    let off = null;
    MH.modal({
      title: 'Antigravity 多账号管理',
      desc: isOAuthExperimentalEnabled()
        ? '快捷切换账号、本机 CLI 登录绑定、套餐标签以及已手动启用的 Google OAuth / RT 批量管理'
        : '通过官方本机 CLI 绑定安全管理与快捷切换账号；Google OAuth 与 RT 批量管理默认关闭',
      width: 760,
      className: 'agy-manager-modal',
      body: '<div data-agy-modal-body>' + renderManagerInner() + '</div>',
      foot: '<a class="btn btn-plain" href="#/settings/agents/antigravity" data-close>前往设置页</a>' +
        '<button class="btn btn-primary" type="button" data-close>完成</button>',
      onClose: () => { if (off) { off(); off = null; } },
      onMount: (dlg) => {
        const host = dlg.querySelector('[data-agy-modal-body]');
        let mounted = false;
        const repaint = () => {
          if (!host || !host.isConnected) return;
          const scroller = host.closest ? host.closest('.modal-body') : null;
          const prevScrollTop = scroller ? (scroller.scrollTop || 0) : (host.scrollTop || 0);
          host.innerHTML = renderManagerInner();
          hydrateAvatars(host);
          if (MH.motion && typeof MH.motion.syncGliders === 'function') {
            MH.motion.syncGliders(host, !mounted ? { instant: true } : undefined);
          }
          if (mounted && pendingTierSwapDir != null && MH.motion && typeof MH.motion.swapPane === 'function') {
            const dir = pendingTierSwapDir;
            pendingTierSwapDir = null;
            const listEl = host.querySelector('.agy-acct-list');
            if (listEl) MH.motion.swapPane(listEl, dir);
          }
          if (prevScrollTop > 0) {
            const targetScroller = scroller || host;
            targetScroller.scrollTop = Math.min(prevScrollTop, Math.max(0, targetScroller.scrollHeight - targetScroller.clientHeight));
          }
          mounted = true;
        };
        host.addEventListener('click', (e) => handleClick(e));
        off = MH.on('agy-accounts:updated', repaint);
        repaint();
        if (focusId) {
          requestAnimationFrame(() => {
            const target = host.querySelector('[data-agy-row="' + CSS.escape(focusId) + '"]');
            if (target && typeof target.scrollIntoView === 'function') {
              target.scrollIntoView({ block: 'nearest' });
            }
          });
        }
      },
    });
  }

  MH.planBadge = {
    TIERS: TIER_META,
    resolve: resolveTierInfo,
    render: renderTierBadge,
    setOverride: saveTierOverride,
    getOverrides: loadTierOverrides,
  };

  MH.agyAccounts = {
    load,
    snapshot,
    switchAccount,
    captureCurrent,
    refreshOne,
    refreshAll,
    removeAccount,
    editLabel,
    openOAuthModal,
    openAddAccountModal: openOAuthModal,
    openOAuthRiskConfirmModal,
    isOAuthExperimentalEnabled,
    setOAuthExperimentalEnabled,
    openImportModal,
    openExportModal,
    openManagerModal,
    renderSettingsCard,
    renderPopoverSection,
    renderAvatar,
    hydrateAvatars,
    avatarToneIndex,
    humanizeStatusMessage,
    handleClick,
    handleKeydown,
    resolveTierInfo,
    renderTierBadge,
    formatSwitchError,
    validateManualCallbackInput,
    setTierOverride: saveTierOverride,
  };
})();
