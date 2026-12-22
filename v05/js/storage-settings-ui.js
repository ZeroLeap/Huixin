/* 彗心 v05 · 设置 → 文件：存储空间分析、安全清理与自定义数据目录迁移。
   高工艺克制视觉：柔和编辑色板、清晰占比条、安全清理防误删确认、完整复制迁移保留备份。 */
(function () {
  const MH = (window.MH = window.MH || {});
  const M = MH.model;
  const A = MH.actions || (MH.actions = {});
  const esc = MH.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));

  const CAT_COLORS = {
    artifacts: '#c9784e',
    files: '#648096',
    voice: '#5f8570',
    sessions: '#b68f4c',
    cache: '#8a8680',
    trash: '#9e6d68',
    other: '#6c7079',
  };

  const CAT_ORDER = ['artifacts', 'files', 'voice', 'sessions', 'cache', 'trash', 'other'];

  const state = {
    loading: false,
    data: null,
    error: null,
    cleaning: null,
    relocating: false,
    relocateResult: null,
    inFlight: null,
  };

  function modelRef() {
    return MH.model || M || {};
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '0 B';
    if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) {
      const mb = n / (1024 * 1024);
      return (mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)) + ' MB';
    }
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return Math.round(n) + ' B';
  }

  function formatCount(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '0';
    try { return v.toLocaleString('zh-CN'); } catch (_) { return String(v); }
  }

  function emitChange() {
    if (typeof MH.emit === 'function') MH.emit('storage-settings-ui', getState());
  }

  function getState() {
    return {
      loading: state.loading,
      data: state.data,
      error: state.error,
      cleaning: state.cleaning,
      relocating: state.relocating,
      relocateResult: state.relocateResult,
    };
  }

  async function loadInfo(force) {
    if (state.inFlight && !force) return state.inFlight;
    if (!MH.api || typeof MH.api.get !== 'function') return state.data;
    state.loading = true;
    state.error = null;
    emitChange();
    const p = MH.api.get('/api/storage/info')
      .then((res) => {
        if (res && typeof res === 'object') {
          state.data = res;
          state.error = null;
        }
        return state.data;
      }, (err) => {
        state.error = (err && err.message) || '无法读取存储空间信息';
        return state.data;
      })
      .finally(() => {
        state.loading = false;
        if (state.inFlight === p) state.inFlight = null;
        emitChange();
      });
    state.inFlight = p;
    return p;
  }

  function ensureLoaded() {
    if (!state.data && !state.loading) loadInfo(false);
  }

  function categoryOf(id) {
    const cats = state.data && Array.isArray(state.data.categories) ? state.data.categories : [];
    return cats.find((c) => c && c.id === id) || null;
  }

  function sortedCategories(data) {
    const list = data && Array.isArray(data.categories) ? data.categories.slice() : [];
    list.sort((a, b) => {
      const ia = CAT_ORDER.indexOf(a.id);
      const ib = CAT_ORDER.indexOf(b.id);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    return list;
  }

  async function runCleanup(target, opts) {
    if (state.cleaning || state.relocating) return false;
    if (!MH.api || typeof MH.api.post !== 'function') return false;
    state.cleaning = target;
    emitChange();
    try {
      const body = { targets: [target] };
      if (target === 'artifacts_old') body.artifactsMaxAgeDays = (opts && opts.artifactsMaxAgeDays) || 30;
      const res = await MH.api.post('/api/storage/cleanup', body);
      if (res && res.info) state.data = res.info;
      const freed = Number(res && res.freedBytes) || 0;
      const removed = Number(res && res.removedFiles) || 0;
      if (typeof MH.toast === 'function') {
        if (removed > 0 || freed > 0) {
          MH.toast('已清理释放 ' + formatBytes(freed) + '（移除 ' + formatCount(removed) + ' 个文件）', { icon: 'check-circle' });
        } else {
          const emptyMsg = target === 'artifacts_old'
            ? '未发现超过 30 天的旧快照'
            : target === 'trash' ? '会话回收站已经是空的' : '临时缓存已经是空的';
          MH.toast(emptyMsg, { icon: 'check-circle' });
        }
      }
      return true;
    } catch (err) {
      if (typeof MH.toast === 'function') {
        MH.toast((err && err.message) || '清理失败，请稍后重试', { icon: 'alert-circle', tone: 'err' });
      }
      return false;
    } finally {
      state.cleaning = null;
      emitChange();
    }
  }

  function confirmPruneArtifacts() {
    if (typeof MH.modal !== 'function') {
      runCleanup('artifacts_old', { artifactsMaxAgeDays: 30 });
      return;
    }
    const art = categoryOf('artifacts');
    const sizeNote = art && art.bytes > 0 ? '（当前改动快照与产物总计 ' + formatBytes(art.bytes) + '）' : '';
    MH.modal({
      className: 'stg-confirm-modal',
      width: 460,
      title: '清理 30 天前旧快照',
      desc: '仅删除 30 天以前的历史产物与快照文件，绝不会删除对话记录、附件图片或凭据。',
      body: '<p class="stg-modal-copy">清理后可释放旧快照占用的磁盘空间' + esc(sizeNote) + '；最近 30 天内的改动快照与所有聊天文字保持完整不变。</p>',
      foot: '<button type="button" class="btn btn-secondary" data-close>取消</button>' +
        '<button type="button" class="btn btn-primary" data-stg-confirm-prune>确认清理旧快照</button>',
      onMount(dlg, close) {
        const okBtn = dlg.querySelector('[data-stg-confirm-prune]');
        if (okBtn) {
          okBtn.addEventListener('click', () => {
            close();
            runCleanup('artifacts_old', { artifactsMaxAgeDays: 30 });
          });
        }
      },
    });
  }

  function openRelocateModal() {
    if (typeof MH.modal !== 'function') return false;
    const d = state.data || {};
    const curRoot = d.currentDataRoot || d.currentDataDir || '';
    const canBrowse = !!(modelRef() && typeof modelRef().browseFolder === 'function');
    const usageText = d.totalBytes != null ? formatBytes(d.totalBytes) : '';

    const body =
      '<div class="stg-reloc-flow">' +
        '<div class="stg-reloc-cur">' +
          '<span class="stg-reloc-lbl">当前数据目录' + (usageText ? '（约 ' + esc(usageText) + '）' : '') + '</span>' +
          '<bdi class="stg-path mono" dir="ltr">' + esc(curRoot || '未知') + '</bdi>' +
        '</div>' +
        '<div class="stg-reloc-target">' +
          '<label class="stg-reloc-lbl" for="stg-target-input">目标新数据目录（例如 D:\\HuixinData 或 H:\\HuixinData）</label>' +
          '<div class="stg-reloc-input-row">' +
            '<input id="stg-target-input" class="input input-mono" type="text" spellcheck="false" autocomplete="off" data-stg-target-input placeholder="输入或选择其他盘的目录路径，如 H:\\HuixinData">' +
            (canBrowse
              ? '<button type="button" class="btn btn-secondary" data-stg-browse>' +
                (typeof MH.icon === 'function' ? MH.icon('folder-open', 'ic-xs') : '') + '<span>浏览文件夹…</span></button>'
              : '') +
          '</div>' +
        '</div>' +
        '<div class="stg-reloc-note">' +
          (typeof MH.icon === 'function' ? MH.icon('shield', 'ic-sm stg-reloc-note-ic') : '') +
          '<span>会先完整复制并校验全部会话、附件与凭据，保留原目录作为备份，重启后自动切换到新盘；不会让 AI 变慢（推荐放在 NVMe 固态盘）。</span>' +
        '</div>' +
        '<div class="field-error" role="alert" hidden></div>' +
      '</div>';

    const foot =
      '<button type="button" class="btn btn-secondary" data-close>取消</button>' +
      '<button type="button" class="btn btn-primary" data-stg-reloc-submit>' +
        (typeof MH.icon === 'function' ? MH.icon('arrow-right', 'ic-xs') : '') +
        '<span>开始复制并迁移</span></button>';

    MH.modal({
      className: 'stg-relocate-modal',
      width: 540,
      title: '更改数据目录并迁移',
      desc: '将彗心本机数据完整复制到新位置，缓解系统盘空间压力。',
      body,
      foot,
      onMount(dlg, close) {
        const input = dlg.querySelector('[data-stg-target-input]');
        const browseBtn = dlg.querySelector('[data-stg-browse]');
        const submitBtn = dlg.querySelector('[data-stg-reloc-submit]');
        const cancelBtn = dlg.querySelector('.modal-foot [data-close]');
        const errEl = dlg.querySelector('[role="alert"]');

        const setErr = (msg) => {
          if (!errEl) return;
          errEl.textContent = msg || '';
          errEl.hidden = !msg;
        };

        if (browseBtn) {
          browseBtn.addEventListener('click', async () => {
            if (browseBtn.disabled || state.relocating) return;
            setErr('');
            browseBtn.disabled = true;
            try {
              const picked = await modelRef().browseFolder({ title: '选择彗心新数据目录' });
              if (picked && picked.error && picked.error !== 'cancelled' && picked.error !== 'unsupported') {
                setErr(String(picked.error));
              } else if (picked && typeof picked.path === 'string' && picked.path.trim() && input) {
                input.value = picked.path.trim();
                input.focus();
              }
            } catch (err) {
              setErr((err && err.message) || '打开文件夹选择器失败，请手动输入路径');
            } finally {
              if (dlg.isConnected && !state.relocating) browseBtn.disabled = false;
            }
          });
        }

        const doSubmit = async () => {
          if (!submitBtn || submitBtn.disabled || state.relocating) return;
          const targetDataRoot = input ? input.value.trim() : '';
          if (!targetDataRoot) {
            setErr('请先输入或选择一个新的绝对路径目录（例如 H:\\HuixinData）');
            if (input) input.focus();
            return;
          }
          setErr('');
          state.relocating = true;
          submitBtn.disabled = true;
          if (browseBtn) browseBtn.disabled = true;
          if (input) input.disabled = true;
          if (cancelBtn) cancelBtn.disabled = true;
          submitBtn.innerHTML = '<span class="spinner spinner-sm" aria-hidden="true"></span><span>正在复制并校验数据…</span>';
          emitChange();

          try {
            const res = await MH.api.post('/api/storage/relocate', { targetDataRoot });
            state.relocateResult = res;
            if (typeof MH.toast === 'function') {
              MH.toast('数据已迁移到 ' + (res.targetDataRoot || targetDataRoot) + '，重启应用后生效', { icon: 'check-circle' });
            }
            if (dlg.isConnected) close();
            loadInfo(true);
          } catch (err) {
            const msg = (err && err.message) || '数据迁移失败，请检查目标盘权限与剩余空间后重试';
            if (dlg.isConnected) {
              setErr(msg);
              submitBtn.disabled = false;
              submitBtn.innerHTML = (typeof MH.icon === 'function' ? MH.icon('arrow-right', 'ic-xs') : '') + '<span>开始复制并迁移</span>';
              if (browseBtn) browseBtn.disabled = false;
              if (input) input.disabled = false;
              if (cancelBtn) cancelBtn.disabled = false;
            } else if (typeof MH.toast === 'function') {
              MH.toast(msg, { icon: 'alert-circle', tone: 'err' });
            }
          } finally {
            state.relocating = false;
            emitChange();
          }
        };

        if (submitBtn) submitBtn.addEventListener('click', doSubmit);
        if (input) {
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              doSubmit();
            }
          });
        }
      },
    });
    return true;
  }

  function barAndListHtml(data) {
    const cats = sortedCategories(data);
    const total = Math.max(0, Number(data.totalBytes) || 0);
    const nonZero = cats.filter((c) => (Number(c.bytes) || 0) > 0);

    let barSegs = '';
    if (total > 0 && nonZero.length) {
      barSegs = nonZero.map((c) => {
        const rawPct = ((Number(c.bytes) || 0) / total) * 100;
        const pct = Math.max(2.2, rawPct);
        const color = CAT_COLORS[c.id] || CAT_COLORS.other;
        const tip = c.label + '：' + formatBytes(c.bytes) + '（' + formatCount(c.fileCount) + ' 个文件）';
        return '<span class="stg-seg" data-cat="' + esc(c.id) + '" style="flex-grow:' + pct.toFixed(2) + ';background:' + color + '" title="' + esc(tip) + '"></span>';
      }).join('');
    } else {
      barSegs = '<span class="stg-seg is-empty"></span>';
    }

    const rowsHtml = cats.map((c) => {
      const color = CAT_COLORS[c.id] || CAT_COLORS.other;
      return '<li class="stg-cat-row" data-stg-cat="' + esc(c.id) + '">' +
        '<span class="stg-cat-left">' +
          '<span class="stg-cat-dot" style="background:' + color + '" aria-hidden="true"></span>' +
          '<span class="stg-cat-text">' +
            '<span class="stg-cat-name">' + esc(c.label) + '</span>' +
            (c.hint ? '<span class="stg-cat-hint">' + esc(c.hint) + '</span>' : '') +
          '</span>' +
        '</span>' +
        '<span class="stg-cat-right">' +
          '<span class="stg-cat-bytes tnum">' + esc(formatBytes(c.bytes)) + '</span>' +
          '<span class="stg-cat-count tnum">' + esc(formatCount(c.fileCount)) + ' 个文件</span>' +
        '</span>' +
      '</li>';
    }).join('');

    return '<div class="stg-bar-wrap">' +
      '<div class="stg-bar" role="img" aria-label="存储空间分类占用条">' + barSegs + '</div>' +
      '<ul class="stg-cat-list">' + rowsHtml + '</ul>' +
    '</div>';
  }

  function cardHtml() {
    const d = state.data;
    const busy = state.loading || !!state.cleaning || state.relocating;

    const refreshBtn = '<button class="btn btn-ghost btn-sm" type="button" data-action="stg-refresh" data-k="stg-refresh"' +
      (busy ? ' disabled' : '') + '>' +
      (state.loading
        ? '<span class="spinner spinner-sm" aria-hidden="true"></span><span>统计中…</span>'
        : (typeof MH.icon === 'function' ? MH.icon('refresh', 'ic-xs') : '') + '<span>刷新</span>') +
      '</button>';

    let restartBanner = '';
    const pendingTargetRoot = (state.relocateResult && state.relocateResult.targetDataRoot)
      || (d && d.pendingRelocation && d.customDataRoot)
      || '';
    if (pendingTargetRoot) {
      const r = state.relocateResult;
      const stats = r && r.copiedFiles != null
        ? '（已复制校验 ' + formatCount(r.copiedFiles) + ' 个文件 / ' + formatBytes(r.copiedBytes) + '）'
        : '';
      restartBanner =
        '<div class="stg-restart-banner" role="status" data-stg-restart-banner>' +
          (typeof MH.icon === 'function' ? MH.icon('check-circle', 'ic-sm stg-restart-ic') : '') +
          '<div class="stg-restart-body">' +
            '<strong>数据已准备迁移到 <bdi class="mono" dir="ltr">' + esc(pendingTargetRoot) + '</bdi>，重启应用后生效</strong>' +
            '<span>' + esc('重启前继续产生的最新聊天记录会在下次启动时自动补同步至新目录；重启确认正常后再手动清理旧目录' + stats + '。') + '</span>' +
          '</div>' +
        '</div>';
    }

    let inner = '';
    if (!d && state.loading) {
      inner = '<div class="stg-loading" role="status"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在统计当前数据目录占用…</span></div>';
    } else if (!d && state.error) {
      inner = '<div class="stg-err" role="alert">' +
        (typeof MH.icon === 'function' ? MH.icon('alert-circle', 'ic-sm') : '') +
        '<span>' + esc(state.error) + '</span>' +
        '<button type="button" class="btn btn-plain btn-sm" data-action="stg-refresh">重试</button></div>';
    } else if (d) {
      const shownPath = d.currentDataDir || d.currentDataRoot || '';
      const locTag = d.isCustom
        ? '<span class="stg-loc-chip is-custom">自定义数据盘</span>'
        : '<span class="stg-loc-chip">默认位置</span>';
      const freeMeta = d.freeBytes != null
        ? '<span class="stg-meta-sep" aria-hidden="true">·</span><span>所在磁盘剩余 <strong class="tnum">' + esc(formatBytes(d.freeBytes)) + '</strong></span>'
        : '';
      const cacheCat = categoryOf('cache');
      const trashCat = categoryOf('trash');
      const artCat = categoryOf('artifacts');
      const cacheBytes = Number(cacheCat && cacheCat.bytes) || 0;
      const trashBytes = Number(trashCat && trashCat.bytes) || 0;
      const artBytes = Number(artCat && artCat.bytes) || 0;

      const cleanBtn = (id, label, sizeBytes) => {
        const isRunning = state.cleaning === id;
        const disabled = busy || (id !== 'artifacts_old' && sizeBytes <= 0) || (id === 'artifacts_old' && artBytes <= 0);
        const suffix = sizeBytes > 0 ? ' (' + formatBytes(sizeBytes) + ')' : '';
        return '<button type="button" class="btn btn-secondary btn-sm stg-clean-btn" data-action="stg-cleanup" data-target="' + esc(id) + '"' + (disabled ? ' disabled' : '') + '>' +
          (isRunning ? '<span class="spinner spinner-sm" aria-hidden="true"></span><span>清理中…</span>' :
            (typeof MH.icon === 'function' ? MH.icon(id === 'trash' ? 'trash' : 'archive', 'ic-xs') : '') +
            '<span>' + esc(label + (id === 'artifacts_old' ? '' : suffix)) + '</span>') +
          '</button>';
      };

      const canRelocate = d.canRelocate !== false;
      inner =
        restartBanner +
        '<div class="stg-head-block">' +
          '<div class="stg-head-top">' +
            '<span class="stg-head-title">' +
              (typeof MH.icon === 'function' ? MH.icon('database', 'ic-sm stg-head-ic') : '') +
              '<span>当前数据目录</span>' + locTag +
            '</span>' +
            '<div class="stg-metrics">' +
              '<span>总占用 <strong class="tnum">' + esc(formatBytes(d.totalBytes)) + '</strong></span>' +
              freeMeta +
            '</div>' +
          '</div>' +
          '<div class="stg-path-row">' +
            '<bdi class="stg-path mono" dir="ltr" title="' + esc(shownPath) + '">' + esc(shownPath) + '</bdi>' +
            '<button type="button" class="btn btn-ghost btn-sm stg-copy-btn" data-action="stg-copy-path" data-path="' + esc(shownPath) + '" aria-label="复制数据目录路径">' +
              (typeof MH.icon === 'function' ? MH.icon('copy', 'ic-xs') : '') + '<span>复制</span></button>' +
          '</div>' +
        '</div>' +
        barAndListHtml(d) +
        '<div class="stg-sec stg-cleanup">' +
          '<div class="stg-sec-head">' +
            '<div class="stg-sec-title">安全空间清理</div>' +
            '<div class="stg-sec-desc">仅清理缓存、回收站或超期快照，绝不删除聊天记录与凭据</div>' +
          '</div>' +
          '<div class="stg-clean-acts">' +
            cleanBtn('cache', '清理临时缓存', cacheBytes) +
            cleanBtn('trash', '清空会话回收站', trashBytes) +
            cleanBtn('artifacts_old', '清理 30 天前旧快照', artBytes) +
          '</div>' +
        '</div>' +
        '<div class="stg-sec stg-relocate">' +
          '<div class="stg-sec-main">' +
            '<div class="stg-sec-title">自定义数据目录并迁移</div>' +
            '<div class="stg-sec-desc">支持将数据迁移到其他高速盘（如 D / H 盘），迁移后保留原目录作为备份，重启应用自动生效。</div>' +
          '</div>' +
          '<div class="stg-sec-ctrl">' +
            '<button type="button" class="btn btn-primary btn-sm" data-action="stg-relocate-open"' + (!canRelocate || busy ? ' disabled' : '') +
              (!canRelocate ? ' title="当前由命令行参数或环境变量固定数据目录，暂不支持界面迁移"' : '') + '>' +
              (typeof MH.icon === 'function' ? MH.icon('folder-open', 'ic-xs') : '') +
              '<span>选择新数据目录（如 D / H 盘）…</span></button>' +
          '</div>' +
        '</div>';
    } else {
      inner = '<div class="stg-loading" role="status"><span>点击「刷新」查看存储空间占用</span></div>';
    }

    return '<section class="st-group" data-g="storage-settings">' +
      '<div class="st-group-head stg-group-head">' +
        '<h2 class="st-group-title">存储空间与数据位置</h2>' +
        refreshBtn +
      '</div>' +
      '<div class="st-card stg-card">' + inner + '</div>' +
    '</section>';
  }

  A['stg-refresh'] = function () {
    loadInfo(true);
  };
  A['stg-copy-path'] = function (el) {
    const p = el && el.dataset && el.dataset.path;
    if (!p) return;
    const copyFn = MH.copyText || (MH.md && MH.md.copyText) || ((text) => navigator.clipboard && navigator.clipboard.writeText(text));
    Promise.resolve(copyFn ? copyFn(p) : null).then(
      () => MH.toast && MH.toast('已复制数据目录路径', { icon: 'check-circle' }),
      () => MH.toast && MH.toast('复制失败，请手动复制', { icon: 'alert-circle', tone: 'err' })
    );
  };
  A['stg-cleanup'] = function (el) {
    const target = el && el.dataset && el.dataset.target;
    if (!target) return;
    if (target === 'artifacts_old') {
      confirmPruneArtifacts();
      return;
    }
    if (target === 'cache' || target === 'trash') {
      runCleanup(target);
    }
  };
  A['stg-relocate-open'] = function () {
    openRelocateModal();
  };

  MH.storageSettings = {
    getState,
    ensureLoaded,
    loadInfo,
    runCleanup,
    openRelocateModal,
    cardHtml,
    formatBytes,
  };
})();
