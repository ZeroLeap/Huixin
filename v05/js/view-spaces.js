/* 彗心 v05 · 团队管理页（#/spaces）：所有团队的卡片。
   每张卡：团队色块、名字、协作方式、成员头像、工作文件夹、谁在忙 / 等你；「在侧栏显示」开关（只影响团队模式侧栏的团队列表，不删团队）、
   进入、设置、更多（上移 / 下移 / 删除团队）。隐藏的团队排在后面单独一组。数据只来自 MH.spaces。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const A = MH.actions;
  const SP = () => MH.spaces;
  let host = null, offs = [];

  function cardHtml(sp, hidden) {
    const S = SP(), mode = S.MODES[sp.mode] || S.MODES.mention, mems = sp.members || [];
    const cur = S.current(), on = !!(cur && cur.id === sp.id), act = S.spaceActivity(sp);
    const busy = mems.filter((m) => S.memberState(sp, m).key === 'work').length;
    const n = M.sessions.filter((s) => s.spaceId === sp.id && !s.archived).length;
    const folders = sp.folders || [];
    const stat = act.wait ? '<span class="spm-stat is-wait">' + act.wait + ' 个等你处理</span>' : busy ? '<span class="spm-stat is-run">' + busy + ' 位在忙</span>' : '<span class="spm-stat">' + (n ? n + ' 个对话' : '还没有对话') + '</span>';
    const faces = mems.slice(0, 6).map((m) => S.avatar(m, 22, S.memberState(sp, m).key)).join('') + (mems.length > 6 ? '<span class="spm-more">+' + (mems.length - 6) + '</span>' : '');
    return '<article class="spm-card' + (on ? ' is-on' : '') + (hidden ? ' is-hidden' : '') + '" data-id="' + esc(sp.id) + '" style="--tc:' + esc(sp.color) + '">' +
      '<div class="spm-top">' + S.teamGlyph(sp, 'is-lg') +
      '<div class="spm-id"><b>' + esc(sp.name) + (on ? '<span class="spm-here">当前</span>' : '') + '</b>' +
      '<span>' + MH.icon(mode.icon, 'ic-xs') + esc(mode.title) + ' · ' + mems.length + ' 位成员</span></div>' +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="spm-more" data-id="' + esc(sp.id) + '" aria-label="' + esc('更多：' + sp.name) + '" aria-haspopup="menu">' + MH.icon('more') + '</button></div>' +
      '<div class="spm-faces">' + (faces || '<span class="spm-none">还没有成员</span>') + '</div>' +
      '<div class="spm-meta">' + MH.icon('folder', 'ic-xs') + '<span>' + esc(folders.length ? folders.map((f) => S.folderLabel(f)).join('、') : '未设置工作文件夹') + '</span></div>' +
      '<div class="spm-foot">' + stat +
      '<label class="spm-show"><span>在侧栏显示</span><button class="switch" type="button" role="switch" aria-checked="' + !hidden + '" data-action="spm-show" data-id="' + esc(sp.id) + '" aria-label="' + esc('在侧栏团队列表显示「' + sp.name + '」') + '"' + (on ? ' disabled data-tip="当前所在的团队总会显示"' : '') + '></button></label></div>' +
      '<div class="spm-acts">' +
      (on ? '<a class="btn btn-tint btn-sm" href="#/home">' + MH.icon('compose', 'ic-sm') + '去团队首页</a>' : '<button class="btn btn-tint btn-sm" type="button" data-action="spm-enter" data-id="' + esc(sp.id) + '">' + MH.icon('arrow-right', 'ic-sm') + '进入团队</button>') +
      '<button class="btn btn-plain btn-sm" type="button" data-action="space-settings" data-id="' + esc(sp.id) + '">' + MH.icon('sliders', 'ic-sm') + '团队设置</button></div>' +
      '</article>';
  }

  function bodyHtml() {
    const S = SP();
    if (!S || !S.known()) return '<div class="spm-empty"><span class="spinner"></span></div>';
    if (!S.supported()) {
      return '<div class="mh-empty spm-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('users') + '</div><div class="mh-empty-title wk-none-title">团队空间暂未启用</div>' +
        '<div class="mh-empty-desc wk-none-desc">当前连接的本地服务暂未开启多成员团队空间，更新服务后即可在此创建和管理协作团队。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-plain btn-sm" type="button" data-action="space-unsupported">了解更多</button></div></div>';
    }
    const list = S.list();
    if (!list.length) {
      return '<div class="mh-empty spm-empty"><div class="mh-empty-ic" aria-hidden="true">' + MH.icon('users') + '</div><div class="mh-empty-title wk-none-title">还没有团队</div>' +
        '<div class="mh-empty-desc wk-none-desc">团队是几位智能体成员，共享工作文件夹和可用模型，\n支持自由群聊、点名回答或固定流程协作。</div>' +
        '<div class="mh-empty-actions"><button class="btn btn-primary btn-sm" type="button" data-action="space-new">' + MH.icon('plus') + '新建团队</button></div></div>';
    }
    const shown = list.filter((sp) => !S.isHidden(sp.id) || (S.current() && S.current().id === sp.id));
    const hidden = list.filter((sp) => !shown.includes(sp));
    return '<section class="spm-sec"><div class="spm-grid">' + shown.map((sp) => cardHtml(sp, false)).join('') +
      '<button class="spm-card is-add" type="button" data-action="space-new">' + MH.icon('plus') + '<span>新建团队</span></button></div></section>' +
      (hidden.length ? '<section class="spm-sec"><h2 class="spm-h">已从侧栏隐藏 <span>' + hidden.length + '</span></h2><p class="spm-hint">隐藏只是不在团队模式的侧栏列表里出现，团队、成员和对话都还在。打开「在侧栏显示」就能放回去。</p>' +
        '<div class="spm-grid">' + hidden.map((sp) => cardHtml(sp, true)).join('') + '</div></section>' : '');
  }

  function paint() {
    if (!host) return;
    const box = host.querySelector('[data-spm]');
    if (!box) return;
    const html = bodyHtml();
    if (box._h === html) return;
    const f = document.activeElement && box.contains(document.activeElement) ? [document.activeElement.dataset.action, document.activeElement.dataset.id] : null;
    box.innerHTML = html; box._h = html;
    if (f) { const n = box.querySelector('[data-action="' + f[0] + '"][data-id="' + CSS.escape(f[1] || '') + '"]'); if (n) n.focus({ preventScroll: true }); }
    const sub = host.querySelector('[data-spm-sub]');
    const S = SP();
    if (sub && S && S.supported()) { const n = S.list().length, h = S.list().filter((sp) => S.isHidden(sp.id)).length; sub.textContent = n ? n + ' 个团队' + (h ? '，' + h + ' 个已从侧栏隐藏' : '') : '新建第一个团队'; }
  }

  A['spm-show'] = (el) => {
    if (el.disabled) return;
    const id = el.dataset.id, show = el.getAttribute('aria-checked') !== 'true';
    SP().setHidden(id, !show);
    paint();
  };
  A['spm-enter'] = (el) => SP().enter(el.dataset.id);
  A['spm-more'] = (el, e) => { if (e) e.stopPropagation(); SP().teamMenu(el, el.dataset.id); };

  MH.views.spaces = {
    title: () => '团队管理',
    render: () => '<div class="page-scroll spm-page"><div class="page-wrap">' +
      '<header class="page-head">' + MH.sym('mod-teams', 32, 'users') +
      '<div class="page-head-main"><h1 class="page-h1">团队管理</h1><p class="page-sub" data-spm-sub>&nbsp;</p></div>' +
      '<div class="page-actions"><button class="btn btn-primary" type="button" data-action="space-new">' + MH.icon('plus') + '新建团队</button></div></header>' +
      '<div data-spm></div></div></div>',
    mount(el) {
      host = el;
      paint();
      offs = ['spaces', 'spaces:hidden', 'space:changed', 'sessions', 'seen'].map((e) => MH.on(e, paint));
    },
    unmount() { offs.forEach((f) => f()); offs = []; host = null; }
  };
})();
