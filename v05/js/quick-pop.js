/* 标签栏左侧的「定时任务」「协作团队」小图标：点开是一个贴着按钮的小浮层（列表 + 新建 + 打开全部），不再占标签页 */
(function () {
  'use strict';
  const M = MH.model, esc = MH.esc;
  let pop = null, btn = null;
  const KINDS = {
    schedules: { title: '定时任务', icon: 'clock-repeat', href: '#/schedules', add: '#/schedules/new' },
    teams: { title: '协作团队', icon: 'users', href: '#/teams' }
  };
  // 定时任务与协作团队均已在左侧模块栏提供入口，标题栏不再重复放置第二个入口
  const kinds = () => [];
  MH.quickButtonsHtml = function () {
    const list = kinds();
    if (!list.length) return '';
    const r = (MH.state.route && MH.state.route.name) || '';
    return '<div class="ctab-quick">' + list.map((k) => '<button class="qbtn' + (r === k ? ' is-on' : '') + '" type="button" data-action="quick-pop" data-kind="' + k + '" data-tip="' + KINDS[k].title + '" aria-label="' + KINDS[k].title + '" aria-haspopup="dialog" aria-expanded="' + (!!pop && pop.dataset.kind === k) + '">' + MH.icon(KINDS[k].icon) + '</button>').join('') + '</div>';
  };
  function when(iso) {
    const t = Date.parse(iso || ''); if (!isFinite(t)) return '未排期';
    const d = new Date(t), now = new Date(), hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const day = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 864e5);
    return (day === 0 ? '今天 ' : day === 1 ? '明天 ' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + hm;
  }
  function body(kind) {
    let rows = '';
    if (kind === 'schedules') {
      const list = (M.schedules || []).slice().sort((a, b) => (Date.parse(a.nextRunAt || '') || 9e15) - (Date.parse(b.nextRunAt || '') || 9e15)).slice(0, 8);
      rows = list.map((s) => '<a class="qp-row" href="#/schedules/' + encodeURIComponent(s.id) + '"><span class="qp-dot' + (s.enabled ? ' is-on' : '') + '"></span><span class="qp-name">' + esc(s.name || '定时任务') + '</span><span class="qp-meta">' + (s.enabled ? esc(when(s.nextRunAt)) : '已停用') + '</span></a>').join('');
      if (!list.length) rows = '<div class="qp-empty">还没有定时任务</div>';
    } else {
      const list = M.teams().slice(0, 8);
      rows = list.map((t) => '<a class="qp-row" href="#/teams/' + encodeURIComponent(t.id) + '"><span class="qp-name">' + esc(t.name) + '</span><span class="qp-tiles">' + t.steps.slice(0, 5).map((s) => MH.tile(s.engine, 16)).join('') + '</span></a>').join('');
      if (!list.length) rows = '<div class="qp-empty">还没有协作团队</div>';
    }
    return '<div class="qp-head">' + MH.sym('mod-' + kind, 16, KINDS[kind].icon) + KINDS[kind].title + '</div><div class="qp-list">' + rows + '</div><div class="qp-foot">' +
      '<button class="qp-row qp-act" type="button" data-qp="new">' + MH.icon('plus') + '<span class="qp-name">新建</span></button>' +
      '<a class="qp-row qp-act" href="' + KINDS[kind].href + '">' + MH.icon('arrow-right') + '<span class="qp-name">打开全部</span></a></div>';
  }
  function placeQuick(el) {
    if (!pop || !el) return;
    const side = MH.placePopover(pop, el, { side: 'bottom', align: 'start', gap: 6, maxH: 420 }) || (pop.dataset && pop.dataset.side) || 'bottom';
    if (pop.style && typeof pop.style.setProperty === 'function') {
      const a = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      const left = parseFloat(pop.style.left);
      const mw = pop.offsetWidth || 300;
      let ox = '24px';
      if (a && Number.isFinite(left) && mw > 0) {
        const cx = (a.left || 0) + (a.width || 0) / 2;
        ox = Math.max(14, Math.min(Math.max(14, mw - 14), Math.round(cx - left))) + 'px';
      }
      pop.style.setProperty('--origin', ox + ' ' + (side === 'top' ? '100%' : '0%'));
      pop.style.setProperty('--pop-x', '0px');
      pop.style.setProperty('--pop-y', side === 'top' ? '10px' : '-10px');
    }
  }
  function close() {
    if (!pop) return; const p = pop; pop = null;
    if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.classList.remove('is-open'); btn = null; }
    const reduced = !!((MH.motion && MH.motion.reduced && MH.motion.reduced()) || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches));
    const ms = reduced ? 0 : 180;
    if (ms) {
      p.classList.remove('is-in');
      p.classList.add('is-out', 'is-leaving');
      p.style.pointerEvents = 'none';
      setTimeout(() => p.remove(), ms);
    } else p.remove();
    document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', key, true);
  }
  function outside(e) { if (pop && !pop.contains(e.target) && !(btn && btn.contains(e.target))) close(); }
  function key(e) { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); const b = btn; close(); if (b) b.focus(); } }
  function open(el) {
    const kind = el.dataset.kind; const same = pop && pop.dataset.kind === kind; close(); if (same) return;
    btn = el; btn.setAttribute('aria-expanded', 'true'); btn.classList.add('is-open');
    pop = document.createElement('div'); pop.className = 'qpop'; pop.dataset.kind = kind; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', KINDS[kind].title);
    pop.innerHTML = body(kind); document.body.appendChild(pop);
    placeQuick(el);
    requestAnimationFrame(() => pop && pop.classList.add('is-in'));
    pop.addEventListener('click', (e) => {
      const a = e.target.closest('a, [data-qp]'); if (!a) return;
      if (a.dataset.qp === 'new') { e.preventDefault(); close(); if (kind === 'teams' && MH.actions['tm-new']) { MH.go('#/teams'); setTimeout(() => MH.actions['tm-new'](a), 60); } else MH.go(KINDS[kind].add); return; }
      close();
    });
    setTimeout(() => { document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', key, true); }, 0);
    const first = pop.querySelector('.qp-row'); if (first) first.focus({ preventScroll: true });
    if (kind === 'schedules' && M.refreshSchedules) M.refreshSchedules().then(() => { if (pop && pop.dataset.kind === 'schedules') { pop.innerHTML = body('schedules'); placeQuick(el); } }).catch(() => {});
  }
  MH.actions['quick-pop'] = open;
  // 功能按钮放在标题栏左侧控制组（收起/后退/前进之后），不跟着标签栏
  function mount() {
    const nav = document.querySelector('.chrome-nav'); if (!nav) return;
    let host = nav.querySelector('.ctab-quick');
    const html = MH.quickButtonsHtml();
    if (!html) { if (host) host.remove(); return; }
    const tmp = document.createElement('div'); tmp.innerHTML = html;
    if (host) host.replaceWith(tmp.firstChild); else nav.appendChild(tmp.firstChild);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
  MH.on('spaces', () => { if (pop && pop.dataset.kind === 'teams' && !kinds().includes('teams')) close(); mount(); });
  MH.on('route', () => { close(); const r = (MH.state.route && MH.state.route.name) || ''; document.querySelectorAll('.qbtn').forEach((b) => b.classList.toggle('is-on', b.dataset.kind === r)); });
})();