/* Desktop remote controls. Credentials and pairing codes stay in this mounted view only. */
(function () {
  const MH = window.MH, esc = MH.esc;
  const STATUS = { disconnected: '未连接', connecting: '正在连接', connected: '已连接', error: '连接异常' };
  const knownErrors = {
    unauthorized: '设备凭据无效，请重新输入。', forbidden: '服务器拒绝了设备连接。', device_offline: '桌面设备暂时离线。', pairing_expired: '配对码已过期，请重新生成。', pairing_rate_limited: '生成过于频繁，请稍后再试。',
    remote_unavailable: '无法连接服务器，请检查网络和地址。', remote_auth_failed: '设备凭据无效，请重新输入。', remote_rate_limited: '请求过于频繁，请稍后再试。', remote_request_rejected: '服务器拒绝了请求，请检查连接配置。', remote_invalid_response: '服务器响应异常，请检查服务版本。', remote_revoke_failed: '本机已停止远控，但服务器撤销未确认。请恢复网络并重新连接后再次断开。', remote_bridge_stop_failed: '本机连接未能完全停止，请重试断开。', remote_saved_configuration_invalid: '保存的连接配置不可用，请重新填写。', remote_operation_superseded: '这次操作已被更新的请求替代，请刷新状态。', remote_not_connected: '请先连接服务器。'
  };
  function failure(err) {
    const code = err?.body?.code || err?.body?.error || '';
    if (knownErrors[code]) return knownErrors[code];
    if (err?.status === 404 || err?.status === 501) return '当前本机服务尚不支持远控，请更新服务后重试。';
    if (err?.status === 401 || err?.status === 403) return '设备凭据或服务器授权无效，请检查后重新输入。';
    if (err?.status === 0) return '无法连接本机服务。恢复连接后可重试。';
    return '操作未完成，请检查服务器地址、设备凭据和网络后重试。';
  }
  const SERVER_EXAMPLE = 'https://relay.example.com';
  const MAX_SELECTED = 20;
  /** 页头图标块：与其余设置分区一致（32px），设置页工具包未加载时不画 */
  function headTile(icon) { return MH.stKit && MH.stKit.symTile ? MH.stKit.symTile('mod-settings', icon, 32) : ''; }
  function render() {
    return '<section class="remote-settings" data-remote-settings data-g="remote">' +
      '<header class="page-head st-head"><div class="st-head-col"><div class="st-head-main">' + headTile('phone') + '<div class="page-head-main"><div class="st-title-row"><h1 class="page-h1">手机远控</h1></div><p class="page-sub">手机通过服务器查看、审批和继续任务，不需要和电脑在同一个网络。任务仍在这台电脑上执行。</p></div></div></div></header>' +
      '<div class="remote-status" role="status" aria-live="polite"><span class="remote-status-tile" data-r-tile>' + MH.icon('cloud') + '</span><div><strong data-r-state>正在读取连接状态…</strong><p data-r-detail>电脑需要保持开机，并运行彗心。</p></div><button class="btn btn-secondary btn-sm" type="button" data-remote="refresh">' + MH.icon('refresh') + '刷新</button></div>' +
      '<p class="remote-error" role="alert" data-r-error hidden></p>' +
      '<form class="remote-form" autocomplete="off"><section class="st-group"><div class="st-group-head"><h2 class="st-group-title">连接服务器</h2></div><div class="remote-card">' +
      '<label class="field" for="remote-server"><span class="field-label">服务器地址</span><input class="input" id="remote-server" type="url" placeholder="' + SERVER_EXAMPLE + '" required autocomplete="off" spellcheck="false"></label>' +
      '<label class="field" for="remote-token"><span class="field-label">设备凭据</span><input class="input" id="remote-token" type="password" required autocomplete="new-password" spellcheck="false" aria-describedby="remote-token-help"><span id="remote-token-help" class="st-foot">由服务器管理员提供。只用于这次连接，不保存到浏览器；彗心重启后需要重新输入。</span></label></div></section>' +
      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title" id="remote-sessions-title">共享范围</h2><span class="st-group-note" data-r-count></span></div><div class="remote-card">' +
      '<div class="segmented remote-mode" role="radiogroup" aria-labelledby="remote-sessions-title" data-r-mode data-glide="pill" data-glide-key="remote-mode">' +
      '<button type="button" role="radio" data-mode="all">全部任务</button><button type="button" role="radio" data-mode="selected">只共享选中的</button></div>' +
      '<p class="remote-copy" data-r-mode-copy></p>' +
      '<div class="remote-picker" data-r-picker hidden>' +
      '<div class="remote-picker-bar"><label class="remote-search">' + MH.icon('search') + '<input class="input" type="search" placeholder="搜索任务或项目" aria-label="搜索任务" data-r-search></label>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-remote="select-visible">全选</button>' +
      '<button class="btn btn-ghost btn-sm" type="button" data-remote="clear-selection">清空</button></div>' +
      '<div class="remote-session-list" role="group" aria-labelledby="remote-sessions-title" data-r-sessions></div></div>' +
      '</div><p class="st-foot">共享任务的对话、执行过程和待处理请求会上传到服务器，电脑关机时手机也能翻看。项目文件不会上传。修改后点「连接并共享」生效。</p></section>' +
      '<div class="remote-actions"><button class="btn btn-primary" type="submit" data-remote="connect">连接并共享</button><button class="btn btn-secondary" type="button" data-remote="disconnect" disabled>断开连接</button></div></form>' +
      '<section class="st-group"><div class="st-group-head"><h2 class="st-group-title">配对手机</h2></div><div class="remote-card">' +
      '<ol class="remote-steps"><li><span>在手机上安装并打开 <b>彗心随行</b></span></li><li><span>填写与电脑端相同的服务器地址 <code data-r-server-hint></code></span></li><li><span>输入下面生成的配对码</span></li></ol>' +
      '<div class="remote-pair" data-r-pair hidden><code class="remote-pair-code" data-r-code></code><span class="remote-pair-expiry" data-r-expiry></span><button class="btn btn-secondary btn-sm" type="button" data-remote="copy">' + MH.icon('copy') + '复制</button>' +
      '<p class="st-foot remote-pair-web">没装 App 也可以用手机浏览器打开 <span data-r-mobile-url></span></p></div>' +
      '<div class="remote-pair-row"><button class="btn btn-secondary" type="button" data-remote="pair" disabled>生成配对码</button><span class="st-foot" data-r-pair-note>先连接服务器，再生成配对码。</span></div></div></section>' +
      '<section class="st-group" data-r-apps-group><div class="st-group-head"><h2 class="st-group-title">已配对的手机</h2><span class="st-group-note" data-r-apps-count></span></div><div class="remote-card remote-apps" data-r-apps><p class="st-foot">连接服务器后显示。</p></div>' +
      '<p class="st-foot">断开连接不会让手机退出登录，手机仍能查看已同步的历史。不再使用的手机请在这里移除。</p></section></section>';
  }
  function mount(root) {
    let alive = true, busy = false, reading = false, statusUnavailable = false, version = 0, loaded = false, selectionEdited = false, status = null, pairing = null, selected = new Set();
    let mode = 'all', modeEdited = false, query = '', apps = null, appsBusy = new Set(), appsLoading = false, appsError = '', appsFor = '';
    let groupMap = new Map(), visibleIds = [];
    const controller = new AbortController(), $ = s => root.querySelector(s);
    const server = $('#remote-server'), token = $('#remote-token'), list = $('[data-r-sessions]'), search = $('[data-r-search]');
    const buttons = root.querySelectorAll('[data-remote]');
    const text = (selector, value) => { const el = $(selector); if (el.textContent !== value) el.textContent = value; };
    function revealToggle(el, show, animate) {
      if (!el) return;
      if (animate !== false && MH.motion && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(el, !show);
      else el.hidden = !show;
    }
    let mountedOnce = false;
    function error(text) { $('[data-r-error]').textContent = text; $('[data-r-error]').hidden = !text; }
    const v2 = () => !!status && Object.prototype.hasOwnProperty.call(status, 'shareMode');
    function shareableRows() { return (MH.model.sessions || []).filter(s => !s.archived); }
    function sessions() {
      const active = document.activeElement?.dataset?.remoteSession;
      const rows = MH.model.sessions || [];
      const existing = new Set(rows.map(s => s.id));
      selected = new Set([...selected].filter(id => existing.has(id)));
      const q = query.trim().toLowerCase();
      const visible = rows.filter(s => selected.has(s.id) || (!s.archived && (!q || (s.title || '').toLowerCase().includes(q) || (MH.model.projectLabel(s.project) || '').toLowerCase().includes(q))));
      const groups = new Map();
      visible.forEach(s => { const key = MH.model.projectLabel(s.project) || '未指定项目'; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(s); });
      const row = s => {
        const twin = MH.model.sessionDisambig(s, rows);
        const sub = [MH.engineName(s.engine || 'codex'), MH.model.sessionStatus(s).label, s.archived ? '已归档' : '', twin].filter(Boolean).join(' · ');
        return '<label class="remote-session"><input type="checkbox" data-remote-session="' + esc(s.id) + '"' + (selected.has(s.id) ? ' checked' : '') + '>' + MH.tile(s.engine || 'codex', 24) +
          '<span class="remote-session-text"><strong>' + esc(s.title || '新任务') + '</strong><small>' + esc(sub) + '</small></span>' +
          '<span class="remote-session-time">' + esc(MH.ago(s.lastActivityAt || s.updatedAt)) + '</span></label>';
      };
      const groupHead = (name, items) => {
        const n = items.filter(s => selected.has(s.id)).length;
        return '<div class="remote-session-group-head"><label class="remote-group-check"><input type="checkbox" data-remote-group="' + esc(name) + '"' + (n && n === items.length ? ' checked' : '') + (n && n < items.length ? ' data-mixed="1"' : '') +
          ' aria-label="选择「' + esc(name) + '」下的全部任务">' + MH.icon('folder') + '<span>' + esc(name) + '</span></label><span class="remote-session-group-n">' + (n ? n + ' / ' : '') + items.length + '</span></div>';
      };
      groupMap = groups; visibleIds = visible.map(s => s.id);
      list.innerHTML = !rows.length ? '<p class="st-foot remote-empty">还没有任务。先在工作台创建任务。</p>'
        : !visible.length ? '<p class="st-foot remote-empty">没有匹配「' + esc(query) + '」的任务。</p>'
        : [...groups].map(([name, items]) => '<div class="remote-session-group">' + groupHead(name, items) + items.map(row).join('') + '</div>').join('');
      list.querySelectorAll('[data-mixed]').forEach(i => { i.indeterminate = true; });
      if (active) [...list.querySelectorAll('input')].find(i => i.dataset.remoteSession === active)?.focus({ preventScroll: true });
      update();
    }
    /** 一组任务整体加入或移出；超过上限时只加到上限并说明 */
    function selectMany(ids, on) {
      selectionEdited = true; error('');
      if (!on) { ids.forEach(id => selected.delete(id)); sessions(); return; }
      let skipped = 0;
      ids.forEach(id => { if (selected.has(id)) return; if (selected.size >= MAX_SELECTED) { skipped++; return; } selected.add(id); });
      if (skipped) error('最多选 ' + MAX_SELECTED + ' 个任务，还有 ' + skipped + ' 个没选上。需要更多请改为共享全部任务。');
      sessions();
    }
    function renderApps() {
      const box = $('[data-r-apps]');
      const connected = status?.state === 'connected' && status?.online === true;
      $('[data-r-apps-group]').hidden = !!status && !v2();
      text('[data-r-apps-count]', apps && apps.length ? apps.length + ' 台' : '');
      let html;
      if (!connected && !apps) html = '<p class="st-foot">连接服务器后显示。</p>';
      else if (appsError && !apps) html = '<p class="st-foot">' + esc(appsError) + '</p>';
      else if (!apps) html = '<p class="st-foot">' + (appsLoading ? '正在读取…' : '连接服务器后显示。') + '</p>';
      else if (!apps.length) html = '<p class="st-foot">还没有手机配对。生成配对码后在手机上输入即可。</p>';
      else html = apps.map(a => '<div class="remote-app"><span class="remote-app-tile">' + MH.icon('phone') + '</span>' +
        '<span class="remote-app-text"><strong>' + esc(a.name || '未命名设备') + '</strong><small>' + esc((a.platform === 'ios' ? 'iOS' : a.platform === 'android' ? 'Android' : '手机') + ' · ' + (a.lastSeenAt ? '最近使用 ' + MH.ago(a.lastSeenAt) : '配对于 ' + MH.ago(a.createdAt))) + '</small></span>' +
        '<button class="btn btn-secondary btn-sm" type="button" data-remote-app="' + esc(a.id) + '"' + (appsBusy.has(a.id) || busy ? ' disabled' : '') + '>' + (appsBusy.has(a.id) ? '正在移除…' : '移除') + '</button></div>').join('');
      if (box.innerHTML !== html) box.innerHTML = html;
    }
    async function loadApps(force) {
      const connected = status?.state === 'connected' && status?.online === true;
      if (!alive || !v2() || !connected || appsLoading) return;
      const key = status.serverUrl || '';
      if (!force && appsFor === key && apps) return;
      appsLoading = true; renderApps();
      try {
        const result = await MH.api.get('/api/remote/apps', { signal: controller.signal });
        if (!alive) return;
        apps = Array.isArray(result?.apps) ? result.apps : []; appsFor = key; appsError = '';
      } catch (e) { if (alive && e.name !== 'AbortError') appsError = e?.status === 404 ? '服务器版本较旧，不支持查看已配对的手机。' : '暂时读不到已配对的手机，稍后会自动重试。'; }
      finally { appsLoading = false; if (alive) renderApps(); }
    }
    function removeApp(id) {
      const app = (apps || []).find(a => a.id === id);
      if (!app) return;
      MH.confirm({ title: '移除“' + (app.name || '这台手机') + '”？', desc: '这台手机会立即退出登录，看不到任何任务。之后需要重新配对才能使用。', ok: '移除', danger: true, onOk: async () => {
        appsBusy.add(id); renderApps();
        try { await MH.api.del('/api/remote/apps/' + encodeURIComponent(id)); if (!alive) return; apps = apps.filter(a => a.id !== id); MH.toast('已移除 ' + (app.name || '手机')); }
        catch (e) { if (alive) error(failure(e)); }
        finally { appsBusy.delete(id); if (alive) renderApps(); }
      } });
    }
    function update() {
      if (!alive) return;
      const connected = !statusUnavailable && status?.state === 'connected' && status?.online === true;
      text('[data-r-state]', busy ? '正在处理…' : statusUnavailable ? '连接状态待确认' : STATUS[status?.state] || '正在读取连接状态…');
      $('[data-r-tile]').className = 'remote-status-tile' + (connected ? ' is-ok' : status?.state === 'error' || statusUnavailable ? ' is-err' : status?.state === 'connecting' || busy ? ' is-busy' : '');
      const synced = status?.lastSyncAt && Number.isFinite(Date.parse(status.lastSyncAt));
      const shared = connected && v2() && Number.isInteger(status.sharedCount) ? '正在共享 ' + status.sharedCount + ' 个任务' + (status.truncated ? '（只取最近 200 个）' : '') + '。' : '';
      text('[data-r-detail]', shared + (synced ? '最近同步 ' + MH.ago(status.lastSyncAt) + '。' : '') + (statusUnavailable ? '无法读取当前连接，请刷新状态。' : knownErrors[status?.lastError] || (connected ? '' : status?.state === 'error' ? '连接未恢复。检查网络后重新输入设备凭据连接。' : '电脑需要保持开机，并运行彗心。')) || '电脑需保持开机，任务由这台电脑执行。');
      const supportsAll = !status || v2();
      if (!supportsAll && mode === 'all') mode = 'selected';
      const modeBar = $('[data-r-mode]');
      modeBar.hidden = !supportsAll;
      root.querySelectorAll('[data-mode]').forEach(b => { const on = b.dataset.mode === mode; b.setAttribute('aria-checked', String(on)); b.setAttribute('aria-pressed', String(on)); b.tabIndex = on ? 0 : -1; b.disabled = busy; });
      if (modeBar && !modeBar.hidden && MH.motion && typeof MH.motion.syncGliders === 'function') {
        MH.motion.syncGliders(modeBar, !mountedOnce ? { instant: true } : undefined);
      }
      revealToggle($('[data-r-picker]'), mode === 'selected', mountedOnce);
      const total = shareableRows().length;
      text('[data-r-mode-copy]', mode === 'all' ? '共享全部未归档任务（当前 ' + total + ' 个，最多同步最近 200 个），以后新建的任务也会自动共享。' : '只共享你勾选的任务，最多 ' + MAX_SELECTED + ' 个。');
      text('[data-r-count]', mode === 'all' ? '' : selected.size + ' / ' + MAX_SELECTED);
      buttons.forEach(b => { b.disabled = busy; });
      $('[data-remote="refresh"]').disabled = busy || reading;
      $('[data-remote="clear-selection"]').disabled = busy || !selected.size;
      $('[data-remote="select-visible"]').disabled = busy || !visibleIds.some(id => !selected.has(id)) || selected.size >= MAX_SELECTED;
      $('[data-remote="select-visible"]').textContent = query.trim() ? '全选结果' : '全选';
      $('[data-remote="disconnect"]').disabled = busy || !status || status.state === 'disconnected';
      $('[data-remote="pair"]').disabled = busy || !connected;
      $('[data-remote="connect"]').textContent = status?.state === 'error' ? '重新连接' : connected ? '应用并重新连接' : '连接并共享';
      server.disabled = token.disabled = search.disabled = busy;
      text('[data-r-server-hint]', status?.serverUrl || server.value.trim());
      list.querySelectorAll('input').forEach(i => { i.disabled = busy; });
      const remain = pairing ? Math.max(0, Math.ceil((Date.parse(pairing.expiresAt) - Date.now()) / 1000)) : 0;
      revealToggle($('[data-r-pair]'), Boolean(pairing), mountedOnce);
      text('[data-r-code]', remain ? pairing.code : pairing ? '已过期' : '');
      $('[data-r-code]').classList.toggle('is-expired', !!pairing && !remain);
      text('[data-r-expiry]', remain ? Math.floor(remain / 60) + ':' + String(remain % 60).padStart(2, '0') + ' 后失效 · 只能用一次' : '请重新生成');
      $('[data-remote="copy"]').disabled = busy || !remain || !connected;
      $('[data-remote="pair"]').textContent = pairing ? '重新生成' : '生成配对码';
      text('[data-r-pair-note]', pairing ? '' : connected ? '配对码 5 分钟内有效。手机不需要设备凭据。' : '先连接服务器，再生成配对码。');
      text('[data-r-mobile-url]', pairing?.mobileUrl || '');
      renderApps();
      mountedOnce = true;
    }
    async function refresh() {
      if (!alive || busy || reading) return;
      reading = true; const seq = version; update();
      try {
        const result = await MH.api.get('/api/remote/status', { signal: controller.signal });
        if (!alive || seq !== version) return;
        if (statusUnavailable) error('');
        statusUnavailable = false;
        status = result;
        if (!loaded) {
          loaded = true;
          if (!server.value && result.serverUrl) server.value = result.serverUrl;
          if (!selectionEdited) selected = new Set(result.sessionIds || []);
          if (!modeEdited) mode = !v2() ? 'selected' : result.shareMode === 'selected' && (result.sessionIds || []).length ? 'selected' : 'all';
          sessions();
        }
        if (!status.online) pairing = null;
        if (status.state !== 'connected') { apps = null; appsFor = ''; appsError = ''; }
      } catch (e) { if (alive && seq === version && e.name !== 'AbortError') { statusUnavailable = true; pairing = null; error(failure(e)); } }
      finally { reading = false; update(); loadApps(false); }
    }
    async function run(kind) {
      if (busy || !alive) return;
      let body = {}, failed = false;
      if (kind === 'connect') {
        if (!root.querySelector('form').reportValidity()) return;
        if (mode === 'selected' && (!selected.size || selected.size > MAX_SELECTED)) { error('请选择 1 至 ' + MAX_SELECTED + ' 个要共享的任务，或改为共享全部任务。'); (list.querySelector('input') || search).focus(); return; }
        body = { serverUrl: server.value.trim(), deviceToken: token.value, sessionIds: mode === 'all' ? [] : [...selected] };
        if (v2()) body.shareMode = mode;
        token.value = '';
      }
      if (kind !== 'pair') pairing = null;
      busy = true; version++; error(''); update();
      try {
        const result = await MH.api.post('/api/remote/' + (kind === 'pair' ? 'pairing' : kind), body, { signal: controller.signal });
        if (!alive) return;
        if (kind === 'pair') {
          if (typeof result?.code !== 'string' || !result.code || !Number.isFinite(Date.parse(result.expiresAt))) throw new Error('Invalid pairing response');
          pairing = result;
        } else { status = result; statusUnavailable = false; pairing = null; if (kind === 'disconnect') { apps = null; appsFor = ''; } }
      } catch (e) { failed = true; if (alive && e.name !== 'AbortError') error(failure(e)); }
      finally { body.deviceToken = ''; busy = false; update(); if (failed && kind !== 'pair') refresh(); else if (kind === 'connect') loadApps(true); }
    }
    function setMode(next) {
      if (mode === next || busy) return;
      const modeBar = $('[data-r-mode]');
      if (modeBar && MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(modeBar);
      mode = next; modeEdited = true; error(''); update();
      if (mode === 'selected') search.focus({ preventScroll: true });
    }
    async function click(e) {
      const appId = e.target.closest('[data-remote-app]')?.dataset.remoteApp;
      if (appId) { removeApp(appId); return; }
      const modeBtn = e.target.closest('[data-mode]');
      if (modeBtn) { setMode(modeBtn.dataset.mode); return; }
      const action = e.target.closest('[data-remote]')?.dataset.remote;
      if (!action || action === 'connect') return;
      if (action === 'refresh') { error(''); await refresh(); loadApps(true); }
      else if (action === 'clear-selection') { selected.clear(); selectionEdited = true; error(''); sessions(); }
      else if (action === 'select-visible') selectMany(visibleIds.filter(id => !MH.model.session(id)?.archived), true);
      else if (action === 'copy') {
        if (!pairing || Date.parse(pairing.expiresAt) <= Date.now() || !status?.online) return;
        const ok = await MH.stKit.copy('服务器：' + pairing.serverUrl + '\n配对码：' + pairing.code + (pairing.mobileUrl ? '\n浏览器访问：' + pairing.mobileUrl : ''));
        if (alive) MH.toast(ok ? '已复制服务器地址与配对码' : '复制失败，请手动填写配对码');
      } else await run(action);
    }
    function keydown(e) {
      if (e.target === search && e.key === 'Escape' && query) {
        e.preventDefault();
        search.value = '';
        query = '';
        sessions();
        return;
      }
      const btn = e.target.closest('[data-mode]');
      if (!btn || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      e.preventDefault();
      setMode(btn.dataset.mode === 'all' ? 'selected' : 'all');
      root.querySelector('[data-mode="' + mode + '"]').focus();
    }
    function change(e) {
      const group = e.target.dataset.remoteGroup;
      if (group != null) {
        const ids = (groupMap.get(group) || []).filter(s => !s.archived || selected.has(s.id)).map(s => s.id);
        const all = ids.length && ids.every(id => selected.has(id));
        selectMany(ids, !all);
        list.querySelector('[data-remote-group="' + CSS.escape(group) + '"]')?.focus({ preventScroll: true });
        return;
      }
      const id = e.target.dataset.remoteSession;
      if (!id) return;
      selectionEdited = true;
      if (e.target.checked && selected.size >= MAX_SELECTED) { e.target.checked = false; error('最多选 ' + MAX_SELECTED + ' 个任务。需要更多请改为共享全部任务。'); return; }
      error('');
      if (e.target.checked) selected.add(id); else selected.delete(id);
      sessions();
    }
    const input = e => { if (e.target === search) { query = search.value; sessions(); } };
    const submit = e => { e.preventDefault(); run('connect'); };
    root.addEventListener('click', click); root.addEventListener('change', change); root.addEventListener('input', input); root.addEventListener('keydown', keydown); root.querySelector('form').addEventListener('submit', submit);
    const off = MH.on('sessions', sessions), timer = setInterval(() => { update(); refresh(); }, 3000), countdown = setInterval(update, 1000), appsTimer = setInterval(() => loadApps(true), 30000);
    sessions(); refresh();
    return () => { alive = false; token.value = ''; pairing = null; selected.clear(); controller.abort(); clearInterval(timer); clearInterval(countdown); clearInterval(appsTimer); off(); root.removeEventListener('click', click); root.removeEventListener('change', change); root.removeEventListener('input', input); root.removeEventListener('keydown', keydown); root.querySelector('form').removeEventListener('submit', submit); };
  }
  MH.remoteSettings = { render, mount };
})();
