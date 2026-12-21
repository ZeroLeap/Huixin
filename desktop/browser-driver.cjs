'use strict';

// Only the main process owns this driver. Commands are a fixed set of page
// operations; the renderer never receives an arbitrary CDP/evaluate channel.
const fs = require('node:fs');
const path = require('node:path');
const packaged = path.join(__dirname, '../backend/app/lib/browser-mcp.js');
const { BrowserSession, validateUrl } = require(fs.existsSync(packaged) ? packaged : '../app/lib/browser-mcp.js');

const labels = {
  navigate: '打开网页', back: '后退', forward: '前进', reload: '刷新网页',
  snapshot: '查看网页', screenshot: '截取页面', pick: '选择元素', viewport: '调整视口',
  click: '点击', type: '填写', press: '按键', hover: '悬停', drag: '拖动',
  clickAt: '点击', hoverAt: '悬停', dragAt: '拖动',
  select: '选择', wait: '等待页面', scroll: '滚动',
};
const stopped = () => Object.assign(new Error('浏览器操作已停止'), { code: 'BROWSER_STOPPED' });
const documentActions = new Set(['click', 'type', 'press', 'hover', 'drag', 'select', 'scroll', 'clickAt', 'hoverAt', 'dragAt', 'screenshot']);

async function captureFrame(contents, signal, hidden) {
  if (hidden) {
    contents.invalidate();
    // A hidden video layer can lag behind layout when the surface wakes.
    // Wait for a presented frame when possible, without seeking or pressing
    // Play. Paused and stalled players must not block the capture.
    await contents.executeJavaScriptInIsolatedWorld(1001, [{
      code: `(async () => {
        for (const video of document.querySelectorAll('video')) {
          if (video.paused || video.ended || !video.requestVideoFrameCallback) continue;
          const r = video.getBoundingClientRect();
          if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) continue;
          await new Promise(resolve => {
            const id = video.requestVideoFrameCallback(() => { clearTimeout(timer); resolve(); });
            const timer = setTimeout(() => { video.cancelVideoFrameCallback(id); resolve(); }, 150);
          });
          break;
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
        return true;
      })()`,
    }]);
    // The first invalidation may have painted the background before the
    // video layer was ready. Request a composite of the settled layout.
    if (signal?.aborted || contents.isDestroyed()) throw stopped();
    contents.invalidate();
  }
  if (signal?.aborted) throw stopped();
  const frame = await contents.capturePage(undefined, { stayAwake: true });
  if (signal?.aborted) throw stopped();
  if (frame.isEmpty()) throw Error('浏览器尚未绘制画面，请打开右栏后重试');
  return { data: frame.toPNG().toString('base64') };
}
// An unresponsive page may leave a CDP command hanging. Cancellation aborts
// this wait and prevents the next command; never replay an uncertain input.
async function bounded(signal, timeoutMs, start) {
  if (signal?.aborted) throw stopped();
  let timer, abort;
  const interrupted = new Promise((_, reject) => {
    abort = () => reject(stopped());
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => reject(new Error('浏览器操作超时，请检查页面状态')), timeoutMs);
  });
  try {
    return await Promise.race([start(), interrupted]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}
async function send(contents, method, params, signal, timeoutMs, visible) {
  const capture = method === 'Page.captureScreenshot' && typeof contents.capturePage === 'function';
  const hidden = capture && !visible?.();
  const wake = hidden && contents.getBackgroundThrottling?.();
  try {
    // A hidden guest can stall Page.captureScreenshot indefinitely. Electron
    // can request a frame from that guest without focusing the desktop window.
    if (wake) contents.setBackgroundThrottling(false);
    return await bounded(signal, timeoutMs, () => capture
      ? captureFrame(contents, signal, hidden)
      : contents.debugger.sendCommand(method, params));
  } finally {
    if (wake && !contents.isDestroyed()) contents.setBackgroundThrottling(true);
  }
}

// This function runs in a private JS world. Never inject selectors, typed
// content, session IDs, API addresses or any bridge into the displayed page.
function marker(x, y, label, rect, prev, meta) {
  if (!(document.documentElement instanceof HTMLElement)) return { glideMs: 0 };
  // Remove any prior pointer host synchronously before painting the next glide
  // frame so consecutive moves across isolated worlds look like one continuous cursor.
  document.documentElement.querySelectorAll(':scope > [data-mh-ai-pointer]').forEach(node => node.remove());
  const host = document.createElement('span');
  host.setAttribute('data-mh-ai-pointer', '1');
  host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important;overflow:clip!important';
  const overlay = host.attachShadow({ mode: 'closed' });
  document.documentElement.append(host);

  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rx = Math.max(2, Math.min(innerWidth - 2, Math.round(x)));
  const ry = Math.max(2, Math.min(innerHeight - 2, Math.round(y)));
  const lbl = String(label || '操作');
  const op = String((meta && meta.op) || '');
  const phase = String((meta && meta.phase) || '');
  const isClickOrType = /点击|填写|选择/.test(lbl) || ['click', 'clickAt', 'type', 'select'].includes(op);
  const isDrag = /拖动/.test(lbl) || ['drag', 'dragAt'].includes(op);
  const isScroll = /滚动/.test(lbl) || op === 'scroll';
  const isAction = isClickOrType || isDrag;
  const hasPrev = Boolean(prev && Number.isFinite(prev.x) && Number.isFinite(prev.y));
  const sx = hasPrev ? Math.max(2, Math.min(innerWidth - 2, Math.round(prev.x))) : Math.max(6, rx - 46);
  const sy = hasPrev ? Math.max(2, Math.min(innerHeight - 2, Math.round(prev.y))) : Math.min(innerHeight - 26, ry + 34);
  const dist = Math.hypot(rx - sx, ry - sy);
  const glideMs = reduced ? 0 : (isScroll ? 120 : (dist < 6 ? 110 : Math.round(Math.max(210, Math.min(430, 175 + dist * 0.44)))));
  const svgNS = 'http://www.w3.org/2000/svg';

  // Locally inspect the interactive element under (rx, ry) purely inside the page's
  // closed shadow DOM (never returned to host/MCP) for target halo + concise pill hint.
  let boxRect = (rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && rect.w > 4 && rect.h > 4) ? rect : null;
  let hint = '';
  try {
    const hit = document.elementFromPoint(rx, ry);
    const el = hit && hit.closest
      ? (hit.closest('button,a,input,textarea,select,[role="button"],[role="tab"],[role="link"],[role="menuitem"],[contenteditable="true"]') || hit)
      : null;
    if (el && el !== document.documentElement && el !== document.body) {
      if (!boxRect) {
        const br = el.getBoundingClientRect();
        if (br.width >= 8 && br.height >= 8 && br.width <= innerWidth * 0.85 && br.height <= innerHeight * 0.7) {
          boxRect = { x: Math.round(br.x), y: Math.round(br.y), w: Math.round(br.width), h: Math.round(br.height) };
        }
      }
      const isSecret = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'password';
      if (!isSecret) {
        const raw = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') ||
          (!['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) ? el.innerText : '') || '';
        const clean = String(raw).replace(/\s+/g, ' ').trim();
        if (clean) hint = clean.length > 14 ? clean.slice(0, 14) + '…' : clean;
      }
    }
  } catch (_) {}

  const scrollDir = isScroll ? ((meta && Number(meta.deltaY) < 0) ? '向上滚动' : '向下滚动') : '';
  const pillText = scrollDir || (hint ? lbl + ' · ' + hint : 'AI · ' + lbl);
  const hudText = scrollDir ? 'AI 正在' + scrollDir : (hint ? 'AI 正在' + lbl + '「' + hint + '」' : 'AI 正在' + lbl);

  // 1. Target element soft focus halo blooming right as the cursor arrives
  if (boxRect && !isScroll && !reduced) {
    const pad = 3;
    const box = document.createElement('span');
    box.style.cssText = 'position:absolute;left:' + Math.round(boxRect.x - pad) + 'px;top:' + Math.round(boxRect.y - pad) +
      'px;width:' + Math.round(boxRect.w + pad * 2) + 'px;height:' + Math.round(boxRect.h + pad * 2) +
      'px;border-radius:9px;border:1.5px solid rgba(99,132,255,.72);background:rgba(99,132,255,.10);' +
      'box-shadow:0 0 0 3px rgba(99,132,255,.16);pointer-events:none;box-sizing:border-box';
    overlay.append(box);
    box.animate([
      { opacity: 0, transform: 'scale(.97)' },
      { opacity: 1, transform: 'scale(1)', offset: .18 },
      { opacity: .88, transform: 'scale(1)', offset: .7 },
      { opacity: 0, transform: 'scale(1.015)' },
    ], { duration: 1120, delay: Math.max(0, glideMs - 70), easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
  }

  // 2. Subtle dashed drag trajectory trail from start point to destination
  if (isDrag && phase === 'dragEnd' && dist > 10 && !reduced) {
    const trail = document.createElementNS(svgNS, 'svg');
    trail.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none';
    const line = document.createElementNS(svgNS, 'line');
    line.setAttribute('x1', String(sx)); line.setAttribute('y1', String(sy));
    line.setAttribute('x2', String(rx)); line.setAttribute('y2', String(ry));
    line.setAttribute('stroke', 'rgba(99,132,255,.82)');
    line.setAttribute('stroke-width', '2.2');
    line.setAttribute('stroke-dasharray', '5 4');
    line.setAttribute('stroke-linecap', 'round');
    const startDot = document.createElementNS(svgNS, 'circle');
    startDot.setAttribute('cx', String(sx)); startDot.setAttribute('cy', String(sy));
    startDot.setAttribute('r', '4.5'); startDot.setAttribute('fill', '#181a1f');
    startDot.setAttribute('stroke', '#ffffff'); startDot.setAttribute('stroke-width', '1.7');
    trail.append(line, startDot);
    overlay.append(trail);
    trail.animate([{ opacity: .95 }, { opacity: .82, offset: .72 }, { opacity: 0 }], { duration: glideMs + 950, fill: 'both' });
  }

  // 3. Dedicated double concentric click/type ripple + tap flash synchronized at arrival (delay = glideMs)
  if (isAction && !reduced) {
    const tap = document.createElement('span');
    tap.style.cssText = 'position:absolute;left:' + (rx - 5) + 'px;top:' + (ry - 5) +
      'px;width:10px;height:10px;border-radius:999px;background:rgba(125,162,255,.92);' +
      'box-shadow:0 0 12px rgba(99,132,255,.7);pointer-events:none';
    const outer = document.createElement('span');
    outer.style.cssText = 'position:absolute;left:' + (rx - 19) + 'px;top:' + (ry - 19) +
      'px;width:38px;height:38px;border-radius:999px;border:1.5px solid rgba(99,132,255,.68);' +
      'background:radial-gradient(circle,rgba(99,132,255,.22) 0%,transparent 72%);pointer-events:none;box-sizing:border-box';
    const inner = document.createElement('span');
    inner.style.cssText = 'position:absolute;left:' + (rx - 12) + 'px;top:' + (ry - 12) +
      'px;width:24px;height:24px;border-radius:999px;border:2px solid rgba(255,255,255,.92);' +
      'background:rgba(99,132,255,.26);box-shadow:0 0 0 1px rgba(24,26,31,.35),0 0 14px rgba(99,132,255,.42);pointer-events:none;box-sizing:border-box';
    overlay.append(outer, inner, tap);
    tap.animate([
      { transform: 'scale(.4)', opacity: 0 },
      { transform: 'scale(1.25)', opacity: 1, offset: .28 },
      { transform: 'scale(.7)', opacity: 0 },
    ], { duration: 300, delay: glideMs, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
    inner.animate([
      { transform: 'scale(.28)', opacity: 0 },
      { transform: 'scale(.68)', opacity: .96, offset: .14 },
      { transform: 'scale(2.05)', opacity: 0 },
    ], { duration: 560, delay: glideMs, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
    outer.animate([
      { transform: 'scale(.38)', opacity: 0 },
      { transform: 'scale(.76)', opacity: .82, offset: .16 },
      { transform: 'scale(2.65)', opacity: 0 },
    ], { duration: 740, delay: glideMs + 55, easing: 'cubic-bezier(.16,1,.3,1)', fill: 'both' });
  } else if (isScroll && !reduced) {
    const wave = document.createElement('span');
    wave.style.cssText = 'position:absolute;left:' + (rx - 16) + 'px;top:' + (ry - 16) +
      'px;width:32px;height:32px;border-radius:999px;border:1.6px solid rgba(255,255,255,.78);' +
      'background:rgba(24,26,31,.26);box-shadow:0 0 0 1px rgba(24,26,31,.28);pointer-events:none;box-sizing:border-box';
    overlay.append(wave);
    const dy = (meta && Number(meta.deltaY) < 0) ? -14 : 14;
    wave.animate([
      { transform: 'translateY(0) scale(.55)', opacity: .88 },
      { transform: 'translateY(' + dy + 'px) scale(1.85)', opacity: 0 },
    ], { duration: 580, delay: glideMs, easing: 'cubic-bezier(.22,1,.36,1)', fill: 'both' });
  }

  // 4. Persistent flagship obsidian pointer with crisp white outline + smooth curved glide
  const dot = document.createElement('span');
  dot.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;will-change:transform,opacity';
  const cursor = document.createElementNS(svgNS, 'svg');
  cursor.setAttribute('width', '24');
  cursor.setAttribute('height', '26');
  cursor.setAttribute('viewBox', '0 0 21 23');
  cursor.style.cssText = 'display:block;transform-origin:3px 2px;filter:drop-shadow(0 3px 10px rgba(0,0,0,.55))';
  const ptr = document.createElementNS(svgNS, 'path');
  ptr.setAttribute('d', 'M2.6 1.9L17.8 12.6L10.8 13.6L14 19.9L10.9 21.3L7.7 15L2.6 19.2V1.9Z');
  ptr.setAttribute('fill', '#181a1f');
  ptr.setAttribute('stroke', '#ffffff');
  ptr.setAttribute('stroke-width', '2');
  ptr.setAttribute('stroke-linejoin', 'round');
  cursor.append(ptr);

  const badge = document.createElement('span');
  const flipX = rx > innerWidth - 195;
  const liftY = ry > innerHeight - 54;
  badge.style.cssText = 'position:absolute;' +
    (flipX ? 'right:6px;' : 'left:19px;') +
    (liftY ? 'bottom:6px;' : 'top:13px;') +
    'display:inline-flex;align-items:center;gap:6px;white-space:nowrap;max-width:236px;overflow:hidden;text-overflow:ellipsis;' +
    'font:500 12px/1.35 system-ui,-apple-system,sans-serif;letter-spacing:.01em;color:#f2f4f7;' +
    'background:rgba(24,26,31,.92);border:1px solid rgba(255,255,255,.16);border-radius:999px;padding:4.5px 11px 4.5px 9px;' +
    'box-shadow:0 8px 24px -4px rgba(0,0,0,.46),inset 0 1px 0 rgba(255,255,255,.08)';
  const pulse = document.createElement('span');
  pulse.style.cssText = 'width:6px;height:6px;border-radius:50%;background:#7da2ff;box-shadow:0 0 0 2.5px rgba(125,162,255,.28);flex-shrink:0';
  badge.append(pulse, document.createTextNode(pillText));
  dot.append(cursor, badge);
  overlay.append(dot);

  // 5. Top-center floating AI HUD with 2x2 four-dot pulse glyph
  const hud = document.createElement('span');
  hud.style.cssText = 'position:absolute;top:12px;left:50%;transform:translateX(-50%);display:inline-flex;align-items:center;gap:8px;' +
    'white-space:nowrap;max-width:min(360px,calc(100vw - 32px));overflow:hidden;text-overflow:ellipsis;' +
    'font:500 12px/1.35 system-ui,-apple-system,sans-serif;color:#eceef2;background:rgba(24,26,31,.88);' +
    'border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:5.5px 13px 5.5px 10px;' +
    'box-shadow:0 8px 24px -6px rgba(0,0,0,.44),inset 0 1px 0 rgba(255,255,255,.08);pointer-events:none';
  const grid = document.createElement('span');
  grid.style.cssText = 'display:grid;grid-template-columns:repeat(2,4px);gap:2.5px;flex-shrink:0';
  for (let i = 0; i < 4; i++) {
    const pip = document.createElement('span');
    pip.style.cssText = 'width:4px;height:4px;border-radius:50%;border:1px solid rgba(255,255,255,.85);box-sizing:border-box';
    if (!reduced) {
      pip.animate([{ opacity: .35, transform: 'scale(.82)' }, { opacity: 1, transform: 'scale(1.12)' }, { opacity: .35, transform: 'scale(.82)' }],
        { duration: 960, delay: i * 160, iterations: Infinity, easing: 'ease-in-out' });
    }
    grid.append(pip);
  }
  hud.append(grid, document.createTextNode(hudText));
  overlay.append(hud);

  // Build organic curved Bezier-like glide keyframes (start -> gentle arc midpoint -> arrival)
  const endPt = 'translate(' + (rx - 3) + 'px,' + (ry - 2) + 'px)';
  const startPt = 'translate(' + (sx - 3) + 'px,' + (sy - 2) + 'px)';
  const bow = (!reduced && dist > 36 && phase !== 'dragEnd') ? Math.min(26, dist * 0.12) : 0;
  const nx = dist > 0 ? -(ry - sy) / dist : 0;
  const ny = dist > 0 ? (rx - sx) / dist : 0;
  const mx = Math.round((sx + rx) / 2 + nx * bow);
  const my = Math.round((sy + ry) / 2 + ny * bow);
  const midPt = 'translate(' + (mx - 3) + 'px,' + (my - 2) + 'px)';

  dot.style.transform = endPt;
  if (!reduced && glideMs > 0) {
    dot.animate([
      { transform: startPt, opacity: hasPrev ? 1 : .25, easing: 'cubic-bezier(.25,.8,.25,1)' },
      { transform: midPt, opacity: 1, offset: .52, easing: 'cubic-bezier(.22,1,.36,1)' },
      { transform: endPt, opacity: 1 },
    ], { duration: glideMs, fill: 'both' });
  }
  if (isAction && !reduced) {
    cursor.animate(phase === 'dragStart' ? [
      { transform: 'scale(1)' },
      { transform: 'scale(.84)' },
    ] : [
      { transform: 'scale(1)' },
      { transform: 'scale(.80)', offset: .42 },
      { transform: 'scale(1)' },
    ], { duration: phase === 'dragStart' ? 140 : 250, delay: glideMs, easing: 'cubic-bezier(.22,1,.36,1)', fill: phase === 'dragStart' ? 'forwards' : 'none' });
  }
  // Action pill stays readable for ~2.5s after click then fades away cleanly, while the cursor
  // stays gently parked until the next move (or fades out cleanly after 12s of inactivity).
  badge.animate([
    { opacity: hasPrev ? .95 : 0 },
    { opacity: 1, offset: .08 },
    { opacity: 1, offset: .84 },
    { opacity: 0 },
  ], { duration: glideMs + 2600, fill: 'both' });
  hud.animate(reduced ? [{ opacity: 1 }, { opacity: 1, offset: .92 }, { opacity: 0 }] : [
    { transform: 'translate(-50%,-5px)', opacity: 0, easing: 'cubic-bezier(.22,1,.36,1)' },
    { transform: 'translate(-50%,0)', opacity: 1, offset: .04 },
    { transform: 'translate(-50%,0)', opacity: 1, offset: .94 },
    { transform: 'translate(-50%,-4px)', opacity: 0 },
  ], { duration: 11800, fill: 'both' });

  // Gentle idle fade-out after 16s of silence if no further AI actions follow
  const idleTimer = setTimeout(() => {
    if (!host.isConnected) return;
    if (reduced) { host.remove(); return; }
    host.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 280, fill: 'forwards' }).onfinish = () => host.remove();
    setTimeout(() => host.remove(), 320);
  }, 16000);
  host.mhTimer = idleTimer;
  return { glideMs };
}

class PageAction extends BrowserSession {
  constructor(driver, op, context) {
    super({ timeoutMs: 15000 });
    this.driver = driver;
    this.op = op;
    this.context = context;
    this.ai = context.actor === 'ai';
    if (documentActions.has(op)) this.documentId = driver.hooks.getDocumentId();
    const signal = this.ai ? driver.ai.signal : driver.lifetime.signal;
    this.signal = context.signal ? AbortSignal.any([signal, context.signal]) : signal;
  }
  check() {
    const { driver, context } = this;
    if (driver.disposed || driver.contents.isDestroyed() || this.signal.aborted ||
        context.checkActive?.() === false) throw stopped();
  }
  sameDocument() {
    return this.documentId === this.driver.hooks.getDocumentId();
  }
  checkDocument() {
    if (!this.sameDocument()) throw Object.assign(new Error('页面已切换，请重新读取页面快照'), {
      code: 'BROWSER_DOCUMENT_CHANGED',
    });
  }
  async start() { this.check(); } // The WebContentsView is already the target.
  allowed(url) {
    const valid = validateUrl(url);
    if (!this.driver.hooks.allowURL(valid)) throw new Error('此地址不允许在对话浏览器中打开');
    return valid;
  }
  async ensureWebPage() {
    this.check();
    this.allowed(this.driver.contents.getURL());
  }
  // Normal page loads, reloads, history navigation and read-only inspection use
  // the guest's own session without attaching a debugger. A script redirect can
  // replace the first loader before its DOM is ready.
  async waitNativeNavigation(trigger, { matchInPageUrl } = {}) {
    const { contents } = this.driver;
    this.check();
    let timer, committed = false;
    const events = new Map();
    try {
      await bounded(this.signal, this.timeoutMs, () => new Promise((resolve, reject) => {
        const ready = () => {
          clearTimeout(timer);
          timer = setTimeout(resolve, 100);
        };
        const failed = code => reject(new Error('网页导航失败（' + code + '）'));
        events.set('did-start-navigation', (event, target, same, main) => {
          if ((target?.isMainFrame ?? event?.isMainFrame ?? main) &&
              !(target?.isSameDocument ?? event?.isSameDocument ?? same)) {
            committed = false;
            clearTimeout(timer);
          }
        });
        events.set('did-navigate', () => { committed = true; });
        events.set('dom-ready', () => { if (committed) ready(); });
        // Hash-only or SPA history updates have no dom-ready event.
        events.set('did-navigate-in-page', (event, target, main) => {
          const isMain = (event?.isMainFrame ?? target?.isMainFrame ?? main) !== false;
          const href = typeof target === 'string' ? target : target?.url || event?.url;
          if (isMain && (!matchInPageUrl || href === matchInPageUrl)) ready();
        });
        events.set('did-fail-load', (_event, code, _reason, _url, main) => {
          if (main && code !== -3) failed(code);
        });
        for (const [name, listener] of events) contents.on(name, listener);
        Promise.resolve().then(trigger).catch(error => {
          // A replacement navigation may cancel the original request. Only a
          // subsequent main document becoming ready can complete this wait.
          if (error?.code !== 'ERR_ABORTED' && error?.errno !== -3) failed(error?.code || error?.message || '加载失败');
        });
      }));
    } finally {
      clearTimeout(timer);
      for (const [name, listener] of events) contents.removeListener(name, listener);
    }
    return this.snapshot();
  }
  async navigate(url) {
    return this.waitNativeNavigation(() => this.driver.contents.loadURL(url), { matchInPageUrl: url });
  }
  async reload() {
    if (!this.nativeRead) return super.reload();
    await this.ensureWebPage();
    return this.waitNativeNavigation(() => this.driver.contents.reload());
  }
  async history(direction) {
    if (!this.nativeRead) return super.history(direction);
    await this.ensureWebPage();
    const { contents } = this.driver;
    const nav = contents.navigationHistory;
    if (nav && typeof nav.getActiveIndex === 'function' && typeof nav.getEntryAtIndex === 'function') {
      const targetIndex = nav.getActiveIndex() + direction;
      const entry = targetIndex >= 0 ? nav.getEntryAtIndex(targetIndex) : null;
      if (!entry || !/^https?:/.test(entry.url || '')) {
        throw new Error(direction < 0 ? '没有可后退的网页' : '没有可前进的网页');
      }
      const targetUrl = this.allowed(entry.url);
      return this.waitNativeNavigation(() => (direction < 0 ? nav.goBack() : nav.goForward()), { matchInPageUrl: targetUrl });
    }
    const canGo = direction < 0 ? contents.canGoBack?.() : contents.canGoForward?.();
    if (!canGo) throw new Error(direction < 0 ? '没有可后退的网页' : '没有可前进的网页');
    return this.waitNativeNavigation(() => (direction < 0 ? contents.goBack() : contents.goForward()));
  }
  async evaluate(expression) {
    if (!this.nativeRead) return super.evaluate(expression);
    const { contents, hooks } = this.driver;
    this.check();
    this.allowed(contents.getURL());
    const documentId = hooks.getDocumentId();
    const value = await bounded(this.signal, this.timeoutMs, () =>
      contents.executeJavaScriptInIsolatedWorld(1002, [{ code: expression }]));
    this.check();
    if (documentId !== hooks.getDocumentId()) throw Object.assign(new Error('页面已切换，请重新读取页面快照'), {
      code: 'BROWSER_DOCUMENT_CHANGED',
    });
    return value;
  }
  async command(method, params = {}) {
    this.check();
    const { contents } = this.driver;
    if (method === 'Page.navigateToHistoryEntry') {
      const history = await this.command('Page.getNavigationHistory');
      this.allowed(history.entries.find(e => e.id === params.entryId)?.url);
      this.targetEntryId = params.entryId;
    }
    if (method === 'Runtime.evaluate') {
      const info = await this.command('Page.getFrameTree');
      this.allowed(info.frameTree.frame.url);
      const world = await this.command('Page.createIsolatedWorld', {
        frameId: info.frameTree.frame.id, worldName: 'huixin-browser',
      });
      if (!Number.isInteger(world.executionContextId) || world.executionContextId <= 0)
        throw new Error('无法创建隔离的页面操作环境');
      if (documentActions.has(this.op)) this.checkDocument();
      params = { ...params, contextId: world.executionContextId };
    }
    if (method.startsWith('Input.')) {
      if (params.type === 'mouseWheel')
        await this.indicate({ x: params.x, y: params.y, deltaY: params.deltaY });
      else if (['drag', 'dragAt'].includes(this.op) && params.type === 'mouseReleased')
        await this.indicate({ x: params.x, y: params.y, phase: 'dragEnd' });
      // Check immediately before dispatch, including after painting the marker.
      // A successful Enter may itself navigate before keyUp. Don't send the
      // trailing event into the new document or ask the caller to replay it.
      this.check();
      if (this.op === 'press' && params.type === 'keyUp' && !this.sameDocument()) return {};
      this.checkDocument();
      this.allowed(contents.getURL());
      if (params.type === 'mousePressed') this.buttonDown = true;
      if (params.type === 'mouseReleased') this.buttonDown = false;
    }
    const response = await send(contents, method, params, this.signal, this.timeoutMs, this.driver.hooks.visible);
    this.check();
    if (this.op === 'screenshot') this.checkDocument();
    return response;
  }
  async pause(ms) {
    if (!ms || ms <= 0) return;
    this.check();
    await new Promise((resolve, reject) => {
      const onAbort = () => { clearTimeout(timer); reject(stopped()); };
      const timer = setTimeout(() => {
        this.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      this.signal.addEventListener('abort', onAbort, { once: true });
    });
    this.check();
    if (documentActions.has(this.op)) this.checkDocument();
  }
  async checkPoints(op, args, expectedViewport) {
    const points = await super.checkPoints(op, args, expectedViewport);
    await this.indicate({ ...points[0], phase: op === 'dragAt' ? 'dragStart' : '' });
    return points;
  }
  async indicate({ x, y, rect, deltaY, phase } = {}) {
    if (!this.ai) return;
    this.check();
    const actionLabel = labels[this.op];
    this.driver.hooks.onAction?.({ op: this.op, actionLabel, x, y, rect });
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const docId = this.driver.hooks.getDocumentId();
    const prev = this.driver.lastPointer && this.driver.lastPointer.documentId === docId
      ? { x: this.driver.lastPointer.x, y: this.driver.lastPointer.y }
      : null;
    const safeRect = rect && Number.isFinite(rect.x) && Number.isFinite(rect.y) && Number.isFinite(rect.width) && Number.isFinite(rect.height)
      ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
      : null;
    const meta = {
      op: this.op,
      ...(Number.isFinite(deltaY) ? { deltaY: Math.round(deltaY) } : {}),
      ...(phase ? { phase: String(phase) } : {}),
    };
    const res = await this.evaluate('(' + marker.toString() + ')(' + x + ',' + y + ',' + JSON.stringify(actionLabel) + ',' + JSON.stringify(safeRect) + ',' + JSON.stringify(prev) + ',' + JSON.stringify(meta) + ')');
    this.driver.lastPointer = { x, y, documentId: docId };
    // Synchronize the real click/input to fire right as the visible cursor finishes gliding onto the target.
    const glideMs = Number.isFinite(res?.glideMs) ? Math.max(0, Math.min(460, Math.round(res.glideMs))) : 0;
    const impactHoldMs = ['click', 'clickAt', 'type', 'select'].includes(this.op) ? 90 : 0;
    if ((glideMs > 0 || impactHoldMs > 0) && this.driver.hooks.visible?.()) {
      await this.pause(glideMs + impactHoldMs);
    }
  }
  async element(selector, action) {
    const { data, rect } = await super.element(selector, `
      const data = (() => { ${action} })();
      return { data, rect: { x:r.x, y:r.y, width:r.width, height:r.height } };
    `);
    // A select's change handler may already have navigated.
    if (this.sameDocument()) await this.indicate({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, rect, phase: this.op === 'drag' ? 'dragStart' : '' });
    return data;
  }
  async invoke(args) {
    const op = this.op;
    if (!Object.hasOwn(labels, op)) throw new Error('不支持的页面操作');
    this.check();
    // A read (including the automatic snapshot after input) must not replace
    // the pointer event with a second, coordinate-free activity notification.
    if (op !== 'snapshot' && op !== 'screenshot') await this.indicate();
    if (op === 'navigate') return this.navigate(this.allowed(args.url));
    if (op === 'snapshot') return this.snapshot();
    if (op === 'screenshot') return this.screenshot();
    if (op === 'pick') return this.pick(args.x, args.y);
    if (op === 'viewport') return this.viewport(args.mode);
    if (op === 'scroll') return this.scroll(args.deltaX, args.deltaY);
    if (op === 'press') return this.press(args.key);
    if (op === 'click' || op === 'hover') return this[op](args.selector);
    if (op === 'clickAt' || op === 'hoverAt') return this[op](args.x, args.y, args.expectedViewport);
    if (op === 'dragAt') return this.dragAt(args.x, args.y, args.targetX, args.targetY, args.expectedViewport);
    if (op === 'type') return this.type(args.selector, args.text);
    if (op === 'drag') return this.drag(args.selector, args.targetSelector);
    if (op === 'select') return this.select(args.selector, args.value);
    if (op === 'wait') return this.wait(args.selector, args.timeoutMs);
    return this[op]();
  }
  async waitReady(previousLoader) {
    // Unlike the headless driver, this instance receives no loading events.
    // Wait for history to commit before checking document.readyState.
    if (this.targetEntryId != null) {
      const deadline = Date.now() + this.timeoutMs;
      for (;;) {
        const history = await this.command('Page.getNavigationHistory');
        if (history.entries[history.currentIndex]?.id === this.targetEntryId) break;
        if (Date.now() >= deadline) throw new Error('页面历史切换超时，请检查当前网页');
        await new Promise(resolve => setTimeout(resolve, 80));
      }
    }
    this.loading = false;
    return super.waitReady(previousLoader);
  }
}

function makeDriver(contents, hooks) {
  const driver = { contents, hooks, lifetime: new AbortController(), ai: new AbortController(), disposed: false, lastPointer: null };
  const cdp = contents.debugger;
  let attached = false, mobile = false, running = 0;
  const clearVisuals = () => {
    driver.lastPointer = null;
    if (driver.disposed || contents.isDestroyed()) return;
    if (typeof contents.executeJavaScriptInIsolatedWorld !== 'function') return;
    contents.executeJavaScriptInIsolatedWorld(1001, [{
      code: `(() => {
        document.documentElement?.querySelectorAll(':scope > [data-mh-ai-pointer], :scope > [data-mh-ai-hud]').forEach(el => {
          clearTimeout(el.mhTimer);
          if (typeof el.animate === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
            el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, fill: 'forwards' }).onfinish = () => el.remove();
            setTimeout(() => el.remove(), 220);
          } else el.remove();
        });
      })()`,
    }]).catch(() => {});
  };
  const stopAI = () => { driver.ai.abort(); driver.ai = new AbortController(); clearVisuals(); };
  const detached = () => {
    if (!attached) return;
    attached = false;
    mobile = false;
    stopAI();
    driver.lifetime.abort();
    driver.lifetime = new AbortController();
  };
  cdp.on('detach', detached);
  return {
    async run(op, args = {}, context = {}) {
      const action = new PageAction(driver, op, context);
      action.check();
      const canNativeRead = typeof contents.executeJavaScriptInIsolatedWorld === 'function';
      const canNativeNav = canNativeRead && typeof contents.loadURL === 'function';
      const canNativeHistory = canNativeNav && (
        typeof contents.navigationHistory?.getActiveIndex === 'function' ||
        typeof contents.canGoBack === 'function'
      );
      action.nativeRead = canNativeRead && (
        op === 'snapshot' ||
        (op === 'screenshot' && typeof contents.capturePage === 'function') ||
        (op === 'navigate' && canNativeNav) ||
        (op === 'reload' && canNativeNav && typeof contents.reload === 'function') ||
        ((op === 'back' || op === 'forward') && canNativeHistory)
      );
      if (!attached && cdp.isAttached()) throw new Error('此网页已由其他调试器连接');
      if (!attached && !action.nativeRead) {
        cdp.attach('1.3');
        attached = true;
      }
      const emulateFocus = op === 'type' || op === 'press';
      running++;
      try {
        if (emulateFocus) await action.command('Emulation.setFocusEmulationEnabled', { enabled: true });
        const result = await action.invoke(args);
        if (op === 'viewport') mobile = args.mode === 'mobile';
        return result;
      } finally {
        try {
          if (attached && !contents.isDestroyed()) {
            if (action.buttonDown && action.sameDocument()) await send(contents, 'Input.dispatchMouseEvent',
              { type: 'mouseReleased', x: -1, y: -1, button: 'left' }, undefined, 750);
            if (emulateFocus) await send(contents, 'Emulation.setFocusEmulationEnabled', { enabled: false }, undefined, 750);
          }
        } finally {
          running--;
          // Device emulation is scoped to the debugger session. Keep only
          // that explicit mode attached while the user controls the page.
          if (!running && !mobile && attached && !contents.isDestroyed() && cdp.isAttached()) {
            attached = false;
            cdp.detach();
          }
        }
      }
    },
    stopAI,
    clearVisuals,
    dispose() {
      if (driver.disposed) return;
      driver.disposed = true;
      driver.ai.abort();
      driver.lifetime.abort();
      cdp.removeListener('detach', detached);
      if (attached && !contents.isDestroyed() && cdp.isAttached()) cdp.detach();
    },
  };
}

module.exports = { makeDriver };
