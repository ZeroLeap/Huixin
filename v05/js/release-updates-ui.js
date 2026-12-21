/* 彗心 v05 · 远程版本更新提醒：静默探测 GitHub Releases、顶栏克制胶囊、更新说明弹窗与「设置 → 关于」卡片。
   仅读取公开 GitHub Releases 元数据，不上传任何用户或项目标识；支持跳过指定版本与随时关闭自动检查。 */
(function () {
  const MH = (window.MH = window.MH || {});
  const M = MH.model;
  const A = MH.actions || (MH.actions = {});
  const esc = MH.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  const AUTO_CHECK_KEY = 'mh-v05-release-check-at';
  const AUTO_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
  const DEFAULT_BOOT_DELAY_MS = 4000;
  const DEFAULT_REPO_URL = 'https://github.com/ZeroLeap/Huixin/releases';
  const SAFE_RELEASE_URL_RE = /^https:\/\/github\.com\/ZeroLeap\/Huixin(?:\/|$)/i;

  const state = {
    loading: false,
    data: null,
    error: null,
    bootTimer: null,
    inFlight: null,
  };

  function modelRef() {
    return MH.model || M || {};
  }

  function settingsRef() {
    const m = modelRef();
    return (m && m.settings) || {};
  }

  function safeReleaseUrl(url, fallback) {
    const u = String(url || '').trim();
    if (SAFE_RELEASE_URL_RE.test(u)) return u;
    const fb = String(fallback || '').trim();
    if (SAFE_RELEASE_URL_RE.test(fb)) return fb;
    return DEFAULT_REPO_URL;
  }

  function openExternalUrl(url) {
    const safe = safeReleaseUrl(url);
    try {
      window.open(safe, '_blank', 'noopener,noreferrer');
    } catch (_) {
      location.href = safe;
    }
  }

  function formatVersion(v) {
    const raw = String(v || '').trim();
    if (!raw) return '';
    return raw.startsWith('v') || raw.startsWith('V') ? raw : 'v' + raw;
  }

  function formatSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }

  function formatDate(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    try {
      return new Date(t).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' });
    } catch (_) {
      return String(iso).slice(0, 10);
    }
  }

  function formatCheckTime(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return '';
    const diff = Math.max(0, Date.now() - t);
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 60 * 60 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 24 * 60 * 60 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
    return formatDate(iso);
  }

  function updateKindLabel(kind) {
    if (kind === 'major') return '大版本更新';
    if (kind === 'minor') return '功能更新';
    if (kind === 'patch') return '修复更新';
    return '版本更新';
  }

  function readLastAutoCheckAt() {
    try {
      const raw = localStorage.getItem(AUTO_CHECK_KEY);
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch (_) {
      return 0;
    }
  }

  function writeLastAutoCheckAt(ts) {
    try {
      localStorage.setItem(AUTO_CHECK_KEY, String(ts || Date.now()));
    } catch (_) { /* ignore storage errors */ }
  }

  function currentVersion() {
    if (state.data && state.data.currentVersion) return String(state.data.currentVersion);
    return '0.5.2';
  }

  function isDismissed(tag) {
    const t = String(tag || '').trim();
    if (!t) return false;
    const dismissed = String(settingsRef().dismissedReleaseTag || '').trim();
    return !!dismissed && dismissed === t;
  }

  function hasAvailableUpdate() {
    const d = state.data;
    return !!(d && d.hasUpdate === true && d.latest && d.latest.tag);
  }

  function hasBannerUpdate() {
    if (!hasAvailableUpdate()) return false;
    return !isDismissed(state.data.latest.tag);
  }

  function notifyChanged() {
    if (typeof MH.emit === 'function') MH.emit('release-update', getState());
    if (typeof MH.renderChromeRight === 'function') MH.renderChromeRight();
  }

  function getState() {
    return {
      loading: state.loading,
      data: state.data,
      error: state.error,
      hasUpdate: hasAvailableUpdate(),
      showBanner: hasBannerUpdate(),
      currentVersion: currentVersion(),
    };
  }

  async function fetchStatus(opts) {
    const o = opts || {};
    const force = !!o.force;
    const triggerCheck = !!o.check;
    if (state.inFlight && !force) return state.inFlight;
    if (!MH.api || (force ? typeof MH.api.post !== 'function' : typeof MH.api.get !== 'function')) {
      return state.data;
    }
    state.loading = true;
    state.error = null;
    notifyChanged();

    const p = (force
      ? MH.api.post('/api/release/check', { force: true })
      : MH.api.get('/api/release/latest' + (triggerCheck ? '?check=1' : '')))
      .then((res) => {
        if (res && typeof res === 'object') {
          state.data = res;
          state.error = res.status === 'error' ? (res.error || '无法连接 GitHub 检查新版本') : null;
          if ((force || triggerCheck) && res.checkedAt) writeLastAutoCheckAt(Date.now());
        }
        return state.data;
      }, (err) => {
        state.error = (err && err.message) || '无法连接本机服务检查更新';
        return state.data;
      })
      .finally(() => {
        state.loading = false;
        if (state.inFlight === p) state.inFlight = null;
        notifyChanged();
      });

    state.inFlight = p;
    return p;
  }

  function ensureLoaded() {
    if (state.data || state.loading) return;
    fetchStatus({ check: false });
  }

  function scheduleBootCheck(delayMs) {
    if (MH.embed) return;
    if (state.bootTimer) { clearTimeout(state.bootTimer); state.bootTimer = null; }
    const autoOn = settingsRef().autoCheckReleaseUpdates !== false;
    if (!autoOn) return;
    const lastAt = readLastAutoCheckAt();
    const fresh = lastAt > 0 && (Date.now() - lastAt) < AUTO_CHECK_TTL_MS;
    const overrideDelay = typeof window.__MH_RELEASE_BOOT_DELAY_MS === 'number' && window.__MH_RELEASE_BOOT_DELAY_MS >= 0
      ? window.__MH_RELEASE_BOOT_DELAY_MS
      : null;
    const wait = typeof delayMs === 'number' && delayMs >= 0
      ? delayMs
      : (overrideDelay != null ? overrideDelay : DEFAULT_BOOT_DELAY_MS);
    if (fresh) {
      // Recently checked within 6h: only read cached backend state without hitting GitHub again
      fetchStatus({ check: false });
      return;
    }
    state.bootTimer = setTimeout(() => {
      state.bootTimer = null;
      if (MH.embed) return;
      if (settingsRef().autoCheckReleaseUpdates === false) return;
      fetchStatus({ check: true });
    }, wait);
  }

  async function dismissVersion(tag) {
    const targetTag = String(tag || (state.data && state.data.latest && state.data.latest.tag) || '').trim();
    if (!targetTag) return false;
    const m = modelRef();
    try {
      if (m && typeof m.patchSettings === 'function') {
        await m.patchSettings({ dismissedReleaseTag: targetTag });
      } else if (MH.api && typeof MH.api.patch === 'function') {
        const updated = await MH.api.patch('/api/settings', { dismissedReleaseTag: targetTag });
        if (m && updated && typeof updated === 'object') m.settings = updated;
      } else if (m && m.settings) {
        m.settings.dismissedReleaseTag = targetTag;
      }
      notifyChanged();
      if (typeof MH.toast === 'function') {
        MH.toast('已跳过 ' + formatVersion(targetTag) + '，将在更晚版本发布时提醒', { icon: 'check-circle' });
      }
      return true;
    } catch (err) {
      if (typeof MH.toast === 'function') {
        MH.toast((err && err.message) || '保存跳过状态失败', { icon: 'alert-circle', tone: 'err' });
      }
      return false;
    }
  }

  function chromeButtonHtml() {
    if (!hasBannerUpdate()) return '';
    const latest = state.data.latest;
    const tag = formatVersion(latest.tag || latest.version);
    const tip = '发现彗心新版本 ' + tag + '，点击查看更新说明与下载';
    return '<button class="rel-update-pill" type="button" data-action="rel-open-modal" aria-haspopup="dialog" data-tip="' + esc(tip) + '" aria-label="' + esc(tip) + '">' +
      '<span class="rel-update-dot" aria-hidden="true"></span>' +
      (typeof MH.icon === 'function' ? MH.icon('download', 'ic-sm') : '') +
      '<span>新版本 ' + esc(tag) + '</span></button>';
  }

  function summaryListHtml(lines, limit) {
    const items = Array.isArray(lines) ? lines.filter((x) => typeof x === 'string' && x.trim()).slice(0, limit || 6) : [];
    if (!items.length) {
      return '<p class="rel-summary-empty">前往 GitHub Releases 查看完整更新说明与校验值。</p>';
    }
    return '<ul class="rel-summary-list">' + items.map((line) => '<li>' + esc(line.trim()) + '</li>').join('') + '</ul>';
  }

  function openModal() {
    if (typeof MH.modal !== 'function') return false;
    const d = state.data;
    const latest = d && d.latest;
    if (!latest) {
      fetchStatus({ force: true });
      return false;
    }
    const curVer = formatVersion(d.currentVersion || currentVersion());
    const nextVer = formatVersion(latest.tag || latest.version);
    const kindLbl = updateKindLabel(d.updateKind);
    const dateStr = formatDate(latest.publishedAt);
    const rec = latest.recommendedAsset && latest.recommendedAsset.url ? latest.recommendedAsset : null;
    const alt = latest.alternateAsset && latest.alternateAsset.url ? latest.alternateAsset : null;
    const primaryUrl = safeReleaseUrl(rec ? rec.url : latest.htmlUrl, d.repoUrl);
    const altUrl = alt ? safeReleaseUrl(alt.url, latest.htmlUrl) : '';
    const notesUrl = safeReleaseUrl(latest.htmlUrl, d.repoUrl);
    const alreadyDismissed = isDismissed(latest.tag);
    const recSize = rec && rec.size ? formatSize(rec.size) : '';
    const altSize = alt && alt.size ? formatSize(alt.size) : '';

    const metaParts = [kindLbl];
    if (dateStr) metaParts.push('发布于 ' + dateStr);

    const body =
      '<div class="rel-modal-hero">' +
        '<div class="rel-modal-vers">' +
          '<span class="rel-ver-cur">' + esc(curVer) + '</span>' +
          (typeof MH.icon === 'function' ? MH.icon('arrow-right', 'ic-sm rel-ver-arrow') : '<span class="rel-ver-arrow">→</span>') +
          '<span class="rel-ver-next">' + esc(nextVer) + '</span>' +
          '<span class="rel-kind-chip">' + esc(kindLbl) + '</span>' +
        '</div>' +
        (dateStr ? '<div class="rel-modal-date">发布日期：' + esc(dateStr) + '</div>' : '') +
      '</div>' +
      '<div class="rel-modal-section">' +
        '<div class="rel-modal-sec-title">更新亮点</div>' +
        summaryListHtml(latest.summaryLines, 6) +
      '</div>' +
      '<div class="rel-modal-note">仅从 GitHub 官方 Releases 页面下载；本地数据目录与凭据会在覆盖安装或解压替换后完整保留。</div>';

    const foot =
      '<div class="rel-modal-foot">' +
        '<div class="rel-modal-foot-left">' +
          (!alreadyDismissed
            ? '<button type="button" class="btn btn-ghost btn-sm" data-rel-dismiss="' + esc(latest.tag) + '">跳过此版本</button>'
            : '<span class="rel-dismissed-hint">已跳过顶栏提醒</span>') +
        '</div>' +
        '<div class="rel-modal-foot-right">' +
          '<button type="button" class="btn btn-ghost btn-sm" data-rel-open="' + esc(notesUrl) + '">' +
            (typeof MH.icon === 'function' ? MH.icon('external-link', 'ic-xs') : '') +
            '<span>查看完整更新日志</span></button>' +
          (alt
            ? '<button type="button" class="btn btn-secondary btn-sm" data-rel-open="' + esc(altUrl) + '" title="' + esc(alt.name + (altSize ? ' · ' + altSize : '')) + '">' +
              '<span>免安装便携包' + (altSize ? ' (' + esc(altSize) + ')' : '') + '</span></button>'
            : '') +
          '<button type="button" class="btn btn-primary btn-sm" data-rel-open="' + esc(primaryUrl) + '" title="' + esc((rec ? rec.name : '前往 GitHub Releases') + (recSize ? ' · ' + recSize : '')) + '">' +
            (typeof MH.icon === 'function' ? MH.icon('download', 'ic-xs') : '') +
            '<span>下载安装包' + (recSize ? ' (' + esc(recSize) + ')' : '') + '</span></button>' +
        '</div>' +
      '</div>';

    MH.modal({
      className: 'rel-modal',
      width: 560,
      title: '发现彗心新版本',
      desc: metaParts.join(' · '),
      body,
      foot,
      onMount(dlg, close) {
        dlg.querySelectorAll('[data-rel-open]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const url = btn.getAttribute('data-rel-open');
            if (url) openExternalUrl(url);
          });
        });
        const dismissBtn = dlg.querySelector('[data-rel-dismiss]');
        if (dismissBtn) {
          dismissBtn.addEventListener('click', async () => {
            dismissBtn.disabled = true;
            const ok = await dismissVersion(dismissBtn.getAttribute('data-rel-dismiss'));
            if (ok && dlg.isConnected) close();
            else if (dlg.isConnected) dismissBtn.disabled = false;
          });
        }
      },
    });
    return true;
  }

  function aboutCardHtml() {
    const d = state.data;
    const curVer = formatVersion((d && d.currentVersion) || currentVersion());
    const latest = d && d.latest;
    const autoOn = settingsRef().autoCheckReleaseUpdates !== false;
    const checkedLabel = d && d.checkedAt ? formatCheckTime(d.checkedAt) : '';

    let statusHtml = '<span class="st-state is-dim">尚未检查远程版本</span>';
    if (state.loading) {
      statusHtml = '<span class="rel-status-loading"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在检查 GitHub 新版本…</span></span>';
    } else if (state.error || (d && d.status === 'error')) {
      const msg = state.error || (d && d.error) || '检查失败，请检查网络或代理后重试';
      statusHtml = '<span class="st-state is-err"><i class="st-dot"></i>' + esc(msg) + '</span>';
    } else if (d && d.hasUpdate && latest) {
      const nextVer = formatVersion(latest.tag || latest.version);
      const skipped = isDismissed(latest.tag) ? '（已跳过顶栏提醒）' : '';
      statusHtml = '<span class="rel-status is-update"><i class="st-dot"></i>发现新版本 ' + esc(nextVer) + esc(skipped) +
        (checkedLabel ? ' · ' + esc(checkedLabel) : '') + '</span>';
    } else if (d && d.status === 'up_to_date') {
      statusHtml = '<span class="st-state is-ok"><i class="st-dot"></i>已是最新版本' +
        (checkedLabel ? ' · ' + esc(checkedLabel) + '检查' : '') + '</span>';
    }

    let bannerHtml = '';
    if (d && d.hasUpdate && latest) {
      const nextVer = formatVersion(latest.tag || latest.version);
      const kindLbl = updateKindLabel(d.updateKind);
      const rec = latest.recommendedAsset && latest.recommendedAsset.url ? latest.recommendedAsset : null;
      const alt = latest.alternateAsset && latest.alternateAsset.url ? latest.alternateAsset : null;
      const primaryUrl = safeReleaseUrl(rec ? rec.url : latest.htmlUrl, d.repoUrl);
      const altUrl = alt ? safeReleaseUrl(alt.url, latest.htmlUrl) : '';
      bannerHtml =
        '<div class="rel-about-banner">' +
          '<div class="rel-about-banner-head">' +
            '<span class="rel-about-vers">' + esc(curVer) + ' → ' + esc(nextVer) + '</span>' +
            '<span class="rel-kind-chip">' + esc(kindLbl) + '</span>' +
          '</div>' +
          summaryListHtml(latest.summaryLines, 4) +
          '<div class="rel-about-acts">' +
            '<button type="button" class="btn btn-primary btn-sm" data-action="rel-open-url" data-url="' + esc(primaryUrl) + '">' +
              (typeof MH.icon === 'function' ? MH.icon('download', 'ic-xs') : '') + '<span>下载安装包</span></button>' +
            (alt
              ? '<button type="button" class="btn btn-secondary btn-sm" data-action="rel-open-url" data-url="' + esc(altUrl) + '"><span>免安装便携包</span></button>'
              : '') +
            '<button type="button" class="btn btn-ghost btn-sm" data-action="rel-open-modal"><span>查看详情</span></button>' +
          '</div>' +
        '</div>';
    }

    const checkBtn = '<button class="btn btn-secondary btn-sm" type="button" data-action="rel-check-now" data-k="rel-check"' +
      (state.loading ? ' disabled' : '') + '>' +
      (state.loading ? '<span class="spinner spinner-sm" aria-hidden="true"></span><span>正在检查…</span>' : (typeof MH.icon === 'function' ? MH.icon('refresh', 'ic-xs') : '') + '<span>检查更新</span>') +
      '</button>';

    const autoSwitch = '<button class="switch" type="button" role="switch" aria-checked="' + autoOn + '" data-k="sw-autoCheckReleaseUpdates" aria-labelledby="lb-autoCheckReleaseUpdates" aria-describedby="ds-autoCheckReleaseUpdates" data-action="st-toggle" data-setting="autoCheckReleaseUpdates"></button>';

    return '<section class="st-group" data-g="release-updates">' +
      '<div class="st-group-head"><h2 class="st-group-title">版本更新</h2></div>' +
      '<div class="st-card">' +
        '<div class="st-row">' +
          '<div class="st-row-main">' +
            '<div class="st-row-label" id="lb-releaseStatus">当前版本 <span class="mono rel-ver-inline">' + esc(curVer) + '</span></div>' +
            '<div class="st-row-desc" id="ds-releaseStatus">' + statusHtml + '</div>' +
          '</div>' +
          '<div class="st-row-ctrl">' + checkBtn + '</div>' +
        '</div>' +
        bannerHtml +
        '<div class="st-row">' +
          '<div class="st-row-main">' +
            '<div class="st-row-label" id="lb-autoCheckReleaseUpdates">启动时自动检查新版本</div>' +
            '<div class="st-row-desc" id="ds-autoCheckReleaseUpdates">仅查询 GitHub 公开版本信息，不上传任何个人或项目数据</div>' +
          '</div>' +
          '<div class="st-row-ctrl">' + autoSwitch + '</div>' +
        '</div>' +
      '</div></section>';
  }

  A['rel-open-modal'] = function () {
    openModal();
  };
  A['rel-check-now'] = function () {
    fetchStatus({ force: true }).then((res) => {
      if (!res || typeof MH.toast !== 'function') return;
      if (res.status === 'error') {
        MH.toast(res.error || '无法连接 GitHub 检查新版本', { icon: 'alert-circle', tone: 'err' });
      } else if (res.hasUpdate && res.latest) {
        MH.toast('发现新版本 ' + formatVersion(res.latest.tag || res.latest.version), { icon: 'download' });
      } else if (res.status === 'up_to_date') {
        MH.toast('当前已是最新版本 ' + formatVersion(res.currentVersion), { icon: 'check-circle' });
      }
    });
  };
  A['rel-open-url'] = function (el) {
    const url = el && el.dataset && el.dataset.url;
    if (url) openExternalUrl(url);
  };

  if (typeof MH.on === 'function') {
    MH.on('settings', () => {
      if (typeof MH.renderChromeRight === 'function') MH.renderChromeRight();
    });
  }

  MH.releaseUpdates = {
    getState,
    currentVersion,
    hasBannerUpdate,
    fetchStatus,
    ensureLoaded,
    scheduleBootCheck,
    dismissVersion,
    openModal,
    chromeButtonHtml,
    aboutCardHtml,
  };
})();
