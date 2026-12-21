'use strict';

const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const PAGE_OPS = new Set(['navigate', 'back', 'forward', 'reload', 'snapshot', 'click',
  'type', 'screenshot', 'pick', 'viewport', 'scroll', 'press', 'hover', 'drag', 'select', 'wait',
  'clickAt', 'hoverAt', 'dragAt']);
const MAX_TABS = 16;
const guardedSessions = new WeakSet();
const clearingPartitions = new Set();
const cookieFlushTimers = new Map();
const live = obj => obj && !obj.isDestroyed?.();
const STORAGE_ACCESS_PERMS = new Set(['storage-access', 'top-level-storage-access']);

function flushSession(ses) {
  if (!ses) return Promise.resolve();
  try {
    if (typeof ses.flushStorageData === 'function') ses.flushStorageData();
  } catch {}
  if (typeof ses.cookies?.flushStore !== 'function') return Promise.resolve();
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(resolve, 1500);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve(ses.cookies.flushStore()).catch(() => {}), timeout])
    .finally(() => clearTimeout(timer));
}

function cancelCookieFlush(partition) {
  const entry = cookieFlushTimers.get(partition);
  if (!entry) return;
  clearTimeout(entry.timer);
  cookieFlushTimers.delete(partition);
}

function scheduleCookieFlush(partition, ses) {
  if (!partition || !partition.startsWith('persist:') || clearingPartitions.has(partition)) return;
  cancelCookieFlush(partition);
  const timer = setTimeout(() => {
    cookieFlushTimers.delete(partition);
    if (!clearingPartitions.has(partition)) void flushSession(ses);
  }, 1500);
  timer.unref?.();
  cookieFlushTimers.set(partition, { timer, ses });
}

// Strip non-ASCII app shell tokens (e.g. "彗心/0.1.0") and Electron version tokens
// while preserving the real underlying Chromium version so strict sites receive a
// standards-compliant ASCII User-Agent.
function cleanUserAgent(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/\(KHTML,\s*like Gecko\)\s+.*?(?=\s*Chrome\/)/i, '(KHTML, like Gecko) ')
    .replace(/\s+Electron\/\S+/gi, '')
    .replace(/[^\x20-\x7e]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function createBrowserViews({ electron, win, serverOrigin, onState = () => {}, makeDriver }) {
  const host = new URL(serverOrigin);
  const groups = new Map(), clearing = new Set(), parked = new Set();
  const touchedPartitions = new Map();
  let currentLayout, attached, parking = null, disposed = false;
  let stopOverlay = null, stopOverlayAttached = false, stopOverlayGroup = null, stopOverlayBounds = null;
  const STOP_OVERLAY_URL = 'https://mh-stop.invalid/';
  const STOP_OVERLAY_HTML = 'data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!doctype html><html style="background:transparent"><head><meta charset="utf-8"><style>' +
    'html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;user-select:none;-webkit-user-select:none}' +
    'a{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 16px;border-radius:999px;background:#e04a45;color:#fff;text-decoration:none;' +
    'font:600 12.5px/1 system-ui,-apple-system,"Segoe UI",sans-serif;letter-spacing:.01em;cursor:pointer;' +
    'box-shadow:0 6px 18px -2px rgba(0,0,0,.44),inset 0 1px 0 rgba(255,255,255,.18);transition:background-color .14s ease,transform .14s ease}' +
    'a:hover{background:#cc3a35}a:active{transform:scale(.95)}' +
    'i{display:block;width:8px;height:8px;border-radius:2px;background:#fff;flex-shrink:0}' +
    '</style></head><body><a href="' + STOP_OVERLAY_URL + '" role="button" aria-label="停止 AI 操作"><i></i><span>停止</span></a></body></html>'
  );

  // Only the application shell may access its local HTTP API or desktop IPC.
  // The page's session is separate, including its cookies and permission store.
  function isHost(url) {
    const port = url.port || (['https:', 'wss:'].includes(url.protocol) ? '443' : '80');
    const name = url.hostname.replace(/\.$/, '');
    return port === (host.port || (host.protocol === 'https:' ? '443' : '80')) &&
      (name === host.hostname || /^(?:127\.|localhost$|.*\.localhost$|0\.0\.0\.0$|\[::(?:1|ffff:.*)?\]$)/i.test(name));
  }
  function allowURL(value) {
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !isHost(url);
    } catch { return false; }
  }
  function protect(ses, partition) {
    if (partition?.startsWith('persist:')) touchedPartitions.set(partition, ses);
    if (guardedSessions.has(ses)) return;
    if (typeof ses.getUserAgent === 'function' && typeof ses.setUserAgent === 'function') {
      const clean = cleanUserAgent(ses.getUserAgent());
      if (clean) ses.setUserAgent(clean);
    }
    ses.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
    ses.setPermissionCheckHandler((_wc, permission) => STORAGE_ACCESS_PERMS.has(permission));
    ses.on('will-download', event => event.preventDefault());
    if (partition?.startsWith('persist:') && typeof ses.cookies?.on === 'function') {
      ses.cookies.on('changed', () => scheduleCookieFlush(partition, ses));
    }
    ses.webRequest.onBeforeRequest((details, reply) => {
      let blocked = true;
      try {
        const url = new URL(details.url);
        blocked = details.resourceType === 'mainFrame' ? !allowURL(details.url)
          : isHost(url) || !['http:', 'https:', 'ws:', 'wss:', 'data:', 'blob:', 'about:'].includes(url.protocol);
      } catch { /* Malformed requests have no valid target. */ }
      reply({ cancel: blocked });
    });
    guardedSessions.add(ses);
  }
  function state(group) {
    const tab = group.active;
    return { sessionId: group.id, generation: group.generation, seq: ++group.seq, privateMode: group.privateMode,
      activeTabId: tab?.id || null, documentId: tab?.documentId || null,
      tabs: [...group.tabs.values()].map(({ id, title, url }) => ({ id, title, url })),
      status: tab?.status || (group.closed ? 'closed' : 'idle'), url: tab?.url || '',
      title: tab?.title || '', error: tab?.error || null };
  }
  function notify(group, action, extra) {
    if (disposed || group.closed || groups.get(group.id) !== group) return;
    onState({ ...state(group), ...(action ? { action } : {}), ...(extra || {}) });
  }
  function detachStopOverlay() {
    if (stopOverlayAttached && stopOverlay && live(win)) {
      try { win.contentView.removeChildView(stopOverlay); } catch {}
    }
    stopOverlayAttached = false;
    stopOverlayGroup = null;
    stopOverlayBounds = null;
  }
  function ensureStopOverlay() {
    if (stopOverlay && live(stopOverlay.webContents)) return stopOverlay;
    if (disposed || typeof electron.WebContentsView !== 'function') return null;
    const view = new electron.WebContentsView({ webPreferences: {
      sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true,
      webviewTag: false, javascript: false, allowRunningInsecureContent: false, navigateOnDragDrop: false,
      transparent: true,
    } });
    if (typeof view.setBackgroundColor !== 'function') {
      if (live(view.webContents)) view.webContents.close({ waitForBeforeUnload: false });
      return null;
    }
    view.setBackgroundColor('#00000000');
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-attach-webview', event => event.preventDefault());
    wc.on('will-navigate', (event, target) => {
      event.preventDefault();
      if (target !== STOP_OVERLAY_URL) return;
      const targetGroup = stopOverlayGroup;
      detachStopOverlay();
      if (targetGroup && !targetGroup.closed && groups.get(targetGroup.id) === targetGroup) {
        stopAI(targetGroup);
        notify(targetGroup, null, { stopRequested: true });
      }
    });
    wc.loadURL(STOP_OVERLAY_HTML).catch(() => {});
    stopOverlay = view;
    return view;
  }
  function placeStopOverlay(group, x, y, width, height, z) {
    const show = Boolean(attached && currentLayout?.aiActive && group && !group.paused && width >= 140 && height >= 90);
    if (!show || !live(win)) {
      if (stopOverlayAttached && attached?.driver?.clearVisuals) attached.driver.clearVisuals();
      detachStopOverlay();
      return;
    }
    const view = ensureStopOverlay();
    if (!view || !live(view.webContents)) { detachStopOverlay(); return; }
    const ow = Math.min(width, Math.round(108 * z));
    const oh = Math.round(44 * z);
    const ox = x + Math.max(0, Math.round((width - ow) / 2));
    const oy = y + Math.max(0, height - oh - Math.round(10 * z));
    stopOverlayGroup = group;
    if (!stopOverlayBounds || stopOverlayBounds.x !== ox || stopOverlayBounds.y !== oy ||
        stopOverlayBounds.width !== ow || stopOverlayBounds.height !== oh) {
      view.setBounds({ x: ox, y: oy, width: ow, height: oh });
      stopOverlayBounds = { x: ox, y: oy, width: ow, height: oh };
    }
    if (!stopOverlayAttached) {
      win.contentView.addChildView(view);
      stopOverlayAttached = true;
    }
  }
  function unpark(tab) {
    if (!parked.delete(tab)) return;
    if (live(parking)) {
      try { parking.contentView.removeChildView(tab.view); } catch {}
    }
    if (!parked.size && live(parking)) {
      const stale = parking;
      parking = null;
      try { stale.close(); } catch {}
    }
  }
  // An unattached WebContentsView has no parent window or display, so Chromium
  // reports 0x0 viewport and 0x0 screen metrics during initial page bootstrap.
  // Keep live background tabs parked in a shared hidden BaseWindow so sites
  // observe real viewport and screen dimensions before the right panel mounts.
  function park(tab) {
    if (disposed || !electron.BaseWindow || !tab || attached === tab || tab.releaseSurface ||
        !live(tab.wc) || parked.has(tab)) return;
    const prev = tab.view.getBounds?.();
    const width = prev?.width > 0 ? prev.width : 1024;
    const height = prev?.height > 0 ? prev.height : 720;
    if (!live(parking)) {
      parking = new electron.BaseWindow({
        show: false, focusable: false, skipTaskbar: true, frame: false, width, height,
      });
    } else {
      const cur = parking.getBounds?.();
      if (cur && (cur.width < width || cur.height < height)) {
        parking.setBounds({ ...cur, width: Math.max(cur.width, width), height: Math.max(cur.height, height) });
      }
    }
    tab.view.setBounds({ x: 0, y: 0, width, height });
    parking.contentView.addChildView(tab.view);
    parked.add(tab);
  }
  function detach(rePark = true) {
    detachStopOverlay();
    if (!attached) return;
    const prev = attached;
    attached = null;
    if (live(win)) win.contentView.removeChildView(prev.view);
    if (rePark && !disposed && live(prev.wc)) park(prev);
  }
  // Detached native views have no compositor. Lend the guest a hidden
  // surface for a single capture. Never show it over another member's tab.
  function mountForCapture(tab) {
    if (attached === tab || !electron.BaseWindow) return;
    const bounds = tab.view.getBounds();
    unpark(tab);
    const surface = new electron.BaseWindow({ show: false, focusable: false, skipTaskbar: true,
      frame: false, width: bounds.width, height: bounds.height });
    const release = (rePark = true) => {
      if (tab.releaseSurface !== release) return;
      delete tab.releaseSurface;
      if (live(surface)) {
        surface.contentView.removeChildView(tab.view);
        surface.close();
      }
      if (live(tab.wc)) {
        tab.view.setBounds(bounds);
        if (rePark && attached !== tab && !disposed) park(tab);
      }
    };
    tab.releaseSurface = release;
    try {
      tab.view.setBounds({ ...bounds, x: 0, y: 0 });
      surface.contentView.addChildView(tab.view);
      return release;
    } catch (error) { release(); throw error; }
  }
  function place() {
    const box = currentLayout;
    const group = box?.visible && groups.get(box.sessionId);
    const tab = group && group.generation === box.generation && group.active;
    if (!tab || !live(tab.wc) || !live(win) || !live(win.webContents)) return detach();
    const z = win.webContents.getZoomFactor() || 1;
    const area = win.getContentBounds();
    const x = Math.max(0, Math.round(box.x * z)), y = Math.max(0, Math.round(box.y * z));
    const width = Math.min(area.width, Math.round((box.x + box.width) * z)) - x;
    const height = Math.min(area.height, Math.round((box.y + box.height) * z)) - y;
    if (width < 1 || height < 1) return detach();
    if (attached !== tab) detach();
    tab.releaseSurface?.(false);
    unpark(tab);
    const previous = attached === tab && tab.view.getBounds?.();
    if (!(previous && previous.x === x && previous.y === y && previous.width === width && previous.height === height)) {
      tab.view.setBounds({ x, y, width, height });
    }
    if (attached !== tab) {
      win.contentView.addChildView(tab.view);
      attached = tab;
    }
    placeStopOverlay(group, x, y, width, height, z);
  }
  function layout(box) {
    if (disposed) return;
    if (!box?.visible) {
      if (box?.sessionId && currentLayout && (box.sessionId !== currentLayout.sessionId ||
          (box.generation && box.generation !== currentLayout.generation))) return;
      currentLayout = null;
    } else {
      if (groups.has(box.sessionId) && groups.get(box.sessionId).generation !== box.generation) return;
      if (![box.x, box.y, box.width, box.height].every(Number.isFinite)) throw Error('浏览器位置无效');
      currentLayout = { ...box };
    }
    place();
  }
  function closeTab(group, tab) {
    if (!group.tabs.delete(tab.id)) return;
    if (attached === tab) detach(false);
    tab.releaseSurface?.(false);
    unpark(tab);
    if (group.active === tab) group.active = [...group.tabs.values()].at(-1);
    tab.driver.dispose();
    if (live(tab.wc)) tab.wc.close({ waitForBeforeUnload: false });
    if (!group.closed) { place(); notify(group); }
  }
  function createTab(group) {
    if (group.closed || disposed || group.tabs.size >= MAX_TABS) throw Error('无法继续新建标签页');
    const view = new electron.WebContentsView({ webPreferences: {
      session: group.ses, sandbox: true, nodeIntegration: false, contextIsolation: true,
      webSecurity: true, webviewTag: false, allowRunningInsecureContent: false, navigateOnDragDrop: false,
    } });
    // An agent can open a page before the panel is visible or measured.
    view.setBounds({ x: 0, y: 0, width: 1024, height: 720 });
    const wc = view.webContents;
    const tab = { id: randomUUID(), wc, view, url: '', title: '', status: 'idle', documentId: randomUUID() };
    const active = () => !group.closed && group.tabs.has(tab.id);
    function update(patch) {
      if (!active()) return;
      if (Object.keys(patch).every(key => tab[key] === patch[key])) return;
      Object.assign(tab, patch);
      notify(group);
    }
    function guard(event, detail) {
      const url = typeof detail === 'string' ? detail : detail?.url || event.url;
      if (!allowURL(url)) event.preventDefault();
    }
    wc.on('will-navigate', guard);
    wc.on('will-redirect', (event, detail, _inPage, main) => {
      if ((detail?.isMainFrame ?? event.isMainFrame ?? main) !== false) guard(event, detail);
    });
    wc.on('will-attach-webview', event => event.preventDefault());
    wc.setWindowOpenHandler(details => {
      if (active() && group.active === tab && !details.postBody && allowURL(details.url)) {
        // Don't open a privileged BrowserWindow or inherit a remote opener.
        const epoch = group.epoch;
        const openTab = () => {
          if (!active() || group.active !== tab || epoch !== group.epoch) return;
          if (group.tabs.size >= MAX_TABS) return update({ error: '标签页已达到上限，请先关闭其他页面' });
          let next;
          try { next = createTab(group); }
          catch { return update({ error: '无法创建新标签页' }); }
          next.wc.loadURL(details.url).catch(error => {
            if (error.code !== 'ERR_ABORTED' && group.tabs.has(next.id)) {
              next.status = 'failed'; next.error = '新页面加载失败'; notify(group);
            }
          });
        };
        // Finish the initiating click before changing the active guest. An
        // early switch would report that the completed click was cancelled.
        if (tab.trigger) tab.trigger.popup ??= openTab;
        else setImmediate(openTab);
      }
      return { action: 'deny' };
    });
    wc.on('did-start-navigation', (event, url, same, main) => {
      const isMain = (event?.isMainFrame ?? url?.isMainFrame ?? main) !== false;
      const isSame = Boolean(event?.isSameDocument ?? url?.isSameDocument ?? same);
      if (isMain && !isSame) update({ documentId: randomUUID(), status: 'loading', error: null });
    });
    function navigated(_event, value) {
      const url = value?.url || value;
      if (allowURL(url)) {
        update({ url, documentId: randomUUID(), status: 'ready', error: null });
        if (!group.privateMode) scheduleCookieFlush(group.partition, group.ses);
      }
    }
    wc.on('did-navigate', navigated);
    wc.on('did-navigate-in-page', (e, url, main) => {
      const isMain = (e?.isMainFrame ?? url?.isMainFrame ?? main) !== false;
      const href = url?.url || (typeof url === 'string' ? url : e?.url);
      if (!isMain || !allowURL(href)) return;
      if (href === tab.url) {
        if (tab.status !== 'ready' || tab.error) update({ status: 'ready', error: null });
        return;
      }
      update({ url: href, documentId: randomUUID(), status: 'ready', error: null });
    });
    wc.on('page-title-updated', (_event, title) => update({ title: String(title || '').slice(0, 512) }));
    wc.on('did-fail-load', (_event, code, _description, _url, main) => {
      if (main && code !== -3) update({ status: 'failed', error: '页面加载失败（' + code + '）' });
    });
    wc.on('render-process-gone', () => update({ status: 'failed', error: '页面已退出，请重新加载' }));
    wc.on('destroyed', () => closeTab(group, tab));
    try {
      tab.driver = makeDriver(wc, { allowURL, getDocumentId: () => tab.documentId,
        visible: () => attached === tab && live(win) && win.isVisible() && !win.isMinimized(),
        onAction(action) {
        if (active() && group.active === tab && !group.paused) notify(group, action);
      } });
    } catch (error) { wc.close(); throw error; }
    group.tabs.set(tab.id, tab);
    group.active = tab;
    place();
    if (attached !== tab) park(tab);
    notify(group);
    return tab;
  }
  function stopAI(group) {
    group.paused = true; group.epoch++;
    if (stopOverlayGroup === group) detachStopOverlay();
    group.abort.abort();
    for (const tab of group.tabs.values()) {
      if (tab.trigger?.ai) delete tab.trigger;
      tab.driver.stopAI();
    }
  }
  function closeGroup(group) {
    group.closed = true;
    stopAI(group);
    for (const tab of group.tabs.values()) closeTab(group, tab);
    groups.delete(group.id);
  }
  function openGroup({ sessionId: id, generation, profile, privateMode = false }) {
    if (!/^[a-z0-9_-]{1,128}$/i.test(profile || '')) throw Error('浏览器分区标识无效');
    const partition = privateMode ? 'mh-private-' + randomUUID() : 'persist:mh-browser-' + profile;
    if (clearing.has(partition)) throw Error('该浏览器的登录数据正在清理');
    const ses = electron.session.fromPartition(partition);
    protect(ses, partition);
    const group = { id, generation, profile, privateMode, partition, ses, seq: 0,
      epoch: 0, paused: false, abort: new AbortController(), tabs: new Map() };
    groups.set(id, group);
    return group;
  }
  async function run(request) {
    const { sessionId, generation, op, actor, args = {}, expectedDocument } = request;
    if (disposed || !sessionId || !generation || !live(win)) throw Error('浏览器窗口已关闭');
    const ai = actor === 'ai';
    let group = groups.get(sessionId);
    if (group && (group.generation !== generation || (request.profile && request.profile !== group.profile) ||
        (request.privateMode != null && request.privateMode !== group.privateMode))) throw Error('浏览器绑定已更换');
    if (!group && op === 'close') return { result: { closed: true }, state: { status: 'closed', tabs: [] } };
    if (ai && ['close', 'clearProfile', 'stopAI', 'resumeAI', 'enable'].includes(op)) throw Error('此操作仅供用户使用');
    if (!group) group = openGroup(request);
    const response = result => ({ result, state: state(group) });
    if (op === 'close' || op === 'clearProfile') {
      if (op === 'clearProfile' && [...groups.values()].some(g => g !== group && g.partition === group.partition))
        throw Error('其他会话仍在使用此账号，请先关闭对应浏览器');
      if (op === 'clearProfile') {
        // Electron's close() returns before the guest is destroyed. A still-live
        // page can immediately write back to storage that was just cleared.
        const guests = [...group.tabs.values()].map(tab => tab.wc);
        clearing.add(group.partition);
        clearingPartitions.add(group.partition);
        cancelCookieFlush(group.partition);
        touchedPartitions.delete(group.partition);
        try {
          closeGroup(group);
          await Promise.all(guests.filter(live).map(wc => once(wc, 'destroyed', { signal: AbortSignal.timeout(5000) })));
          await group.ses.clearStorageData();
          await group.ses.clearCache();
          await group.ses.clearAuthCache();
        } finally {
          clearing.delete(group.partition);
          clearingPartitions.delete(group.partition);
        }
      } else {
        cancelCookieFlush(group.partition);
        closeGroup(group);
        if (!group.privateMode) await flushSession(group.ses);
      }
      return response({ closed: true, cleared: op === 'clearProfile' });
    }
    if (op === 'stopAI') { stopAI(group); return response({ stopped: true }); }
    if (op === 'resumeAI') {
      if (group.paused) { group.paused = false; group.abort = new AbortController(); }
      return response({ resumed: true });
    }
    if (ai && group.paused) throw Error('用户已停止浏览器操作');
    if (op === 'enable') return response({ enabled: true });
    const list = () => {
      const current = state(group);
      return { state: current, result: { tabs: current.tabs, activeTabId: current.activeTabId } };
    };
    if (op === 'tabs') return list();
    if (op === 'switchTab' || op === 'closeTab') {
      const target = group.tabs.get(args.tabId || request.tabId);
      if (!target) throw Error('标签页已关闭');
      if (op === 'closeTab') closeTab(group, target);
      else { group.active = target; place(); notify(group); }
      return list();
    }
    if (op !== 'newTab' && !PAGE_OPS.has(op)) throw Error('不支持的浏览器操作');
    if ((op === 'navigate' || (op === 'newTab' && args.url)) && !allowURL(args.url)) throw Error('此网页地址不受支持');
    if (request.tabId && request.tabId !== group.active?.id) throw Error('浏览器标签页已更换');
    if (expectedDocument && expectedDocument !== group.active?.documentId) throw Error('页面文档已更新');
    const tab = op === 'newTab' ? createTab(group) : group.active || (op === 'navigate' && createTab(group));
    if (!tab) throw Error('请先打开网页');
    if (op === 'newTab' && !args.url) return list();
    const epoch = group.epoch, documentId = tab.documentId;
    const checkActive = () => {
      if (group.closed || group.active !== tab || (ai && epoch !== group.epoch)) throw Error('浏览器操作已停止或页面已更换');
      if (op === 'type' && tab.documentId !== documentId) throw Error('输入前页面已更新，请重新选择输入框');
    };
    const trigger = op === 'click' || op === 'clickAt' || op === 'press' ? { ai } : null;
    if (trigger) tab.trigger = trigger;
    const release = op === 'screenshot' && mountForCapture(tab);
    let result;
    try {
      result = await tab.driver.run(op === 'newTab' ? 'navigate' : op, args,
        { actor, signal: ai ? group.abort.signal : undefined, checkActive });
      checkActive();
    } finally {
      if (release) release();
      if (trigger && tab.trigger === trigger) {
        delete tab.trigger;
        trigger.popup?.();
      }
    }
    return op === 'newTab' ? list() : response(result);
  }
  function dispose() {
    disposed = true;
    const toFlush = new Set();
    for (const [partition, ses] of touchedPartitions) {
      cancelCookieFlush(partition);
      if (!clearing.has(partition) && !clearingPartitions.has(partition)) toFlush.add(ses);
    }
    touchedPartitions.clear();
    for (const group of groups.values()) {
      cancelCookieFlush(group.partition);
      if (!group.privateMode && !clearing.has(group.partition) && !clearingPartitions.has(group.partition)) {
        toFlush.add(group.ses);
      }
      closeGroup(group);
    }
    detach(false);
    parked.clear();
    if (live(parking)) {
      try { parking.close(); } catch {}
    }
    parking = null;
    if (stopOverlay && live(stopOverlay.webContents)) {
      try { stopOverlay.webContents.close({ waitForBeforeUnload: false }); } catch {}
    }
    stopOverlay = null;
    if (!toFlush.size) return Promise.resolve();
    return Promise.all([...toFlush].map(flushSession)).then(() => {});
  }
  return { run, layout, dispose, isFocused: () => !!(live(attached?.wc) && attached.wc.isFocused()) };
}

module.exports = { createBrowserViews, cleanUserAgent };
