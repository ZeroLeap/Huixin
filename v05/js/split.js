/* 分屏（稳定版）：绝对像素布局，预览与落子同一套 computeRects，禁用 transform/FLIP。
   右缘=同行加格（每行≤4）；底缘=该列内上下均分（stack，旁列通高）；中央=替换；总共≤8。比例持久化 v4。 */
(function () {
  'use strict';
  const COLORS = ['#0a84ff','#ff9f0a','#30d158','#bf5af2','#ff375f','#40c8e0','#ac8e68','#64d2ff'];
  const MAX_COL = 4, MAX_TOT = 8, MINW = 260, MINH = 200, GAP = 1;
  const KEY = 'mh-v05-split-v4', WS_KEY = 'mh-v05-split-ws-v1', KEYS_OLD = ['mh-v05-split','mh-v05-split-v2','mh-v05-split-v3'];
  const isStack = (c) => Array.isArray(c);
  const ALT = location.hostname === '127.0.0.1' ? 'localhost' : location.hostname === 'localhost' ? '127.0.0.1' : '';
  const altOrigin = ALT ? (location.protocol + '//' + ALT + (location.port ? ':' + location.port : '')) : '';
  const paneOrigin = origin => origin === location.origin || (altOrigin && origin === altOrigin);

  // Share only a short-lived typing signal. No draft text, pane state or
  // end-of-composition handshake is needed if a pane navigates or closes.
  function onComposerInput(signal) {
    let last = -Infinity;
    const notify = e => {
      if (!e.target?.matches?.('.cmp-input, .pw-chat-input, .cmp textarea') || !MH.typingActive?.()) return;
      const now = performance.now();
      if (now - last < 100) return;
      last = now;
      signal();
    };
    for (const type of ['input', 'compositionstart', 'compositionupdate']) document.addEventListener(type, notify, true);
  }
  const cleanValue = (v, depth) => {
    if (v == null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
    if ((depth || 0) > 4) return null;
    if (Array.isArray(v)) return v.map((x) => cleanValue(x, (depth || 0) + 1));
    if (typeof v === 'object') {
      if (typeof Node !== 'undefined' && v instanceof Node) return null;
      const out = {};
      Object.keys(v).forEach((k) => {
        const val = v[k];
        if (typeof val === 'function' || val === undefined) return;
        out[k] = cleanValue(val, (depth || 0) + 1);
      });
      return out;
    }
    return null;
  };

  const headMenu = (e) => {
    const h = e.target.closest && e.target.closest('.th-head');
    if (!h || e.target.closest('input, textarea, [contenteditable]')) return false;
    const b = h.querySelector('[data-action="th-more"]'); if (!b) return false;
    e.preventDefault(); b.click(); return true;
  };

  if (MH.embed) {
    const parentOrigin = location.ancestorOrigins?.[0] || location.origin;
    if (parent !== window && paneOrigin(parentOrigin)) {
      onComposerInput(() => parent.postMessage({ mhPane: 1, t: 'typing' }, parentOrigin));
    }
    const PANEL_ACTION_SEL = '[data-action="th-panel"], [data-action="msg-video-preview"], [data-action="th-open-file"], [data-action="th-open-file-snapshot"], [data-action="th-open-changes"], [data-action="th-revert"], [data-action="th-open-revert"], [data-action="th-open-browser"], [data-action="th-open-agent"], [data-action="th-open-agents"], [data-action="th-open-native-agent"]';
    const tell = (m) => { try { parent.postMessage(Object.assign({ mhPane: 1 }, m), (location.ancestorOrigins && location.ancestorOrigins[0]) || '*'); } catch (e) {} };
    const cur = () => { const m = /^#\/task\/([^/?]+)/.exec(location.hash); return m ? decodeURIComponent(m[1]) : null; };
    document.addEventListener('pointerdown', (e) => {
      if (e.target && e.target.closest && e.target.closest(PANEL_ACTION_SEL)) return;
      tell({ t: 'focus' });
    }, true);
    window.addEventListener('hashchange', () => {
      tell({ t: 'hash', hash: location.hash });
      setTimeout(() => pushBrowserControl(true), 40);
    });
    document.addEventListener('contextmenu', headMenu);

    let lastBcSig = '';
    const pushBrowserControl = (force) => {
      const sid = cur();
      if (!sid) return;
      const raw = MH.composer && typeof MH.composer.browserControl === 'function' ? MH.composer.browserControl(sid) : null;
      const ctrl = raw ? {
        engine: raw.engine || null,
        reason: raw.reason || '',
        sessionId: raw.sessionId || null,
        memberName: raw.memberName || '',
        selected: !!raw.selected,
        generation: raw.generation || null
      } : null;
      const sig = sid + '|' + JSON.stringify(ctrl);
      if (!force && sig === lastBcSig) return;
      lastBcSig = sig;
      tell({ t: 'browserControl', sid, control: ctrl });
    };

    const fwd = () => {
      if (MH.panel) {
        MH.panel.open = (sid, tab, opts) => tell({ t: 'dock', sid: sid || cur(), tab: tab || null, opts: cleanValue(opts) || null });
        MH.panel.toggle = (sid) => tell({ t: 'dock', sid: sid || cur(), toggle: 1 });
        MH.panel.openFile = (locator, options) => {
          tell({ t: 'openFile', sid: (options && options.panelSessionId) || cur(), locator: cleanValue(locator), options: cleanValue(options) });
          return true;
        };
        MH.panel.openAttachmentVideo = (video, options) => {
          const sid = cur();
          if (!sid || sid !== options?.panelSessionId || !options.messageId || parent === window || !paneOrigin(parentOrigin)) return false;
          parent.postMessage({ mhPane: 1, t: 'openAttachmentVideo', sid, mid: options.messageId, id: video.id }, parentOrigin);
          return true;
        };
        MH.panel.openChanges = (locator, options) => {
          tell({ t: 'openChanges', sid: (options && options.panelSessionId) || cur(), locator: cleanValue(locator), options: cleanValue(options) });
          return true;
        };
        MH.panel.revert = (ownerSid) => { tell({ t: 'revert', sid: cur(), owner: ownerSid || cur() }); };
        MH.panel.close = (opts) => { tell({ t: 'panelClose', opts: cleanValue(opts) || null }); };
      }
      if (MH.on) {
        MH.on('browser:activity', (data) => {
          if (data?.parentSessionId && data.parentSessionId === cur()) tell({ t: 'browserActivity', sid: cur(), data });
        });
        MH.on('ssh:panel', (d) => {
          if (!d || !d.binding) return;
          tell({ t: 'sshPanel', sid: d.sessionId || cur(), binding: cleanValue(d.binding), tab: d.tab || 'terminal' });
        });
        let bcTimer = 0, bcDeferred = false;
        const schedulePushBrowserControl = (urgent) => {
          if (!urgent && typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function') {
            if (!bcDeferred) {
              bcDeferred = true;
              MH.afterTyping(() => { bcDeferred = false; schedulePushBrowserControl(true); });
            }
            return;
          }
          if (bcTimer) return;
          bcTimer = setTimeout(() => { bcTimer = 0; pushBrowserControl(false); }, urgent ? 16 : 120);
        };
        ['compose:changed', 'browser:target', 'browser:closed', 'route', 'spaces', 'space:changed'].forEach((ev) => {
          MH.on(ev, () => schedulePushBrowserControl(true));
        });
        ['sessions', 'session'].forEach((ev) => {
          MH.on(ev, () => schedulePushBrowserControl(false));
        });
      }
      setTimeout(() => pushBrowserControl(true), 60);
      setTimeout(() => pushBrowserControl(true), 320);
    };

    window.addEventListener('message', (e) => {
      if (e.source !== parent) return;
      const d = e.data;
      if (!d || !d.mhHost) return;
      if (d.t === 'typing') {
        if (parent !== window && paneOrigin(e.origin)) MH.markTyping(440);
      } else if (d.t === 'requestBrowserControl') {
        pushBrowserControl(true);
      } else if (d.t === 'browserClosed' && d.data && MH.emit) {
        MH.emit('browser:closed', d.data);
        setTimeout(() => pushBrowserControl(true), 20);
      } else if (d.t === 'browserEnable' && d.reqId) {
        const sid = cur();
        const bc = sid && MH.composer && typeof MH.composer.browserControl === 'function' ? MH.composer.browserControl(sid) : null;
        if (!sid || sid !== d.sid || !d.browserSid || bc?.sessionId !== d.browserSid) {
          tell({ t: 'browserEnableResult', reqId: d.reqId, ok: false, error: '浏览器所属会话已变化，请重新选择成员' });
          pushBrowserControl(true);
          return;
        }
        if (!bc || typeof bc.enable !== 'function') {
          tell({ t: 'browserEnableResult', reqId: d.reqId, ok: false, error: (bc && bc.reason) || '当前分屏输入框未就绪，请重试' });
          return;
        }
        Promise.resolve(bc.enable(d.generation)).then(
          (result) => {
            tell({ t: 'browserEnableResult', reqId: d.reqId, ok: true, result: cleanValue(result) });
            setTimeout(() => pushBrowserControl(true), 20);
          },
          (err) => {
            tell({ t: 'browserEnableResult', reqId: d.reqId, ok: false, error: (err && err.message) || '无法连接智能体，请核对当前页面' });
            setTimeout(() => pushBrowserControl(true), 20);
          }
        );
      }
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fwd); else fwd();
    return;
  }

  /* rows[0][0] 永远是 null（主窗格 #view）；其余是 hash 字符串 */
  let st = { rows: [[null]], ratios: { rows: [1], cols: { '0': [1] } } };
  let focus = 0, stage, view, cells = [], handles = [], ph = null, drag = null;
  let dock = { pin: -1, show: -1 };
  /* 工具页（看板/设置等）占满主舞台时临时挂起分屏，关闭后按原布局恢复 */
  let paused = false;
  const wsKeyOf = (spaceId) => (spaceId ? 'team:' + String(spaceId) : 'personal');
  const currentSpaceId = () => (MH.state && MH.state.space) || null;
  let activeWsKey = wsKeyOf(currentSpaceId());
  const remoteControls = new Map();
  const pendingBrowserEnable = new Map();
  let browserEnableSeq = 0;

  function cloneRows(rows) {
    return (rows || [[null]]).map((r) => (Array.isArray(r) ? r.map((c) => (isStack(c) ? c.slice() : c)) : [null]));
  }
  function cloneRatios(ratios) {
    const cols = {}, stacks = {};
    Object.keys((ratios && ratios.cols) || {}).forEach((k) => { cols[k] = ratios.cols[k].slice(); });
    Object.keys((ratios && ratios.stacks) || {}).forEach((k) => { stacks[k] = ratios.stacks[k].slice(); });
    return { rows: ((ratios && ratios.rows) || [1]).slice(), cols, stacks };
  }
  function readWsMap() {
    try {
      const raw = localStorage.getItem(WS_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) { return {}; }
  }
  function writeWsMap(map) {
    try {
      const keys = Object.keys(map || {});
      if (keys.length > 40) keys.slice(0, keys.length - 40).forEach((k) => { delete map[k]; });
      localStorage.setItem(WS_KEY, JSON.stringify(map || {}));
    } catch (e) {}
  }
  function parseSavedLayout(s) {
    if (s && s.v === 4 && Array.isArray(s.rows) && s.rows.length) {
      let rows = s.rows.map((r) => (Array.isArray(r) ? r.slice(0, MAX_COL) : [null]));
      if (!rows[0] || !(rows[0][0] === null || (Array.isArray(rows[0][0]) && rows[0][0][0] === null))) rows = [[null]].concat(rows);
      if (Array.isArray(rows[0][0])) { if (rows[0][0][0] !== null) rows[0][0].unshift(null); }
      else rows[0][0] = null;
      const ok = s.ratios && Array.isArray(s.ratios.rows) && s.ratios.cols &&
        s.ratios.rows.length === rows.length &&
        rows.every((r, i) => Array.isArray(s.ratios.cols[String(i)]) && s.ratios.cols[String(i)].length === r.length && s.ratios.cols[String(i)].every((x) => +x > 0)) &&
        s.ratios.rows.every((x) => +x > 0);
      const ratios = ok
        ? { rows: s.ratios.rows.slice(), cols: Object.assign({}, s.ratios.cols), stacks: Object.assign({}, (s.ratios && s.ratios.stacks) || {}) }
        : equalRatios(rows);
      ensureLike(rows, ratios);
      return { rows, ratios };
    }
    return { rows: [[null]], ratios: equalRatios([[null]]) };
  }
  function wipeOld() { KEYS_OLD.forEach((k) => { try { localStorage.removeItem(k); } catch (e) {} }); }
  function load() {
    wipeOld();
    try {
      const wsMap = readWsMap();
      const wsSaved = wsMap[activeWsKey];
      if (wsSaved) {
        st = parseSavedLayout(wsSaved);
      } else {
        const raw = localStorage.getItem(KEY);
        const s = raw ? JSON.parse(raw) : null;
        st = parseSavedLayout(s);
      }
    } catch (e) { st = { rows: [[null]], ratios: equalRatios([[null]]) }; }
  }
  function save() {
    const snap = { v: 4, rows: cloneRows(st.rows), ratios: cloneRatios(st.ratios) };
    try { localStorage.setItem(KEY, JSON.stringify(snap)); } catch (e) {}
    const map = readWsMap();
    map[activeWsKey] = snap;
    writeWsMap(map);
  }
  function equalRatios(rows) {
    const cols = {}, stacks = {};
    rows.forEach((r, i) => {
      cols[String(i)] = r.map(() => 1);
      r.forEach((c, ci) => { if (isStack(c)) stacks[i + ':' + ci] = c.map(() => 1); });
    });
    return { rows: rows.map(() => 1), cols, stacks };
  }
  /** 窗格数变化或工作区变化：行高、列宽一律均分 */
  function sanitizeRows() {
    const keep = (h) => isPaneHash(h);
    st.rows = (st.rows || []).map((row) => row.map((cell) => {
      if (isStack(cell)) {
        const next = cell.filter(keep);
        if (!next.length) return null;
        return next.length === 1 ? next[0] : next;
      }
      return keep(cell) ? cell : null;
    }).filter((cell, ci) => !(cell == null && ci > 0))).filter((r) => r.length);
    if (!st.rows.length) st.rows = [[null]];
    ensureMainRoot();
    st.ratios = equalRatios(st.rows);
  }
  function rebalanceAll() { st.ratios = equalRatios(st.rows); }
  function ensureRatios() {
    if (!st.ratios || !Array.isArray(st.ratios.rows) || st.ratios.rows.length !== st.rows.length || st.ratios.rows.some((x) => !(+x > 0)))
      st.ratios.rows = st.rows.map(() => 1);
    if (!st.ratios.cols) st.ratios.cols = {};
    st.rows.forEach((r, i) => {
      const k = String(i), cur = st.ratios.cols[k];
      if (!Array.isArray(cur) || cur.length !== r.length || cur.some((x) => !(+x > 0))) st.ratios.cols[k] = r.map(() => 1);
    });
    ensureLike(st.rows, st.ratios);
  }

  load();
  { const q = new URLSearchParams(location.search).get('split');
    if (q === 'clear' || q === '') {
      st = { rows: [[null]], ratios: equalRatios([[null]]) };
      try { localStorage.removeItem(KEY); wipeOld(); } catch (e) {}
      if (q === 'clear') history.replaceState(null, '', location.pathname + (location.hash || '#/home'));
    } else if (q) {
      if (q.indexOf('|') >= 0) {
        st.rows = q.split('|').map((row, ri) => {
          const cells = row.split(',').filter(Boolean).slice(0, MAX_COL).map((x) => (x[0] === '#' ? x : '#/task/' + x));
          if (ri === 0) return [null].concat(cells).slice(0, MAX_COL);
          return cells;
        }).filter((r) => r.length);
        if (!st.rows.length) st.rows = [[null]];
        st.rows[0][0] = null;
      } else {
        const list = q.split(',').filter(Boolean).slice(0, MAX_TOT - 1).map((x) => (x[0] === '#' ? x : '#/task/' + x));
        st.rows = [[null]];
        list.forEach((h) => { const last = st.rows[st.rows.length - 1]; if (last.length < MAX_COL) last.push(h); else st.rows.push([h]); });
      }
      st.ratios = equalRatios(st.rows); save();
    }
  }

  const src = (h, i) => (ALT && i >= 3 ? altOrigin : '') + location.pathname + '?embed=1' + (h || '#/home');
  const norm = (h) => (MH.tabs.norm ? MH.tabs.norm(h) : h);
  const sidOf = (h) => { const m = /^#\/task\/([^/?]+)/.exec(h || ''); return m ? decodeURIComponent(m[1]) : null; };
  /** 分屏格子只允许主窗格哨兵 null 或任务 hash；home/看板等工具页不得进 rows */
  const isPaneHash = (h) => h == null || /^#\/task\//.test(String(h));
  const mainHash = () => (MH.tabs.current() && MH.tabs.current().hash) || location.hash;
  const titleOf = (h) => { if (h == null) h = mainHash(); const id = sidOf(h), s = id && MH.model && MH.model.session(id); return s ? (s.title || '新任务') : String(h || '').replace(/^#\//, ''); };
  const isOn = () => !!stage && stage.classList.contains('is-split');
  function notifyPeerPanes(sender) {
    if (!isOn()) return;
    for (const cell of cells) {
      const frame = cell?.querySelector('iframe');
      if (!frame?.contentWindow || frame.contentWindow === sender) continue;
      const origin = new URL(frame.src, location.href).origin;
      if (paneOrigin(origin)) frame.contentWindow.postMessage({ mhHost: 1, t: 'typing' }, origin);
    }
  }
  onComposerInput(() => notifyPeerPanes(window));
  const walkLeaves = (fn) => {
    let i = 0;
    st.rows.forEach((row, ri) => {
      row.forEach((cell, ci) => {
        if (isStack(cell)) cell.forEach((leaf, si) => { fn(leaf, i++, { ri, ci, si }); });
        else fn(cell, i++, { ri, ci, si: -1 });
      });
    });
  };
  const flat = () => { const a = []; walkLeaves((leaf) => a.push(leaf)); return a; };
  const count = () => flat().length;
  const indexOf = (ri, ci, si) => {
    let found = -1;
    walkLeaves((leaf, idx, pos) => {
      if (found >= 0) return;
      if (pos.ri !== ri || pos.ci !== ci) return;
      if (si == null || si < 0) { if (pos.si < 0 || pos.si === 0) found = idx; }
      else if (pos.si === si) found = idx;
    });
    return found;
  };
  const posOf = (i) => { let found = null; walkLeaves((leaf, idx, pos) => { if (idx === i) found = pos; }); return found; };
  const hashAt = (i) => {
    const p = posOf(i); if (!p) return null;
    const cell = st.rows[p.ri][p.ci];
    return p.si >= 0 ? cell[p.si] : cell;
  };
  const setLeaf = (p, h) => {
    if (!p) return;
    if (p.si >= 0) st.rows[p.ri][p.ci][p.si] = h;
    else st.rows[p.ri][p.ci] = h;
  };
  const ensureMainRoot = () => {
    if (!st.rows.length) st.rows = [[null]];
    const c = st.rows[0][0];
    if (isStack(c)) { if (c[0] !== null) c.unshift(null); }
    else st.rows[0][0] = null;
  };
  sanitizeRows();
  const area = () => {
    const r = stage.getBoundingClientRect();
    return { w: stage.clientWidth || r.width, h: stage.clientHeight || r.height, left: r.left, top: r.top };
  };
  const colCap = () => Math.min(MAX_COL, Math.max(1, Math.floor((area().w + GAP) / (MINW + GAP))));
  const capacity = () => {
    const a = area(), c = colCap(), r = Math.max(1, Math.floor((a.h + GAP) / (MINH + GAP)));
    return Math.min(MAX_TOT, c * r);
  };

  /** 纯函数：根据 rows/ratios 算每个格子的像素矩形（相对 stage 左上） */
  function computeRects(rows, ratios, W, H) {
    ensureLike(rows, ratios);
    const rr = ratios.rows, rsum = rr.reduce((a, b) => a + b, 0) || 1;
    const rowGap = GAP * Math.max(0, rows.length - 1);
    const usableH = Math.max(0, H - rowGap);
    const stacks = ratios.stacks || {};
    const out = [];
    let y = 0;
    rows.forEach((row, ri) => {
      const rh = usableH * (rr[ri] / rsum);
      const cr = ratios.cols[String(ri)] || row.map(() => 1);
      const csum = cr.reduce((a, b) => a + b, 0) || 1;
      const colGap = GAP * Math.max(0, row.length - 1);
      const usableW = Math.max(0, W - colGap);
      let x = 0;
      row.forEach((item, ci) => {
        const cw = usableW * (cr[ci] / csum);
        if (isStack(item)) {
          const sk = ri + ':' + ci;
          const sr = (stacks[sk] && stacks[sk].length === item.length) ? stacks[sk] : item.map(() => 1);
          const ssum = sr.reduce((a, b) => a + b, 0) || 1;
          const stackGap = GAP * Math.max(0, item.length - 1);
          const usableSH = Math.max(0, rh - stackGap);
          let sy = y;
          const stackEnd = y + rh;
          item.forEach((leaf, si) => {
            const isLast = si === item.length - 1;
            const sh = isLast
              ? Math.max(0, stackEnd - sy)
              : Math.round(usableSH * (sr[si] / ssum));
            out.push({ ri, ci, si, item: leaf, left: Math.round(x), top: Math.round(sy), width: Math.round(cw), height: Math.round(sh) });
            if (!isLast) sy += Math.round(sh) + GAP;
          });
        } else {
          out.push({ ri, ci, si: -1, item, left: Math.round(x), top: Math.round(y), width: Math.round(cw), height: Math.round(rh) });
        }
        x += cw + GAP;
      });
      y += rh + GAP;
    });
    return out;
  }
  function ensureLike(rows, ratios) {
    if (!Array.isArray(ratios.rows) || ratios.rows.length !== rows.length) ratios.rows = rows.map(() => 1);
    if (!ratios.cols) ratios.cols = {};
    rows.forEach((r, i) => {
      const k = String(i);
      if (!Array.isArray(ratios.cols[k]) || ratios.cols[k].length !== r.length) ratios.cols[k] = r.map(() => 1);
    });
    const live = {};
    rows.forEach((row, ri) => {
      row.forEach((cell, ci) => {
        if (!isStack(cell)) return;
        const k = ri + ':' + ci;
        const cur = ratios.stacks && ratios.stacks[k];
        live[k] = (Array.isArray(cur) && cur.length === cell.length && cur.every((x) => +x > 0))
          ? cur.slice() : cell.map(() => 1);
      });
    });
    ratios.stacks = live;
  }


  function clearInline(el) {
    if (!el || !el.style) return;
    el.style.transform = '';
    el.style.transition = '';
    el.style.transformOrigin = '';
    el.style.left = el.style.top = el.style.width = el.style.height = '';
    el.style.minWidth = el.style.minHeight = el.style.maxWidth = el.style.maxHeight = '';
    el.style.right = el.style.bottom = '';
    el.style.position = '';
    el.style.gridColumn = el.style.gridRow = el.style.flex = '';
  }

  function applyRect(el, r, colorIdx) {
    if (!el) return;
    el.style.transform = 'none';
    el.style.transition = 'none';
    el.style.position = 'absolute';
    el.style.left = r.left + 'px';
    el.style.top = r.top + 'px';
    el.style.width = r.width + 'px';
    el.style.height = r.height + 'px';
    el.style.minWidth = r.width + 'px';
    el.style.minHeight = r.height + 'px';
    el.style.maxWidth = r.width + 'px';
    el.style.maxHeight = r.height + 'px';
    el.style.right = el.style.bottom = 'auto';
    el.style.margin = '0';
    el.style.flex = 'none';
    el.style.boxSizing = 'border-box';
    if (colorIdx != null) el.style.setProperty('--pane-c', COLORS[colorIdx % COLORS.length]);
  }

  function makePane(hash, idx) {
    const p = document.createElement('div');
    p.className = 'split-pane';
    p.innerHTML = '<button class="split-pane-dock" type="button" aria-label="右侧面板" data-tip="右侧面板（产物、变更、浏览器、计划）">' + MH.icon('panel-right') + '</button>' +
      '<button class="split-x" type="button" aria-label="关闭此分屏" data-tip="关闭此分屏">' + MH.icon('x') + '</button><iframe title="分屏窗格"></iframe>';
    const f = p.querySelector('iframe');
    f.dataset.hash = hash; f.src = src(hash, idx);
    p.querySelector('.split-x').addEventListener('click', () => {
      const i = cells.indexOf(p) + 1; if (i > 0) closePane(i);
    });
    p.querySelector('.split-pane-dock').addEventListener('click', (e) => {
      e.stopPropagation();
      const i = cells.indexOf(p) + 1;
      if (i > 0) requestDock(i, sidOf(f.dataset.hash || hash), null, true);
    });
    stage.appendChild(p);
    return p;
  }

  function reconcile() {
    const hashes = flat().slice(1);
    const pool = cells.slice(), next = [];
    hashes.forEach((h) => {
      const k = pool.findIndex((p) => {
        const f = p.querySelector('iframe');
        return f && f.dataset.hash === h;
      });
      next.push(k >= 0 ? pool.splice(k, 1)[0] : null);
    });
    for (let i = 0; i < next.length; i++) {
      if (!next[i]) {
        const p = pool.shift();
        if (p) {
          const f = p.querySelector('iframe');
          /* 只有 hash 真变了才改 src；同 hash 赋值也会让 Chromium 重载 */
          if (f.dataset.hash !== hashes[i]) {
            f.dataset.hash = hashes[i];
            f.src = src(hashes[i], i + 1);
          }
          next[i] = p;
        } else next[i] = makePane(hashes[i], i + 1);
      }
      next[i].dataset.pane = String(i + 1);
    }
    pool.forEach((p) => {
      const win = p && p.querySelector && p.querySelector('iframe') && p.querySelector('iframe').contentWindow;
      if (win) {
        remoteControls.forEach((entry, sid) => { if (entry.frameWin === win) remoteControls.delete(sid); });
      }
      p.remove();
    });
    /* 绝对定位下 DOM 顺序不影响布局。对已在 stage 里的窗格再 appendChild
       会触发 Chromium 卸载/重载 iframe，右栏开关时分屏就会整面白一下。 */
    next.forEach((p) => { if (p && p.parentNode !== stage) stage.appendChild(p); });
    cells = next;
  }

  function elForItem(item, gi) {
    if (item === '__ph__') return ph;
    if (item == null) return view;
    if (gi > 0 && cells[gi - 1]) return cells[gi - 1];
    const idx = flat().indexOf(item);
    return idx > 0 ? cells[idx - 1] : null;
  }

  /** 把 rows 画到 stage：绝对定位，无 transform */
  function paintLayout(rows, ratios) {
    ensureRatios();
    const a = area();
    const R = ratios || st.ratios;
    const rects = computeRects(rows, R, a.w, a.h);
    let gi = 0;
    rects.forEach((rc) => {
      const el = elForItem(rc.item, gi);
      if (el) {
        applyRect(el, rc, gi);
        el.dataset.pane = String(gi);
      }
      gi++;
    });
    return rects;
  }

  function buildHandles(rects, reposition = false) {
    // During a drag the pane topology is fixed. Keep the captured handle in the DOM.
    const existing = reposition ? handles : [];
    if (!reposition) handles.forEach((h) => h.remove());
    handles = [];
    if (!isOn()) return;
    const a = area();
    for (let ri = 0; ri < st.rows.length - 1; ri++) {
      if (!aboveOk(ri, rects)) continue;
      const top = rects.filter((r) => r.ri === ri).reduce((m, r) => Math.max(m, r.top + r.height), 0);
      const h = existing[handles.length] || mkHandle('row', ri, null);
      h.style.left = '0'; h.style.width = a.w + 'px';
      h.style.top = top + 'px'; h.style.height = GAP + 'px';
      handles.push(h);
    }
    st.rows.forEach((row, ri) => {
      if (row.length < 2) return;
      for (let ci = 0; ci < row.length - 1; ci++) {
        const group = rects.filter((r) => r.ri === ri && r.ci === ci);
        if (!group.length) continue;
        const top = Math.min.apply(null, group.map((r) => r.top));
        const bot = Math.max.apply(null, group.map((r) => r.top + r.height));
        const h = existing[handles.length] || mkHandle('col', ci, ri);
        h.style.left = (group[0].left + group[0].width) + 'px';
        h.style.top = top + 'px';
        h.style.width = GAP + 'px';
        h.style.height = (bot - top) + 'px';
        handles.push(h);
      }
    });
    st.rows.forEach((row, ri) => {
      row.forEach((cell, ci) => {
        if (!isStack(cell) || cell.length < 2) return;
        for (let si = 0; si < cell.length - 1; si++) {
          const top = rects.find((r) => r.ri === ri && r.ci === ci && r.si === si);
          if (!top) continue;
          const h = existing[handles.length] || mkHandle('stack', si, ri, ci);
          h.style.left = top.left + 'px';
          h.style.top = (top.top + top.height) + 'px';
          h.style.width = top.width + 'px';
          h.style.height = GAP + 'px';
          handles.push(h);
        }
      });
    });
  }
  function aboveOk(ri, rects) { return rects.some((r) => r.ri === ri); }

  function mkHandle(dir, k, ri, stackCi) {
    const h = document.createElement('div');
    h.className = 'split-div split-div-' + (dir === 'stack' ? 'row' : dir); h.tabIndex = 0;
    h.setAttribute('role', 'separator');
    h.setAttribute('aria-orientation', dir === 'col' ? 'vertical' : 'horizontal');
    h.dataset.tip = '拖动调整，双击均分';
    stage.appendChild(h);
    const list = () => {
      if (dir === 'col') return st.ratios.cols[String(ri)];
      if (dir === 'stack') return (st.ratios.stacks || {})[ri + ':' + stackCi];
      return st.ratios.rows;
    };
    const minPx = dir === 'col' ? MINW : MINH;
    const apply = (pos) => {
      const a = list(); if (!a || a.length < 2) return;
      const ar = area();
      const rects = computeRects(st.rows, st.ratios, ar.w, ar.h);
      if (dir === 'col') {
        const leftG = rects.filter((r) => r.ri === ri && r.ci === k);
        const rightG = rects.filter((r) => r.ri === ri && r.ci === k + 1);
        if (!leftG.length || !rightG.length) return;
        const leftCell = leftG[0], rightCell = rightG[0];
        const pair = leftCell.width + rightCell.width;
        let first = Math.max(minPx, Math.min(pair - minPx, pos - leftCell.left));
        const s2 = a[k] + a[k + 1];
        a[k] = s2 * (first / pair); a[k + 1] = s2 - a[k];
      } else if (dir === 'stack') {
        const top = rects.find((r) => r.ri === ri && r.ci === stackCi && r.si === k);
        const bot = rects.find((r) => r.ri === ri && r.ci === stackCi && r.si === k + 1);
        if (!top || !bot) return;
        const pair = top.height + bot.height;
        let first = Math.max(minPx, Math.min(pair - minPx, pos - top.top));
        const s2 = a[k] + a[k + 1];
        a[k] = s2 * (first / pair); a[k + 1] = s2 - a[k];
      } else {
        const topRow = rects.filter((r) => r.ri === k);
        const botRow = rects.filter((r) => r.ri === k + 1);
        if (!topRow.length || !botRow.length) return;
        const top0 = topRow[0].top, pair = topRow[0].height + botRow[0].height;
        let first = Math.max(minPx, Math.min(pair - minPx, pos - top0));
        const s2 = a[k] + a[k + 1];
        a[k] = s2 * (first / pair); a[k + 1] = s2 - a[k];
      }
      const r2 = paintLayout(st.rows, st.ratios);
      buildHandles(r2, true);
    };
    h.addEventListener('pointerdown', (e) => {
      const sr = stage.getBoundingClientRect();
      const move = (ev) => apply(dir === 'col' ? ev.clientX - sr.left : ev.clientY - sr.top);
      const up = () => {
        stage.classList.remove('is-resizing');
        save();
      };
      if (MH.startResizeDrag(e, move, up)) stage.classList.add('is-resizing');
    });
    h.addEventListener('dblclick', () => {
      const a = list(); if (!a || a.length < 2) return;
      const m = (a[k] + a[k + 1]) / 2; a[k] = a[k + 1] = m; save(); render();
    });
    return h;
  }

  function trimToCapacity() {
    while (count() > capacity()) {
      const last = st.rows[st.rows.length - 1];
      if (last.length > 1) last.pop();
      else if (st.rows.length > 1) st.rows.pop();
      else break;
    }
    let guard = 0;
    while (guard++ < 20) {
      let moved = false;
      for (let ri = 0; ri < st.rows.length; ri++) {
        while (st.rows[ri].length > colCap()) {
          const x = st.rows[ri].pop();
          if (!st.rows[ri + 1]) st.rows.push([]);
          st.rows[ri + 1].unshift(x); moved = true;
        }
      }
      if (!moved) break;
    }
    ensureMainRoot();
    ensureRatios();
  }

  function render(opts) {
    if (!stage) return;
    const o = opts || {};
    /* 仅在显式要求时裁切（加窗格前）；dock/侧栏缩放不改行列结构 */
    if (o.trim) trimToCapacity();
    if (o.rebalance) rebalanceAll();
    reconcile();
    const on = count() > 1 && !paused;
    stage.classList.toggle('is-split', on);
    document.documentElement.classList.toggle('is-splitting', on);
    document.documentElement.classList.toggle('is-split-paused', !!paused && count() > 1);
    handles.forEach((h) => h.remove()); handles = [];
    if (ph) { ph.remove(); ph = null; }
    if (!on) {
      clearInline(view);
      cells.forEach((p) => {
        clearInline(p);
        if (p) p.style.display = paused ? 'none' : '';
      });
      stage.classList.remove('is-previewing');
      if (!paused) {
        if (focus) focus = 0;
        dock = { pin: -1, show: -1 };
      }
      mark(); dockUi(); return;
    }
    cells.forEach((p) => { if (p) p.style.display = ''; });
    const rects = paintLayout(st.rows, st.ratios);
    buildHandles(rects);
    if (focus >= count()) focus = 0;
    if (dock.pin >= count()) dock.pin = -1;
    mark(); dockUi();
  }


  function postToFrame(frameWin, msg) {
    if (!frameWin) return false;
    try { frameWin.postMessage(Object.assign({ mhHost: 1 }, msg), '*'); return true; } catch (e) { return false; }
  }
  function requestPaneBrowserControl(paneIndex) {
    if (paneIndex <= 0) return;
    const p = cells[paneIndex - 1];
    const win = p && p.querySelector && p.querySelector('iframe') && p.querySelector('iframe').contentWindow;
    if (win) postToFrame(win, { t: 'requestBrowserControl' });
  }
  function requestRemoteBrowserEnable(frameWin, sid, browserSid, generation) {
    return new Promise((resolve, reject) => {
      const reqId = 'br-' + (++browserEnableSeq) + '-' + Date.now();
      const timer = setTimeout(() => {
        if (!pendingBrowserEnable.has(reqId)) return;
        pendingBrowserEnable.delete(reqId);
        reject(new Error('浏览器连接超时，请核对当前页面后重试'));
      }, 25000);
      pendingBrowserEnable.set(reqId, { resolve, reject, timer, frameWin, sid, browserSid });
      if (!postToFrame(frameWin, { t: 'browserEnable', reqId, sid, browserSid, generation })) {
        clearTimeout(timer);
        pendingBrowserEnable.delete(reqId);
        reject(new Error('无法与分屏窗口通信，请重新聚焦分屏后再试'));
      }
    });
  }
  function remoteBrowserControl(sid) {
    if (!sid) return null;
    const entry = remoteControls.get(sid);
    if (!entry || !entry.control) return null;
    const alive = cells.some((p, idx) => {
      const f = p && p.querySelector && p.querySelector('iframe');
      return f && f.contentWindow === entry.frameWin && sidOf(hashAt(idx + 1)) === sid;
    });
    if (!alive) { remoteControls.delete(sid); return null; }
    return Object.assign({}, entry.control, {
      enable: (generation) => requestRemoteBrowserEnable(entry.frameWin, sid, entry.control.sessionId, generation)
    });
  }
  function pruneRowsForWorkspace(spaceId, targetMainHash) {
    const modelReady = !!(MH.model && MH.model.ready && Array.isArray(MH.model.sessions) && MH.model.sessions.length);
    const spacesReady = !!(MH.spaces && MH.spaces.known && MH.spaces.known() && MH.spaces.supported && MH.spaces.supported() && typeof MH.spaces.sessionSpaceId === 'function');
    const seen = new Set();
    if (targetMainHash && /^#\/task\//.test(String(targetMainHash))) seen.add(norm(targetMainHash));
    const keep = (h) => {
      if (h == null) return true;
      if (!isPaneHash(h)) return false;
      const nh = norm(h);
      if (seen.has(nh)) return false;
      if (modelReady) {
        const id = sidOf(h);
        const s = id && MH.model.session(id);
        if (!s || s.archived) return false;
        if (spacesReady) {
          const owner = s.parentSessionId ? MH.model.session(s.parentSessionId) : s;
          const spId = owner ? MH.spaces.sessionSpaceId(owner) : null;
          if ((spId || null) !== (spaceId || null)) return false;
        }
      }
      seen.add(nh);
      return true;
    };
    const before = JSON.stringify(st.rows);
    st.rows = (st.rows || []).map((row) => row.map((cell) => {
      if (isStack(cell)) {
        const next = cell.filter(keep);
        if (!next.length) return null;
        return next.length === 1 ? next[0] : next;
      }
      return keep(cell) ? cell : null;
    }).filter((cell, ci) => !(cell == null && ci > 0))).filter((r) => r.length);
    if (!st.rows.length) st.rows = [[null]];
    ensureMainRoot();
    const changed = JSON.stringify(st.rows) !== before;
    if (changed) st.ratios = equalRatios(st.rows);
    else ensureRatios();
    return changed;
  }
  function switchWorkspace(prevSpaceId, nextSpaceId, targetMainHash) {
    const prevKey = wsKeyOf(prevSpaceId);
    const nextKey = wsKeyOf(nextSpaceId);
    if (prevKey === nextKey && activeWsKey === nextKey) return;
    const map = readWsMap();
    map[activeWsKey || prevKey] = { v: 4, rows: cloneRows(st.rows), ratios: cloneRatios(st.ratios) };
    writeWsMap(map);
    activeWsKey = nextKey;
    st = parseSavedLayout(map[nextKey]);
    pruneRowsForWorkspace(nextSpaceId || null, targetMainHash || null);
    focus = 0;
    dock = { pin: -1, show: -1 };
    paused = !!(targetMainHash && !/^#\/task\//.test(String(targetMainHash)));
    remoteControls.clear();
    save();
    render();
    dockFollow();
  }

  function setFocus(i) {
    if (paused && count() > 1) {
      const h = hashAt(i);
      const want = h == null ? mainHash() : h;
      if (want && /^#\/task\//.test(want)) {
        try { if (MH.go) MH.go(want); else location.hash = want; } catch (err) { location.hash = want; }
      }
    }
    if (i > 0) requestPaneBrowserControl(i);
    if (focus !== i) { focus = i; mark(); if (dock.pin < 0) { dock.show = -1; dockFollow(); } }
  }
  function bindPaneForAction(paneIndex) {
    const i = Math.max(0, paneIndex | 0);
    if (isOn()) {
      if (dock.pin >= 0) dock.pin = i;
      else dock.show = i;
    }
    if (i > 0) requestPaneBrowserControl(i);
    if (focus !== i) { focus = i; mark(); }
    return i;
  }
  function mark() {
    if (!stage) return;
    const on = isOn();
    view.classList.toggle('is-pane-focus', on && focus === 0);
    cells.forEach((p, i) => p.classList.toggle('is-pane-focus', focus === i + 1));
    const shown = new Set([mainHash()].concat(on ? flat().slice(1) : []).map((h) => norm(h == null ? mainHash() : h)));
    MH.tabs.list().forEach((t) => {
      const el = document.querySelector('.ctab[data-tab="' + CSS.escape(t.id) + '"]');
      if (el) el.classList.toggle('is-in-pane', on && shown.has(norm(t.hash)));
    });
    dockBtn();
  }
  const dockIdx = () => (!isOn() ? 0 : dock.pin >= 0 ? dock.pin : dock.show >= 0 ? dock.show : focus);
  function dockSid() {
    if (!isOn()) return null;
    const h = hashAt(dockIdx());
    return sidOf(h == null ? mainHash() : h);
  }
  function dockFollow() { if (MH.panel && MH.panel.sync) MH.panel.sync(); dockUi(); dockBtn(); }
  function dockUi() {
    const sw = document.querySelector('.panel .pn-switch');
    if (sw) { sw.hidden = true; sw.innerHTML = ''; }
    const titleEl = document.querySelector('.panel [data-pn-title]');
    const pinHost = document.querySelector('.panel [data-pn-pin]');
    if (!isOn()) {
      if (titleEl) { titleEl.hidden = true; titleEl.removeAttribute('title'); }
      if (pinHost) pinHost.innerHTML = '';
      return;
    }
    const at = dockIdx();
    const hs = hashAt(at) == null ? mainHash() : hashAt(at);
    const name = titleOf(hs);
    if (titleEl) {
      titleEl.hidden = false;
      titleEl.textContent = name;
      titleEl.title = '当前右侧面板绑定窗格：' + name;
    }
    if (pinHost) {
      pinHost.innerHTML = '<button class="icon-btn icon-btn-xs pn-sw-pin' + (dock.pin >= 0 ? ' is-on' : '') +
        '" type="button" data-sw-pin aria-pressed="' + (dock.pin >= 0) + '" data-tip="' +
        (dock.pin >= 0 ? '已固定' : '固定到当前窗格') + '">' + MH.icon('pin', 'ic-sm') + '</button>';
    }
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.panel [data-sw-pin]')) {
      dock.pin = dock.pin >= 0 ? -1 : dockIdx(); dock.show = -1; dockFollow(); return;
    }
  });

  /** 点某格右栏：共用最右侧总右栏。同格再点则关；另一格则切换绑定并打开。 */
  function requestDock(paneIndex, sid, tab, isToggle, opts) {
    const i = Math.max(0, paneIndex | 0);
    const targetSid = sid || sidOf(hashAt(i) == null ? mainHash() : hashAt(i));
    const panelOpen = !!(MH.panel && MH.panel.isOpen ? MH.panel.isOpen() : (MH.state && MH.state.panel && MH.state.panel.open));
    const curPanelSid = MH.panel && typeof MH.panel.currentSessionId === 'function' ? MH.panel.currentSessionId() : dockSid();
    const wasBound = isOn() && panelOpen && dockIdx() === i && (!targetSid || !curPanelSid || curPanelSid === targetSid);
    bindPaneForAction(i);
    if (!MH.panel) { dockUi(); dockBtn(); return; }
    if (isToggle && wasBound) MH.panel.close();
    else {
      const openOpts = Object.assign(isToggle && !tab ? { smartIfEmpty: true } : {}, opts || {});
      MH.panel.open(targetSid || dockSid(), tab || null, openOpts);
    }
    dockUi();
    dockBtn();
  }

  function ensureMainDockBtn() {
    if (!view) return;
    let b = view.querySelector(':scope > .split-pane-dock');
    if (!isOn()) { if (b) b.remove(); return; }
    if (!b) {
      b = document.createElement('button');
      b.type = 'button';
      b.className = 'split-pane-dock is-main';
      b.setAttribute('aria-label', '右侧面板');
      b.dataset.tip = '右侧面板（产物、变更、浏览器、计划）';
      b.innerHTML = MH.icon('panel-right');
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        requestDock(0, sidOf(mainHash()), null, true);
      });
      view.appendChild(b);
    }
    const open = !!(MH.panel && MH.panel.isOpen && MH.panel.isOpen() && dockIdx() === 0);
    b.classList.toggle('is-on', open);
    b.setAttribute('aria-pressed', String(open));
  }

  function ensureMainCloseBtn() {
    if (!view) return;
    let x = view.querySelector(':scope > .split-x');
    if (!isOn()) { if (x) x.remove(); return; }
    if (!x) {
      x = document.createElement('button');
      x.type = 'button';
      x.className = 'split-x is-main';
      x.setAttribute('aria-label', '关闭此分屏');
      x.dataset.tip = '关闭此分屏';
      x.innerHTML = MH.icon('x');
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        closePane(0);
      });
      view.appendChild(x);
    }
  }

  function syncPaneDockBtns() {
    const panelOpen = !!(MH.panel && MH.panel.isOpen && MH.panel.isOpen());
    const at = dockIdx();
    cells.forEach((p, idx) => {
      const b = p && p.querySelector && p.querySelector(':scope > .split-pane-dock');
      if (!b) return;
      const on = isOn() && panelOpen && at === idx + 1;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  function dockBtn() {
    const host = document.getElementById('chrome-right');
    if (host) host.querySelectorAll('.split-dock-btn').forEach((el) => el.remove());
    ensureMainDockBtn();
    ensureMainCloseBtn();
    syncPaneDockBtns();
  }

  function full() { if (MH.toast) MH.toast('当前可用空间最多 ' + capacity() + ' 个窗格'); }
  function addInRow(ri, ci, hash) {
    if (!isPaneHash(hash) || hash == null) return false;
    if (count() >= capacity() || count() >= MAX_TOT) { full(); return false; }
    if (st.rows[ri].length >= Math.min(MAX_COL, colCap())) { full(); return false; }
    st.rows[ri].splice(ci, 0, hash);
    rebalanceAll();
    save(); render(); setFocus(indexOf(ri, ci)); return true;
  }
  function addNewRow(ri, hash) {
    if (!isPaneHash(hash) || hash == null) return false;
    if (count() >= capacity() || count() >= MAX_TOT) { full(); return false; }
    st.rows.splice(ri, 0, [hash]);
    rebalanceAll();
    save(); render(); setFocus(indexOf(ri, 0)); return true;
  }
  /** Split one column into two equal stacked panes (Cursor/Claude-Desktop style). */
  function addVSplit(ri, ci, hash, afterSi) {
    if (!isPaneHash(hash) || hash == null) return false;
    if (count() >= capacity() || count() >= MAX_TOT) { full(); return false; }
    const cell = st.rows[ri][ci];
    let newSi;
    if (isStack(cell)) {
      const at = (afterSi >= 0 ? afterSi + 1 : cell.length);
      cell.splice(at, 0, hash);
      newSi = at;
    } else {
      st.rows[ri][ci] = [cell, hash];
      newSi = 1;
    }
    if (!st.ratios.stacks) st.ratios.stacks = {};
    st.ratios.stacks[ri + ':' + ci] = st.rows[ri][ci].map(() => 1);
    ensureLike(st.rows, st.ratios);
    save(); render(); setFocus(indexOf(ri, ci, newSi)); return true;
  }
  function openRight(hash) {
    if (!hash || !isPaneHash(hash) || hash == null) return;
    if (paused) resume();
    const existing = paneOf(hash);
    if (existing > 0) { setFocus(existing); return; }
    if (isOn() && norm(hash) === norm(mainHash())) { setFocus(0); return; }
    if (!isOn()) {
      st.rows = [[null, hash]]; st.ratios = equalRatios(st.rows); save(); render(); setFocus(1);
    } else {
      const p = posOf(focus) || { ri: 0, ci: 0 };
      if (st.rows[p.ri].length < Math.min(MAX_COL, colCap())) addInRow(p.ri, p.ci + 1, hash);
      else addNewRow(st.rows.length, hash);
    }
    /* 若当前在 home/工具页，切到任务以免全宽挂起把刚加的分屏又藏起来 */
    const r = MH.state && MH.state.route;
    if (r && r.name && r.name !== 'task') {
      try { if (MH.go) MH.go(hash); else location.hash = hash; } catch (err) { location.hash = hash; }
    }
  }
  function replacePane(i, h) {
    if (!isPaneHash(h) || h == null) return;
    if (i === 0) { location.hash = h; return; }
    const p = posOf(i); if (!p) return;
    setLeaf(p, h);
    const el = cells[i - 1];
    if (el) { const f = el.querySelector('iframe'); f.dataset.hash = h; f.src = src(h, i); }
    save(); render(); setFocus(i); dockFollow();
  }
  function removeLeafAt(p) {
    if (!p) return;
    const cell = st.rows[p.ri][p.ci];
    if (isStack(cell) && p.si >= 0) {
      cell.splice(p.si, 1);
      if (cell.length <= 1) {
        st.rows[p.ri][p.ci] = cell.length ? cell[0] : null;
        if (st.ratios.stacks) delete st.ratios.stacks[p.ri + ':' + p.ci];
      } else if (st.ratios.stacks) {
        st.ratios.stacks[p.ri + ':' + p.ci] = cell.map(() => 1);
      }
    } else {
      st.rows[p.ri].splice(p.ci, 1);
      if (st.rows[p.ri].length === 0) st.rows.splice(p.ri, 1);
    }
  }
  function closePane(i) {
    if (i < 0) return;
    /* 关闭主窗格：把下一格升为主会话，并移除那一格；只剩一格则退出分屏 */
    if (i === 0) {
      if (count() <= 1) return;
      const promote = flat()[1];
      const p = posOf(1); if (!p) return;
      removeLeafAt(p);
      if (!st.rows.length) st.rows = [[null]];
      ensureMainRoot();
      st.ratios = equalRatios(st.rows);
      dock = { pin: -1, show: -1 };
      save();
      if (promote) {
        try { if (MH.go) MH.go(promote); else location.hash = promote; } catch (e) { location.hash = promote; }
      }
      render(); dockFollow();
      return;
    }
    const p = posOf(i); if (!p) return;
    removeLeafAt(p);
    if (!st.rows.length) st.rows = [[null]];
    ensureMainRoot();
    st.ratios = equalRatios(st.rows);
    if (dock.pin === i) dock.pin = -1;
    else if (dock.pin > i) dock.pin -= 1;
    if (dock.show === i) dock.show = -1;
    else if (dock.show > i) dock.show -= 1;
    if (focus === i) focus = Math.max(0, i - 1);
    else if (focus > i) focus -= 1;
    save(); render(); dockFollow();
  }
  function closeAll() { st.rows = [[null]]; st.ratios = equalRatios(st.rows); save(); render(); dockFollow(); }
  function paneOf(h) {
    const a = flat(); const i = a.findIndex((x, n) => n > 0 && norm(x) === norm(h)); return i > 0 ? i : 0;
  }


  /* ---------- 拖放预览：与落子共用 computeRects，只改 left/top/width/height ---------- */
  function previewRows(t) {
    const rows = st.rows.map((r) => r.map((c) => (isStack(c) ? c.slice() : c)));
    const ratios = { rows: st.ratios.rows.slice(), cols: {}, stacks: {} };
    Object.keys(st.ratios.cols || {}).forEach((k) => { ratios.cols[k] = st.ratios.cols[k].slice(); });
    Object.keys(st.ratios.stacks || {}).forEach((k) => { ratios.stacks[k] = st.ratios.stacks[k].slice(); });
    if (t.kind === 'col') {
      rows[t.ri].splice(t.ci, 0, '__ph__');
      ratios.cols[String(t.ri)] = rows[t.ri].map(() => 1);
    } else if (t.kind === 'vsplit' || t.kind === 'row') {
      /* Cursor-style: only the hit column becomes 2 equal rows; siblings stay full height */
      const ri = t.ri, ci = t.ci, si = (t.si == null ? -1 : t.si);
      const cell = rows[ri][ci];
      if (isStack(cell)) {
        const at = si >= 0 ? si + 1 : cell.length;
        cell.splice(at, 0, '__ph__');
        ratios.stacks[ri + ':' + ci] = cell.map(() => 1);
      } else {
        rows[ri][ci] = [cell, '__ph__'];
        ratios.stacks[ri + ':' + ci] = [1, 1];
      }
    }
    return { rows, ratios };
  }

  function ensurePh() {
    if (!ph) {
      ph = document.createElement('div');
      ph.className = 'split-ph';
      ph.innerHTML = '<span></span>';
      stage.appendChild(ph);
    }
    ph.querySelector('span').textContent = titleOf(drag.hash);
    return ph;
  }

  function clearPreview() {
    stage.classList.remove('is-previewing');
    document.body.classList.remove('is-split-dragging');
    MH.$$('iframe', stage).forEach((f) => { f.style.pointerEvents = ''; });
    if (ph) { ph.remove(); ph = null; }
    render();
  }

  function showPreview(t) {
    if (!t || t.kind === 'full') {
      if (ph) { ph.style.display = 'none'; }
      if (t && t.kind === 'full') {
        ensurePh(); ph.style.display = 'flex';
        applyRect(ph, { left: t.r.left, top: t.r.top, width: t.r.width, height: t.r.height });
        ph.classList.add('is-full');
        ph.querySelector('span').textContent = '已达最多 ' + capacity() + ' 个窗格';
      }
      /* replace: 只高亮，恢复正式布局 */
      if (t && t.kind === 'replace') {
        if (ph) { ph.remove(); ph = null; }
        const rects = paintLayout(st.rows, st.ratios);
        const hit = rects[t.i];
        cells.concat([view]).forEach((el) => el.classList.remove('is-drop-target'));
        const el = t.i === 0 ? view : cells[t.i - 1];
        if (el) el.classList.add('is-drop-target');
        stage.classList.add('is-previewing');
      } else if (!t) {
        cells.concat([view]).forEach((el) => el.classList.remove('is-drop-target'));
      }
      return;
    }
    cells.concat([view]).forEach((el) => el.classList.remove('is-drop-target'));
    ensurePh(); ph.style.display = 'flex'; ph.classList.remove('is-full');
    const { rows, ratios } = previewRows(t);
    stage.classList.add('is-previewing');
    /* 隐藏分隔条，避免干扰 */
    handles.forEach((h) => { h.style.display = 'none'; });
    const rects = paintLayout(rows, ratios);
    const phRect = rects && rects.find((rc) => rc.item === '__ph__');
    if (phRect) applyRect(ph, phRect);
  }

  function target(x, y) {
    const a = area();
    if (x < a.left || x > a.left + a.w || y < a.top || y > a.top + a.h) return null;
    const lx = x - a.left, ly = y - a.top;
    const rects = computeRects(st.rows, st.ratios, a.w, a.h);
    const can = count() < capacity() && count() < MAX_TOT;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (lx < r.left || lx > r.left + r.width || ly < r.top || ly > r.top + r.height) continue;
      /* Narrow columns: right-edge hitbox must not swallow the bottom strip. Prefer nearer edge. */
      const edgeX = rects.length === 1 ? r.width * 0.5 : Math.min(r.width * 0.42, Math.max(56, r.width * 0.28));
      const edgeY = rects.length === 1 ? r.height * 0.5 : Math.min(r.height * 0.42, Math.max(56, r.height * 0.28));
      const onRight = lx > r.left + r.width - edgeX;
      const onBottom = ly > r.top + r.height - edgeY;
      const preferBottom = onBottom && (!onRight || ((r.top + r.height) - ly) <= ((r.left + r.width) - lx));
      if (preferBottom) {
        if (!can) return { kind: 'full', key: 'Fb' + i, i, r };
        return { kind: 'vsplit', ri: r.ri, ci: r.ci, si: (r.si == null ? -1 : r.si),
          key: 'v' + r.ri + ':' + r.ci + ':' + (r.si == null ? -1 : r.si), i };
      }
      if (onRight) {
        const fullRow = st.rows[r.ri].length >= Math.min(MAX_COL, colCap());
        if (!can || fullRow) return { kind: 'full', key: 'F' + i, i, r: { left: r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height } };
        return { kind: 'col', ri: r.ri, ci: r.ci + 1, key: 'c' + r.ri + ':' + (r.ci + 1), i };
      }
      return { kind: 'replace', i, key: 'p' + i, r };
    }
    return null;
  }

  function endDrag(commit) {
    if (!drag) return null;
    const d = drag; drag = null;
    document.body.classList.remove('is-split-dragging');
    MH.$$('iframe', stage).forEach((f) => { f.style.pointerEvents = ''; });
    cells.concat([view]).forEach((el) => el && el.classList.remove('is-drop-target'));
    if (!commit) clearPreview();
    else {
      if (ph) { ph.remove(); ph = null; }
      stage.classList.remove('is-previewing');
      handles.forEach((h) => { h.style.display = ''; });
    }
    return d;
  }

  function dragHash(e) {
    const t = e.target.closest && e.target.closest('.ctab');
    if (t) { const tab = MH.tabs.list().find((x) => x.id === t.dataset.tab); return tab && tab.hash; }
    const r = e.target.closest && e.target.closest('.sb-row[data-session]');
    return r ? '#/task/' + r.dataset.session : null;
  }

  document.addEventListener('dragstart', (e) => {
    if (!stage) return;
    const h = dragHash(e); if (!h) return;
    drag = { hash: h, key: '', last: null, lastAt: 0 };
    try { e.dataTransfer.setData('text/x-mh-tab', h); e.dataTransfer.effectAllowed = 'copyMove'; } catch (err) {}
    requestAnimationFrame(() => {
      if (!drag) return;
      document.body.classList.add('is-split-dragging');
      MH.$$('iframe', stage).forEach((f) => { f.style.pointerEvents = 'none'; });
    });
  });
  document.addEventListener('dragend', () => { if (drag) endDrag(false); });
  window.addEventListener('blur', () => endDrag(false));
  document.addEventListener('visibilitychange', () => { if (document.hidden) endDrag(false); });
  document.addEventListener('dragover', (e) => {
    if (!drag) return;
    const t = target(e.clientX, e.clientY);
    if (t && (t.kind === 'col' || t.kind === 'row' || t.kind === 'vsplit' || t.kind === 'full')) {
      drag.last = t; drag.lastAt = Date.now();
    } else if (t && t.kind === 'replace' && !(drag.last && (drag.last.kind === 'col' || drag.last.kind === 'row' || drag.last.kind === 'vsplit') && Date.now() - drag.lastAt < 400)) {
      drag.last = t; drag.lastAt = Date.now();
    } else if (!t) drag.last = null;
    const show = (drag.last && (drag.last.kind === 'col' || drag.last.kind === 'row' || drag.last.kind === 'vsplit') && Date.now() - drag.lastAt < 400)
      ? drag.last : t;
    if (show && show.key !== drag.key) { drag.key = show ? show.key : ''; showPreview(show); }
    else if (!show && drag.key) { drag.key = ''; showPreview(null); render(); }
    if (show && show.kind !== 'full') { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
  });
  document.addEventListener('keydown', (e) => { if (drag && e.key === 'Escape') { endDrag(false); } }, true);
  document.addEventListener('drop', (e) => {
    if (!drag) return;
    let t = target(e.clientX, e.clientY);
    if (drag.last && (drag.last.kind === 'col' || drag.last.kind === 'row' || drag.last.kind === 'vsplit') && Date.now() - (drag.lastAt || 0) < 600) t = drag.last;
    else if (!t) t = drag.last;
    const h = drag.hash;
    if (t) e.preventDefault();
    if (!isPaneHash(h) || h == null) { endDrag(false); return; }
    if (!t || t.kind === 'replace' || t.kind === 'full') {
      endDrag(false);
      if (t && t.kind === 'replace') replacePane(t.i, h);
      else if (t) full();
      return;
    }
    endDrag(true);
    if (t.kind === 'col') addInRow(t.ri, t.ci, h);
    else if (t.kind === 'vsplit' || t.kind === 'row') addVSplit(t.ri, t.ci, h, t.si);
  });
  document.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    const r = e.target.closest && e.target.closest('.sb-row[data-session]');
    if (!r || e.target.closest('[data-action]')) return;
    const hash = '#/task/' + r.dataset.session;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault(); e.stopPropagation(); openRight(hash);
      return;
    }
    /* 分屏时点侧栏里已在副窗格打开的会话：直接聚焦该窗格，避免主副窗格重复显示同一会话 */
    if (isOn() || (paused && count() > 1)) {
      const i = paneOf(hash);
      if (i > 0) {
        e.preventDefault(); e.stopPropagation(); setFocus(i);
      }
    }
  }, true);
  document.addEventListener('click', (e) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey) return;
    const t = e.target.closest && e.target.closest('.ctab');
    if (!t || e.target.closest('[data-tab-close]')) return;
    const tab = MH.tabs.list().find((x) => x.id === t.dataset.tab); if (!tab) return;
    /* 工具页/新任务全宽挂起时：点任务标签 → 关掉工具页并恢复分屏 */
    if (paused && count() > 1) {
      if (!/^#\/task\//.test(tab.hash || '')) return;
      e.preventDefault(); e.stopPropagation();
      const i = paneOf(tab.hash);
      if (i) setFocus(i);
      else { try { if (MH.go) MH.go(tab.hash); else location.hash = tab.hash; } catch (err) { location.hash = tab.hash; } }
      return;
    }
    if (!isOn()) return;
    const i = paneOf(tab.hash); if (!i) return;
    e.preventDefault(); e.stopPropagation(); setFocus(i);
  }, true);

  function ensureOwnerLoaded(ownerSid, run) {
    if (!ownerSid || (MH.model && typeof MH.model.session === 'function' && MH.model.session(ownerSid))) {
      run();
      return;
    }
    if (MH.model && typeof MH.model.loadSession === 'function') {
      Promise.resolve(MH.model.loadSession(ownerSid)).catch(() => {}).finally(run);
    } else {
      run();
    }
  }

  let videoRequest = 0;
  async function openPaneVideo(i, source, { sid, mid, id }) {
    const current = () => isOn() && sidOf(hashAt(i)) === sid && cells[i - 1]?.querySelector('iframe')?.contentWindow === source;
    if (!sid || typeof mid !== 'string' || !mid || typeof id !== 'string' || !/^a_[a-f0-9]{16}$/.test(id) || !current()) return;
    const request = ++videoRequest;
    let video = MH.msg.videoAttachmentFor(sid, mid, id);
    if (!video && MH.model.hydrateSession) {
      try { await MH.model.hydrateSession(sid, { full: true }); }
      catch (err) {
        if (current() && request === videoRequest) MH.toast('加载视频所属会话失败，请重试');
        return;
      }
      if (!current() || request !== videoRequest) return;
      video = MH.msg.videoAttachmentFor(sid, mid, id);
    }
    if (!video) { MH.toast('视频附件已变化，请从当前消息重新打开'); return; }
    bindPaneForAction(i);
    if (!MH.panel?.openAttachmentVideo?.(video, { panelSessionId: sid, messageId: mid })) MH.toast('暂时无法预览视频，请重新打开会话');
    dockUi(); dockBtn();
  }

  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!paneOrigin(e.origin) || !d || !d.mhPane) return;
    const i = cells.findIndex((p) => {
      const f = p && p.querySelector && p.querySelector('iframe');
      return f && f.contentWindow === e.source;
    }) + 1;
    if (!i) return;
    if (d.t === 'typing' && isOn()) {
      MH.markTyping(440);
      notifyPeerPanes(e.source);
      return;
    }
    if (d.t === 'focus') setFocus(i);
    if (d.t === 'hash' && d.hash) {
      if (!isPaneHash(d.hash) || d.hash == null) return;
      const p = posOf(i); if (p) { setLeaf(p, d.hash); cells[i - 1].querySelector('iframe').dataset.hash = d.hash; save(); mark(); dockFollow(); }
    }
    if (d.t === 'dock') {
      requestDock(i, d.sid, d.tab, !!d.toggle, d.opts || null);
      dockBtn();
    }
    if (d.t === 'openAttachmentVideo') { openPaneVideo(i, e.source, d); return; }
    if (d.t === 'openFile' && d.locator) {
      bindPaneForAction(i);
      const panelSid = d.sid || sidOf(hashAt(i));
      const opts = Object.assign({}, d.options || {}, { panelSessionId: panelSid });
      ensureOwnerLoaded(d.locator.ownerSessionId, () => {
        if (MH.panel && typeof MH.panel.openFile === 'function') MH.panel.openFile(d.locator, opts);
        dockUi(); dockBtn();
      });
    }
    if (d.t === 'openChanges' && d.locator) {
      bindPaneForAction(i);
      const panelSid = d.sid || sidOf(hashAt(i));
      const opts = Object.assign({}, d.options || {}, { panelSessionId: panelSid });
      ensureOwnerLoaded(d.locator.ownerSessionId, () => {
        if (MH.panel && typeof MH.panel.openChanges === 'function') MH.panel.openChanges(d.locator, opts);
        dockUi(); dockBtn();
      });
    }
    if (d.t === 'revert') {
      bindPaneForAction(i);
      const owner = d.owner || d.sid || sidOf(hashAt(i));
      ensureOwnerLoaded(owner, () => {
        if (MH.panel && typeof MH.panel.revert === 'function' && owner) MH.panel.revert(owner);
        dockUi(); dockBtn();
      });
    }
    if (d.t === 'panelClose') {
      if (MH.panel && typeof MH.panel.close === 'function') MH.panel.close(d.opts || undefined);
      dockUi(); dockBtn();
    }
    if (d.t === 'sshPanel' && d.binding) {
      bindPaneForAction(i);
      MH.emit('ssh:panel', { sessionId: d.sid || sidOf(hashAt(i)), binding: d.binding, tab: d.tab || 'terminal' });
      dockUi(); dockBtn();
    }
    if (d.t === 'browserActivity' && d.sid && d.sid === sidOf(hashAt(i)) && d.data?.parentSessionId === d.sid) {
      MH.model.browserActivity(d.sid, d.data);
    }
    if (d.t === 'browserControl' && d.sid && d.sid === sidOf(hashAt(i))) {
      const previous = remoteControls.get(d.sid)?.control;
      if (d.control) remoteControls.set(d.sid, { paneIndex: i, control: d.control, frameWin: e.source });
      else remoteControls.delete(d.sid);
      if (previous?.sessionId !== d.control?.sessionId) MH.emit('browser:target', { sessionId: d.sid });
      else MH.emit('browser:control', { sessionId: d.sid });
    }
    if (d.t === 'browserEnableResult' && d.reqId) {
      const pending = pendingBrowserEnable.get(d.reqId);
      if (pending && pending.frameWin === e.source) {
        clearTimeout(pending.timer);
        pendingBrowserEnable.delete(d.reqId);
        if (pending.sid !== sidOf(hashAt(i)) || (d.ok && d.result?.state?.sessionId !== pending.browserSid)) {
          pending.reject(new Error('浏览器所属会话已变化，请重新选择成员'));
        } else if (d.ok) pending.resolve(d.result);
        else pending.reject(new Error(d.error || '无法连接智能体，请核对当前页面'));
      }
    }
  });

  function build() {
    stage = document.getElementById('stage'); view = document.getElementById('view');
    if (!stage || !view) return;
    view.dataset.pane = '0';
    view.addEventListener('pointerdown', () => setFocus(0), true);
    view.addEventListener('contextmenu', (e) => { if (isOn()) headMenu(e); });
    render();
    try { syncUtilPause(MH.state && MH.state.route); } catch (e) {}
  }
  let rq = 0, settleT = 0;
  const later = (opts) => {
    cancelAnimationFrame(rq);
    rq = requestAnimationFrame(() => { if (!drag && !(stage && stage.classList.contains('is-resizing'))) render(opts); });
  };
  /** dock/侧栏宽度动画结束后再量一次 clientWidth，并均分 */
  const settle = (rebalance) => {
    later(rebalance ? { rebalance: true } : null);
    clearTimeout(settleT);
    settleT = setTimeout(() => later(rebalance ? { rebalance: true } : null), 240);
  };
  window.addEventListener('resize', () => settle(true));
  MH.on('sidebar', () => settle(true));
  MH.on('panel', () => { settle(true); dockBtn(); dockUi(); });
  function suspend() {
    if (paused) return;
    paused = true;
    render();
  }
  function resume() {
    if (!paused) return;
    paused = false;
    render();
  }
  function syncUtilPause(r) {
    r = r || (MH.state && MH.state.route);
    /* 仅任务页恢复分屏；home / 看板 / 设置等一律挂起，全宽展示，不进 rows */
    if (r && r.name && r.name !== 'task') suspend();
    else resume();
  }
  let bootPruned = false;
  function reconcileWorkspaceBoot() {
    if (bootPruned || count() <= 1) return;
    if (!(MH.model && MH.model.ready && Array.isArray(MH.model.sessions) && MH.model.sessions.length)) return;
    if (MH.spaces && typeof MH.spaces.known === 'function' && !MH.spaces.known()) return;
    bootPruned = true;
    activeWsKey = wsKeyOf(currentSpaceId());
    if (pruneRowsForWorkspace(currentSpaceId(), mainHash())) {
      save(); render(); dockFollow();
    }
  }
  MH.on('route', (r) => { syncUtilPause(r || (MH.state && MH.state.route)); mark(); if (isOn()) dockUi(); });
  MH.on('sessions', () => { reconcileWorkspaceBoot(); if (isOn()) dockUi(); });
  MH.on('spaces', () => { reconcileWorkspaceBoot(); });
  MH.on('browser:closed', (data) => {
    if (!data || !cells.length) return;
    cells.forEach((p) => {
      const f = p && p.querySelector && p.querySelector('iframe');
      if (f && f.contentWindow) postToFrame(f.contentWindow, { t: 'browserClosed', data: cleanValue(data) });
    });
  });
  if (typeof ResizeObserver !== 'undefined') {
    let roT = 0;
    const ro = new ResizeObserver(() => {
      if (drag) return;
      /* 合并连续尺寸变化，避免动画帧里反复 render */
      clearTimeout(roT);
      roT = setTimeout(() => later(null), 50);
    });
    const watch = () => { if (stage) ro.observe(stage); };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch);
    else setTimeout(watch, 0);
  }

  MH.split = {
    openRight, closeAll, closePane, replacePane, paneOf, capacity, dockSid, requestDock,
    switchWorkspace, remoteBrowserControl,
    count, focused: () => focus, focus: setFocus, max: capacity, refreshDock: dockUi,
    rows: () => st.rows.map((r) => r.map((c) => (isStack(c) ? c.slice() : c))),
    rebalance: () => { rebalanceAll(); save(); render(); },
    suspend, resume, isPaused: () => paused,
    /** 测试用：当前各格像素 */
    rects: () => (stage ? computeRects(st.rows, st.ratios, area().w, area().h) : [])
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
