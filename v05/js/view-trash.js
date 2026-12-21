/* 回收站移动可恢复的会话内容；永久清理删除关联记录，保留项目源码。 */
(function () {
  const MH = window.MH, M = MH.model, esc = MH.esc;
  const ic = (name, cls = 'ic-sm') => (typeof MH.icon === 'function' ? MH.icon(name, cls) : '');
  let ctx = null;
  MH.views.trash = {
    title: () => '回收站',
    render: () => '<div class="page-scroll"><div class="trash-page">' +
      '<header class="trash-head trash-hero">' +
        '<div class="trash-hero-main"><span class="trash-mark" aria-hidden="true">' + ic('trash', 'ic-lg') + '</span><div><h1>回收站</h1>' +
        '<p class="trash-note">移入后可以随时恢复。彻底删除仅清除关联会话记录与确认归属的独占附件，项目源码目录始终保留。</p></div></div>' +
        '<button class="btn btn-secondary btn-sm" data-trash-action="reload">' + ic('refresh', 'ic-xs') + '刷新</button>' +
      '</header>' +
      '<div class="trash-error" data-trash-error role="alert" hidden></div><div class="trash-result" data-trash-result role="status"></div>' +
      '<section class="trash-card" aria-label="自动清理设置">' +
        '<div class="trash-card-head"><div><h2>自动清理策略</h2><p class="trash-note">默认关闭。启用后，到期将自动永久删除关联会话记录与独占附件，项目源码保留；旧版归档项目不参与自动清理。</p></div></div>' +
        '<form data-trash-settings><div class="trash-controls">' +
          '<label class="trash-toggle"><input type="checkbox" name="enabled" disabled><span class="trash-toggle-track" aria-hidden="true"></span><span class="trash-toggle-text">启用自动清理</span></label>' +
          '<label class="trash-days"><span>保留时长</span><input class="input" type="number" name="retentionDays" min="1" max="3650" value="30" required disabled><span>天</span></label>' +
          '<button class="btn btn-primary btn-sm" type="submit" disabled>保存设置</button>' +
        '</div></form>' +
      '</section>' +
      '<section class="trash-card" aria-label="移除的项目">' +
        '<div class="trash-head"><h2>移除的项目 <span class="trash-count tnum" data-trash-count>0</span></h2>' +
        '<div class="trash-list-acts">' +
          '<label class="trash-search" data-trash-search-wrap hidden>' + ic('search', 'ic-xs') + '<input class="input" type="search" data-trash-filter placeholder="筛选项目名或路径…" aria-label="筛选已移除的项目" autocomplete="off" spellcheck="false"></label>' +
          '<button class="btn btn-secondary btn-sm" data-trash-action="purge-all" disabled>' + ic('trash', 'ic-xs') + '清空回收站…</button>' +
        '</div></div>' +
        '<div data-trash-items role="status"><div class="trash-loading"><span class="spinner spinner-sm" aria-hidden="true"></span><span>正在读取回收站…</span></div></div>' +
      '</section></div></div>',
    mount(host) {
      const state = ctx = { host, alive: true, busy: false, items: [], settings: null, q: '' };
      const error = host.querySelector('[data-trash-error]'), result = host.querySelector('[data-trash-result]'), list = host.querySelector('[data-trash-items]'), countEl = host.querySelector('[data-trash-count]'), form = host.querySelector('[data-trash-settings]'), searchWrap = host.querySelector('[data-trash-search-wrap]'), filterInput = host.querySelector('[data-trash-filter]');
      const fail = (err) => {
        if (!state.alive) return;
        const raw = err && err.message ? String(err.message) : '';
        const friendly = !raw || /Cannot read properties|undefined|null/i.test(raw) ? '回收站服务暂时不可用或返回了空数据，请稍后刷新重试。' : raw;
        error.hidden = false;
        error.innerHTML = ic('alert-circle', 'ic-sm') + '<span>' + esc(friendly) + '</span>';
      };
      const render = () => {
        const q = String(state.q || '').trim().toLowerCase();
        const visible = q
          ? state.items.filter((project) => [project.label, project.path, project.trashedAt].some((v) => String(v || '').toLowerCase().includes(q)))
          : state.items;
        if (countEl) countEl.textContent = q && state.items.length ? visible.length + '/' + state.items.length : String(state.items.length);
        if (searchWrap) searchWrap.hidden = !state.items.length;
        list.innerHTML = visible.length
          ? visible.map((project) =>
              '<div class="trash-item" data-trash-project="' + esc(project.id) + '">' +
                '<span class="trash-item-ic" aria-hidden="true">' + ic('folder', 'ic-sm') + '</span>' +
                '<div class="trash-item-main">' +
                  '<strong>' + esc(project.label || MH.basename(project.path || '') || '未命名项目') + '</strong>' +
                  (project.path ? '<p class="trash-path">' + esc(project.path) + '</p>' : '') +
                  '<p class="trash-note">移入时间：' + esc(project.trashedAt || '未知') + '</p>' +
                  (project.trash && project.trash.blockedReason ? '<p class="trash-note is-warn">' + esc(project.trash.blockedReason) + '</p>' : '') +
                '</div>' +
                '<div class="trash-item-acts">' +
                  '<button class="btn btn-secondary" data-trash-action="restore" data-id="' + esc(project.id) + '">恢复</button>' +
                  '<button class="btn btn-secondary btn-danger" data-trash-action="purge" data-id="' + esc(project.id) + '">彻底删除…</button>' +
                '</div>' +
              '</div>'
            ).join('')
          : q && state.items.length
            ? '<div class="mh-empty is-compact trash-empty">' +
                '<div class="mh-empty-ic" aria-hidden="true">' + ic('search') + '</div>' +
                '<div class="mh-empty-title">没有匹配「' + esc(state.q.trim()) + '」的已移除项目</div>' +
                '<div class="mh-empty-desc">尝试换一个项目名称或路径关键字，或清除筛选查看全部。</div>' +
                '<div class="mh-empty-actions"><button class="btn btn-secondary btn-sm" type="button" data-trash-action="clear-filter">清除筛选</button></div>' +
              '</div>'
            : '<div class="mh-empty is-compact trash-empty">' +
                '<div class="mh-empty-ic" aria-hidden="true">' + ic('trash') + '</div>' +
                '<div class="mh-empty-title">回收站为空</div>' +
                '<div class="mh-empty-desc">从侧栏或项目管理移除的项目会暂时存放在这里，可随时无损恢复；源码目录永远不会自动删除。</div>' +
                '<div class="mh-empty-actions"><a class="btn btn-secondary btn-sm" href="#/settings/projects">' + ic('folder', 'ic-xs') + '前往项目管理</a></div>' +
              '</div>';
        host.querySelector('[data-trash-action="purge-all"]').disabled = !state.items.length;
      };
      const load = async () => {
        if (state.busy) return; state.busy = true;
        try {
          const data = (await M.projectTrash()) || {};
          if (!state.alive) return;
          const cfg = data.settings && typeof data.settings === 'object' ? data.settings : { enabled: false, retentionDays: 30 };
          state.items = Array.isArray(data.items) ? data.items : [];
          state.settings = cfg;
          error.hidden = true;
          render();
          form.elements.enabled.checked = !!cfg.enabled;
          form.elements.retentionDays.value = Number.isInteger(cfg.retentionDays) && cfg.retentionDays > 0 ? cfg.retentionDays : 30;
          for (const control of form.elements) control.disabled = false;
        }
        catch (err) {
          fail(err);
          if (state.alive) {
            list.innerHTML = '<div class="mh-empty is-compact trash-empty">' +
              '<div class="mh-empty-ic" aria-hidden="true">' + ic('alert-circle') + '</div>' +
              '<div class="mh-empty-title">未能读取回收站</div>' +
              '<div class="mh-empty-desc">请确认本地服务正常运行后，点击右上角刷新重试。</div>' +
            '</div>';
          }
        }
        finally { state.busy = false; }
      };
      const mutate = async (operation, message) => {
        if (state.busy) return; state.busy = true; error.hidden = true;
        try { const response = await operation(); if (!state.alive) return; result.textContent = message(response); }
        catch (err) { fail(err); }
        finally { state.busy = false; if (state.alive) await load(); }
      };
      if (filterInput) {
        filterInput.addEventListener('input', () => {
          state.q = filterInput.value;
          render();
        });
      }
      host.addEventListener('click', (e) => {
        const button = e.target.closest('[data-trash-action]'); if (!button || button.disabled || state.busy) return;
        const action = button.dataset.trashAction, id = button.dataset.id;
        if (action === 'reload') { error.hidden = true; load(); }
        else if (action === 'clear-filter') { state.q = ''; if (filterInput) { filterInput.value = ''; filterInput.focus(); } render(); }
        else if (action === 'restore') mutate(() => M.restoreTrashedProject(id), (response) => '项目已恢复。' + (response.refreshError || ''));
        else if (action === 'purge' || action === 'purge-all') {
          MH.confirm({ title: action === 'purge-all' ? '彻底删除回收站中的会话内容？' : '彻底删除关联会话内容？', danger: true, ok: '彻底删除',
            desc: '将永久删除关联的彗心与原生会话记录及已确认归属的独占附件，无法恢复。项目源码文件夹保留。运行中、等待交互或删除未确认时不会报告完成。',
            onOk: () => mutate(() => action === 'purge-all' ? M.emptyProjectTrash() : M.purgeTrashedProject(id), (response) => M.trashCleanupSummary(response)) });
        }
      });
      form.addEventListener('submit', (e) => {
        e.preventDefault(); if (state.busy || !state.settings) return;
        const days = Number(form.elements.retentionDays.value);
        if (!Number.isInteger(days) || days < 1 || days > 3650) { fail(new Error('保留天数应为 1 至 3650 的整数')); return; }
        const enabled = form.elements.enabled.checked;
        mutate(() => M.patchProjectTrashSettings({ enabled, retentionDays: days }), () => enabled ? '已启用自动清理，保留 ' + days + ' 天。' : '自动清理已关闭。');
      });
      load();
    },
    unmount() { if (ctx) ctx.alive = false; ctx = null; }
  };
})();
