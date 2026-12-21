/* 拖动调宽：左侧栏（200–420px）和演示页右侧面板；任务页审阅区的拖动在 panel.js。
   拖动时盖一层透明遮罩，iframe 抢不走指针，也不会选中文字；双击恢复默认；聚焦后方向键调整。宽度记在本机。 */
(function () {
  'use strict';
  const RAIL = 64, CENTER_MIN = 272;
  const SB = { key: 'mh-v05-sidebar-w', def: 304, min: 240, max: 440 };
  const root = document.documentElement;
  const read = (k) => { try { return +localStorage.getItem(k) || 0; } catch (e) { return 0; } };
  const write = (k, v) => { try { localStorage.setItem(k, String(v)); } catch (e) { /* 忽略 */ } };

  /** 拖动期间的遮罩：盖住整个窗口（包括 iframe），光标保持 col-resize */
  let resizing = false;
  MH.startResizeDrag = function (event, move, onEnd) {
    if (resizing || event.button !== 0 || event.isPrimary === false) return false;
    const handle = event.currentTarget;
    const id = event.pointerId;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    const shield = document.createElement('div');
    shield.className = 'drag-shield';
    if (handle.classList.contains('split-div-row')) shield.style.cursor = 'row-resize';
    function finish() {
      if (controller.signal.aborted) return;
      controller.abort();
      resizing = false;
      shield.remove();
      document.body.classList.remove('is-col-resizing');
      handle.classList.remove('is-dragging');
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
      onEnd();
    }
    function release(e) {
      if (e.pointerId === id) finish();
    }
    event.preventDefault();
    // If focus stays inside a split pane, only that frame receives window.blur.
    // Leave a focused composer alone when it belongs to this document.
    if (document.activeElement?.tagName === 'IFRAME') handle.focus({ preventScroll: true });
    if (!handle.isConnected) return false;
    handle.setPointerCapture(id);
    // A removed handle can send lostpointercapture to the document instead.
    window.addEventListener('lostpointercapture', release, options);
    window.addEventListener('pointercancel', release, options);
    window.addEventListener('pointerup', release, options);
    window.addEventListener('pointerdown', release, options);
    window.addEventListener('blur', finish, { signal: controller.signal });
    window.addEventListener('pagehide', finish, options);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) finish();
    }, options);
    window.addEventListener('pointermove', e => {
      if (e.pointerId !== id) return;
      if (!(e.buttons & 1) || !handle.isConnected) return finish();
      move(e);
    }, options);
    resizing = true;
    handle.classList.add('is-dragging');
    document.body.classList.add('is-col-resizing');
    document.body.appendChild(shield);
    return true;
  };
  /** 通用拖动：handle 上按下后，onMove(clientX) 返回新宽度；结束时 onEnd() */
  MH.bindColResize = function (handle, o) {
    handle.addEventListener('pointerdown', (e) => {
      if (MH.startResizeDrag(e, ev => o.onMove(ev.clientX), () => o.onEnd?.())) o.onStart?.();
    });
    handle.addEventListener('dblclick', () => o.onReset());
    handle.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); o.onKey(e.key === 'ArrowLeft' ? -16 : 16);
    });
  };

  /* ---------- 左侧栏 ---------- */
  function chromeUsed() {
    const railEl = document.getElementById('rail');
    const railW = (railEl && railEl.offsetWidth) || RAIL;
    const ws = document.getElementById('ws-strip');
    const stripW = ws && !ws.hidden && window.innerWidth > 960 ? (ws.offsetWidth || 52) : 0;
    const extW = MH.extensions && typeof MH.extensions.dockWidth === 'function' ? MH.extensions.dockWidth() : 0;
    return railW + stripW + extW;
  }
  function rightUsed() {
    const a = document.getElementById('app');
    if (!a || a.dataset.panel !== 'open' || a.dataset.panelMode !== 'dock') return 0;
    const cssW = parseFloat(a.style.getPropertyValue('--panel-w'));
    if (Number.isFinite(cssW) && cssW > 0) return cssW + 8;
    const p = document.querySelector('.panel'); return p ? p.getBoundingClientRect().width + 8 : 0;
  }
  function sbClamp(w, dragging) {
    const room = window.innerWidth - chromeUsed() - rightUsed() - CENTER_MIN - 16;
    const vpCap = (!dragging && window.innerWidth > 960 && window.innerWidth < 1360)
      ? Math.max(SB.min, Math.round(window.innerWidth * 0.23))
      : SB.max;
    return Math.round(Math.max(SB.min, Math.min(w, SB.max, vpCap, Math.max(SB.min, room))));
  }
  const savedSb = read(SB.key);
  let preferredSbW = (!savedSb || savedSb === 264) ? SB.def : savedSb;
  let sbW = preferredSbW;
  function applySb(w, save, dragging) {
    if (save) preferredSbW = Math.round(Math.max(SB.min, Math.min(w, SB.max)));
    const prev = sbW;
    sbW = sbClamp(w, dragging);
    root.style.setProperty('--sidebar-w', sbW + 'px');
    const h = document.querySelector('.sb-resizer'); if (h) h.setAttribute('aria-valuenow', sbW);
    if (save) write(SB.key, preferredSbW);
    if (prev !== sbW || save || dragging) MH.emit('sidebar');
  }
  function mountSb() {
    const sb = document.getElementById('sidebar');
    if (!sb || document.querySelector('.sb-resizer')) return;
    const h = document.createElement('div');
    h.className = 'sb-resizer col-resizer'; h.tabIndex = 0;
    h.setAttribute('role', 'separator'); h.setAttribute('aria-orientation', 'vertical'); h.setAttribute('aria-label', '调整侧栏宽度');
    h.setAttribute('aria-valuemin', SB.min); h.setAttribute('aria-valuemax', SB.max); h.setAttribute('aria-valuenow', sbW);
    h.dataset.tip = '拖动调整宽度，双击恢复';
    sb.after(h);
    MH.bindColResize(h, {
      onStart: () => root.classList.add('sb-dragging'),
      onMove: (x) => applySb(x - sb.getBoundingClientRect().left, false, true),
      onEnd: () => { root.classList.remove('sb-dragging'); preferredSbW = sbW; write(SB.key, preferredSbW); MH.emit('sidebar'); },
      onReset: () => applySb(SB.def, true, false),
      onKey: (d) => applySb(preferredSbW + d, true, true)
    });
  }
  applySb(preferredSbW, false, false);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountSb); else mountSb();
  let lastViewportW = window.innerWidth;
  function onViewportChange() {
    lastViewportW = window.innerWidth;
    applySb(preferredSbW, false, false);
  }
  window.addEventListener('resize', onViewportChange);
  if (typeof ResizeObserver === 'function') {
    const obsTarget = () => document.getElementById('app') || root;
    const bindRo = () => {
      const target = obsTarget();
      if (!target) return;
      new ResizeObserver(() => {
        if (window.innerWidth !== lastViewportW) onViewportChange();
      }).observe(target);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindRo); else bindRo();
  }
  MH.on('panel', () => setTimeout(() => applySb(preferredSbW, false, false), 0));
  MH.on('ws-strip', () => applySb(preferredSbW, false, false));

  /* ---------- 演示页右侧面板 ---------- */
  const DK = { key: 'mh-v05-demo-dock-w', def: 420, min: 320 };
  MH.demoDockResize = function (body) {
    const h = body.querySelector('.demo-dock-handle'); if (!h || h.dataset.bound) return; h.dataset.bound = '1';
    let w = read(DK.key) || DK.def;
    const clamp = (v) => { const r = body.getBoundingClientRect(); return Math.round(Math.max(DK.min, Math.min(v, Math.max(420, r.width - CENTER_MIN)))); };
    const apply = (v, save) => { w = clamp(v); body.style.setProperty('--dock-w', w + 'px'); h.setAttribute('aria-valuenow', w); if (save) write(DK.key, w); };
    apply(w, false);
    MH.bindColResize(h, {
      onStart: () => body.classList.add('is-dragging'),
      onMove: (x) => apply(body.getBoundingClientRect().right - x, false),
      onEnd: () => { body.classList.remove('is-dragging'); write(DK.key, w); },
      onReset: () => apply(DK.def, true),
      onKey: (d) => apply(w - d, true)
    });
    window.addEventListener('resize', () => apply(w, false));
  };
})();
