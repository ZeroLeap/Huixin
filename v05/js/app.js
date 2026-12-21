/* 彗心 v05 · 启动：先画出外壳，再连接本机服务，恢复标签页并首次路由；处理离线。 */
(function () {
  const MH = window.MH;
  const M = MH.model;

  function bootScreen(html) {
    const el = document.getElementById('boot');
    if (el) el.innerHTML = html;
  }

  let failurePollTimer = null;
  function clearFailurePoll() {
    if (failurePollTimer) { clearTimeout(failurePollTimer); failurePollTimer = null; }
  }
  function isTransientBootError(err) {
    if (!err) return true;
    if (err.code === 'BOOT_SUPERSEDED') return false;
    const status = Number(err.status || 0);
    if (status === 502 || status === 503 || status === 504 || status === 0) return true;
    const msg = String(err.message || err).toLowerCase();
    return /failed to fetch|network|connection|reset|refused|abort|timeout|load failed|eof|empty|socket|断开|连接|超时|不可用/.test(msg);
  }
  function scheduleFailureAutoRecover(generation) {
    clearFailurePoll();
    const tick = async () => {
      if (generation !== startGeneration) return;
      try {
        const resp = await fetch('/api/health', { cache: 'no-store' });
        if (resp && resp.ok) {
          const data = await resp.json().catch(() => null);
          if (data && data.ok === true && generation === startGeneration) {
            clearFailurePoll();
            bootScreen('<div class="boot-mark"></div><div class="boot-text">本机服务已恢复，正在重新加载…</div>');
            start();
            return;
          }
        }
      } catch (_) {}
      if (generation === startGeneration) failurePollTimer = setTimeout(tick, 1800);
    };
    failurePollTimer = setTimeout(tick, 1800);
  }

  function showFailure(err, generation) {
    bootScreen(
      '<div class="boot-fail">' +
      '<div class="boot-fail-ic">' + MH.icon('plug') + '</div>' +
      '<div class="boot-fail-title">连不上本机服务</div>' +
      '<div class="boot-fail-desc">' + MH.esc(err && err.message ? err.message : '请确认彗心本机服务正在运行') + '</div>' +
      '<div class="boot-fail-hint">正在后台持续探测服务恢复，就绪后会自动进入…</div>' +
      '<div class="boot-fail-code"><code class="code-inline">node app/server.js</code></div>' +
      '<button class="btn btn-primary" type="button" id="boot-retry">' + MH.icon('refresh', 'ic-sm') + '立即重试</button>' +
      '</div>');
    const btn = document.getElementById('boot-retry');
    if (btn) btn.addEventListener('click', () => { clearFailurePoll(); bootScreen('<div class="boot-mark"></div><div class="boot-text">正在连接本机服务…</div>'); start(); });
    scheduleFailureAutoRecover(generation);
  }

  /* 离线/重启提示条：服务断开或更新重启时出现，恢复后自动消失 */
  function offlineBar(on) {
    let bar = document.getElementById('offline-bar');
    const restarting = Boolean(M.appUpdate && M.appUpdate.restarting);
    if (!on && !restarting) {
      if (document.body) document.body.classList.remove('has-offline-bar');
      if (bar) { bar.classList.add('is-leaving'); setTimeout(() => bar.remove(), 200); }
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'offline-bar';
      bar.className = 'offline-bar';
      bar.setAttribute('role', 'status');
      const stage = document.getElementById('stage');
      if (stage) stage.prepend(bar);
    }
    if (document.body) document.body.classList.add('has-offline-bar');
    bar.className = restarting ? 'offline-bar is-restarting' : 'offline-bar';
    bar.innerHTML = restarting
      ? '<span class="spinner spinner-sm" aria-hidden="true"></span>正在关闭旧服务并启动新版本，完成后会自动打开新界面…'
      : '<span class="dot dot-err"></span>本机服务已断开，正在自动重连。正在进行的任务不会因此中断。';
  }
  let persistenceBusy = false;
  let persistenceLeaveTimer = null;
  function persistenceBar() {
    let bar = document.getElementById('persistence-bar');
    const restarting = Boolean(M.appUpdate && M.appUpdate.restarting);
    const health = M.persistence;
    const show = Boolean(health && health.writable === false && M.online !== false && !restarting);
    if (!show) {
      if (document.body) document.body.classList.remove('has-persistence-bar');
      if (bar && !bar.classList.contains('is-leaving')) {
        bar.classList.add('is-leaving');
        clearTimeout(persistenceLeaveTimer);
        persistenceLeaveTimer = setTimeout(() => {
          persistenceLeaveTimer = null;
          if (bar.classList.contains('is-leaving')) bar.remove();
        }, 200);
      }
      return;
    }
    clearTimeout(persistenceLeaveTimer);
    persistenceLeaveTimer = null;
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'persistence-bar';
      bar.className = 'persistence-bar';
      bar.setAttribute('data-persistence-bar', '');
      bar.setAttribute('role', 'alert');
      bar.addEventListener('click', (event) => {
        const btn = event.target && event.target.closest && event.target.closest('[data-persistence-bar-retry], [data-persistence-bar-check]');
        if (!btn || btn.disabled || persistenceBusy) return;
        if (btn.hasAttribute('data-persistence-bar-check')) {
          persistenceBusy = true;
          persistenceBar();
          M.refreshPersistence()
            .then((next) => {
              if (next && next.writable) MH.toast && MH.toast('本地保存状态已恢复正常', { icon: 'check-circle' });
            })
            .catch((err) => { MH.toast && MH.toast((err && err.message) || '无法检查本地保存状态', { icon: 'alert-circle' }); })
            .finally(() => { persistenceBusy = false; persistenceBar(); });
          return;
        }
        if (typeof MH.confirm !== 'function') return;
        MH.confirm({
          title: '重试保存当前状态',
          desc: '请确认磁盘空间充足且状态文件未被其他程序占用。继续后会把当前待保存状态写入磁盘，不会自动重放此前被拒收的操作。',
          ok: '重试保存',
          onOk: () => {
            if (persistenceBusy) return;
            persistenceBusy = true;
            persistenceBar();
            return M.retryPersistence()
              .then((next) => {
                if (next && next.writable) {
                  MH.toast && MH.toast('本地保存已恢复，可继续操作', { icon: 'check-circle' });
                } else {
                  MH.toast && MH.toast('当前状态尚未确认保存成功，请先修复存储后再试', { icon: 'alert-circle' });
                }
              })
              .catch((err) => {
                MH.toast && MH.toast((err && err.message) || '重试保存失败，请先检查存储权限或占用后再试', { icon: 'alert-circle' });
              })
              .finally(() => { persistenceBusy = false; persistenceBar(); });
          },
        });
      });
      const stage = document.getElementById('stage');
      if (stage) {
        const offline = document.getElementById('offline-bar');
        if (offline && offline.parentNode === stage) offline.after(bar);
        else stage.prepend(bar);
      }
    }
    if (document.body) document.body.classList.add('has-persistence-bar');
    bar.classList.remove('is-leaving');
    const code = health.lastError && health.lastError.code ? health.lastError.code : '';
    const hint = (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
      ? '（文件可能被临时占用或权限受限，错误代码：' + MH.esc(code) + '）'
      : code === 'ENOSPC'
        ? '（磁盘空间不足，错误代码：ENOSPC）'
        : code ? '（错误代码：' + MH.esc(code) + '）' : '';
    const disabled = persistenceBusy ? ' disabled' : '';
    bar.innerHTML =
      '<span class="persistence-bar-text"><span class="dot dot-err"></span>' +
      '本地状态保存失败，已暂停接受新操作' + hint + '</span>' +
      '<span class="persistence-bar-actions">' +
      (health.retryable
        ? '<button class="btn btn-secondary btn-xs" type="button" data-persistence-bar-retry' + disabled + '>' +
          (persistenceBusy ? '正在重试…' : '重试保存') + '</button>'
        : '') +
      '<button class="btn btn-plain btn-xs" type="button" data-persistence-bar-check' + disabled + '>重新检查</button>' +
      '</span>';
  }
  MH.on('offline', () => { offlineBar(true); persistenceBar(); });
  MH.on('online', () => { offlineBar(false); persistenceBar(); });
  MH.on('health', () => { if (M.ready) MH.renderChromeRight(); persistenceBar(); });
  MH.on('persistence', () => persistenceBar());
  MH.on('app-update', () => {
    if (M.ready) MH.renderChromeRight();
    if (M.appUpdate && M.appUpdate.restarting) offlineBar(true);
    else if (M.online) offlineBar(false);
    persistenceBar();
  });

  function initialPreviewSessionId() {
    // Explicit home/utility navigation wins over any remembered task tab.
    const current = typeof location !== 'undefined' && typeof location.hash === 'string' ? location.hash : '';
    const saved = MH.state && Array.isArray(MH.state.tabs) ? MH.state.tabs.find(tab => tab && tab.id === MH.state.activeTab) : null;
    const hash = current || saved && saved.hash;
    if (typeof hash !== 'string') return null;
    let route;
    try {
      if (typeof MH.parseHash === 'function') route = MH.parseHash(hash);
      else {
        const parts = hash.replace(/^#\/?/, '').split('/').filter(Boolean);
        route = {name: parts[0], params: {id: parts[1] ? decodeURIComponent(parts[1]) : null}};
      }
    } catch (_) { return null; }
    const id = route && route.name === 'task' && route.params && route.params.id;
    return typeof id === 'string' && id.length > 0 && id.length <= 256 && id.trim() === id && !/[\u0000-\u001f\u007f]/.test(id) ? id : null;
  }
  let startGeneration = 0;
  async function start() {
    clearFailurePoll();
    const generation = ++startGeneration;
    let lastErr = null;
    const maxAttempts = 8;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await M.boot({previewSessionId: initialPreviewSessionId(), deferBackground: true});
        lastErr = null;
        break;
      } catch (err) {
        if (generation !== startGeneration) return;
        lastErr = err;
        if (!isTransientBootError(err) || attempt === maxAttempts) break;
        const delay = attempt <= 2 ? 400 : attempt <= 5 ? 750 : 1200;
        bootScreen('<div class="boot-mark"></div><div class="boot-text">正在等待本机服务就绪…（' + attempt + '/' + maxAttempts + '）</div>');
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (generation !== startGeneration) return;
      }
    }
    if (lastErr) {
      if (generation !== startGeneration) return;
      showFailure(lastErr, generation);
      return;
    }
    if (generation !== startGeneration) return;
    // 主题以后端设置为准（与旧版界面共用）
    const theme = M.settings.theme || 'system';
    if (theme !== MH.state.theme) { MH.state.theme = theme; MH.save(); }
    MH.applyTheme();
    MH.on('settings', () => {
      const t = M.settings.theme || 'system';
      if (t !== MH.state.theme) { MH.state.theme = t; MH.save(); MH.applyTheme(); MH.emit('theme', t); }
    });
    MH.renderChromeRight();
    if (MH.panel && MH.panel.init) MH.panel.init();
    MH.tabs.load();
    MH.route();
    document.getElementById('app').classList.add('is-ready');
    if (window.mhDesktop && typeof window.mhDesktop.ready === 'function') {
      try { window.mhDesktop.ready(); } catch (_) {}
    }
    // 仅旧版服务通过当前窗口续办。新版在写入重启意愿后自行接管。
    let resumeSpec = null, rawResume = null;
    let justUpdated = false;
    try {
      if (typeof sessionStorage !== 'undefined') {
        if (sessionStorage.getItem('mh_just_updated') === '1') {
          sessionStorage.removeItem('mh_just_updated');
          justUpdated = true;
        }
        rawResume = sessionStorage.getItem('mh_restart_resume');
        if (rawResume) {
          let parsed;
          try { parsed = JSON.parse(rawResume); } catch (_) {}
          const age = Date.now() - Number(parsed?.at);
          if (parsed?.previousBootId && Array.isArray(parsed.taskIds) && parsed.taskIds.length && age >= 0 && age < 120000) {
            resumeSpec = parsed;
          } else sessionStorage.removeItem('mh_restart_resume');
        }
      }
    } catch (_) {}
    if (resumeSpec && typeof M.resumeTask === 'function') {
      (async () => {
        // 健康检查不阻塞首屏。确认切到新进程后，才消费本窗口的旧回执。
        if (M.healthStatus === 'loading') await new Promise(resolve => {
          const off = MH.on('health', () => { off(); resolve(); });
        });
        if (generation !== startGeneration || M.healthStatus !== 'ready' || !M.appUpdate?.bootId
            || M.appUpdate.bootId === resumeSpec.previousBootId || M.noModelCalls) return;
        try {
          if (sessionStorage.getItem('mh_restart_resume') !== rawResume) return;
          sessionStorage.removeItem('mh_restart_resume');
        } catch (_) { return; }
        if (Date.now() - resumeSpec.at >= 120000) return;
        let resumed = 0;
        const blocked = new Set();
        for (const taskId of new Set(resumeSpec.taskIds)) {
          const task = (M.tasks || []).find((t) => t && t.id === taskId);
          if (!task || task.resumedBy || task.status === 'completed') continue;
          if (blocked.has(task.sessionId) || task.workflowId || task.handoff || task.input?.command
              || task.failureKind === 'cancelled' || task.revertedAt
              || !['paused', 'interrupted'].includes(task.status)) {
            blocked.add(task.sessionId);
            continue;
          }
          try {
            const session = await M.hydrateSession(task.sessionId);
            if (!session || session.stopState || session.workflowId || session.managedOrigin) {
              blocked.add(task.sessionId);
              continue;
            }
            await M.resumeTask(taskId);
            resumed++;
          } catch (_) {
            blocked.add(task.sessionId);
          }
        }
        if (MH.toast) {
          const toastOpts = { key: 'mh-app-update', position: 'top', duration: 2800, dismissOnOutsideClick: true };
          if (resumed > 0) MH.toast('彗心已更新重启，并自动继续了 ' + resumed + ' 个任务', toastOpts);
          else if (justUpdated) MH.toast('彗心已更新并重启到最新版本', toastOpts);
        }
      })();
    } else if (justUpdated && MH.toast) {
      MH.toast('彗心已更新并重启到最新版本', { key: 'mh-app-update', position: 'top', duration: 2400, dismissOnOutsideClick: true });
    }
    if (M.startBackgroundAfterBoot) M.startBackgroundAfterBoot();
    if (MH.onboarding && typeof MH.onboarding.maybeAutoOpen === 'function') {
      MH.onboarding.maybeAutoOpen();
    }
    if (MH.releaseUpdates && typeof MH.releaseUpdates.scheduleBootCheck === 'function') {
      MH.releaseUpdates.scheduleBootCheck();
    }
  }

  function init() {
    MH.applyTheme();
    MH.applySidebar();
    MH.tabs.mount(document.getElementById('tabs'));
    MH.tabs.render();
    MH.renderRail();
    MH.renderChromeRight();
    start();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
