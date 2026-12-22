'use strict';
// 彗心桌面壳：Windows 自绘标题栏与托盘、macOS 原生菜单与 Dock、断连恢复和目录选择。
// 开发模式由 tools/start-huixin-app.ps1 管后端；免安装版由 packaged-entry 管理独立后台。
// 参数：--url=<地址>（开发模式默认 8809）  --shot=<png 路径>（截图后退出，用于验收）  --dark
const {
  app,
  BrowserWindow,
  ipcMain,
  shell,
  nativeTheme,
  Tray,
  Menu,
  dialog,
  nativeImage,
  clipboard,
  screen,
  powerMonitor,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const { Buffer: NodeBuffer } = require('node:buffer');
const isMac = process.platform === 'darwin';
const quitLabel = app.isPackaged ? '退出桌面端' : '完全退出彗心';

const arg = (k) => { const a = process.argv.find((x) => x.startsWith('--' + k + '=')); return a ? a.slice(k.length + 3) : null; };
const has = (k) => process.argv.includes('--' + k);
// A pending window has no trusted origin until the launcher's identity checks
// succeed. Never navigate to a default port while waiting.
const pendingDevHost = !app.isPackaged && (has('pending-host') || arg('pending-host') !== null);
let appUrl = null, origin = null;
let hostOwner = null;
let hostAuthToken = null;
let hostBootstrapIssuer = null;
let pendingBootstrapPath = null;
function bindAppUrl(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || parsed.port === '0' ||
      parsed.username || parsed.password || parsed.pathname !== '/') {
    throw new Error('HUIXIN_LOOPBACK_ORIGIN_REQUIRED');
  }
  appUrl = url;
  origin = parsed.origin;
}
if (!pendingDevHost && (arg('url') || !app.isPackaged)) bindAppUrl(arg('url') || 'http://127.0.0.1:8809/');
const sameOrigin = (url) => { try { return new URL(url).origin === origin; } catch { return false; } };
const displayError = (error) => String(error.code || error.message).replace(/^MH_/, 'HUIXIN_');
const shotPath = arg('shot');
const root = path.resolve(__dirname, '..');
const BAR_H = 44;
const COLORS = {
  light: { color: '#dedfe3', symbolColor: '#1c1d20' },
  dark: { color: '#0b0b0d', symbolColor: '#e4e4e8' },
};
const VALID_CLOSE_BEHAVIORS = new Set(['ask', 'tray', 'quit']);
const VALID_THEME_SOURCES = new Set(['light', 'dark', 'system']);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

// 与独立后台共用同一目录选择器，避免把 Local 和 Roaming 下的配置混用。
const profileRoot = app.isPackaged
  ? (arg('data-root') || require('./packaged-entry.cjs').resolveDataRoot(process.argv, root))
  : path.join(root, '.mh-local-app');
const userDataDir = path.join(profileRoot, shotPath ? 'desktop-shot-profile' : 'desktop-profile');
app.setPath('userData', userDataDir);
if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
  app.setAppUserModelId('com.huixin.desktop');
}

const ownsWindow = Boolean(shotPath) || app.requestSingleInstanceLock();
if (!ownsWindow) { app.quit(); }

const PREFS_FILE = path.join(userDataDir, 'desktop-prefs.json');
let prefs = { closeBehavior: 'ask', trayNoticeShown: false, bounds: null, overlay: null };
let win = null;
let htmlFullscreenWindow = null;
let browserHost = null;
let tray = null;
let isQuitting = false;
let macWindowHidden = false;
let pendingMacAction = null;
let isDarkTheme = has('dark') || Boolean(nativeTheme && nativeTheme.shouldUseDarkColors);
let currentOverlay = {
  dark: isDarkTheme,
  themeSource: isDarkTheme ? 'dark' : 'system',
  color: COLORS[isDarkTheme ? 'dark' : 'light'].color,
  symbolColor: COLORS[isDarkTheme ? 'dark' : 'light'].symbolColor,
  height: BAR_H,
};
let transientOverlay = null;
let rendererReady = false;
let showingRecovery = false;
let reconnectTimer = null;
let blankWatchdogTimer = null;
let blankRecoveryCount = 0;
let closePromptPending = false;
let closePromptFallbackTimer = null;
let boundsSaveTimer = null;
let trayStatus = { running: 0, waiting: 0 };
const crashTimestamps = [];

const alive = (obj) => Boolean(obj && (typeof obj.isDestroyed !== 'function' || !obj.isDestroyed()));

function clearTimer(timer) {
  if (timer && typeof clearTimeout === 'function') clearTimeout(timer);
  return null;
}

function sanitizeBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const width = Math.round(Number(raw.width));
  const height = Math.round(Number(raw.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 900 || height < 600) return null;
  const out = { width: Math.min(width, 3840), height: Math.min(height, 2160), maximized: raw.maximized === true };
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (Number.isFinite(x) && Number.isFinite(y)) {
    out.x = Math.round(x);
    out.y = Math.round(y);
  }
  return out;
}

function clampBoundsToScreen(bounds) {
  if (!bounds || typeof bounds.x !== 'number' || typeof bounds.y !== 'number') return bounds;
  if (!screen || typeof screen.getDisplayMatching !== 'function') return bounds;
  try {
    const area = screen.getDisplayMatching({
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    }).workArea;
    if (!area) return bounds;
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    const x = Math.max(area.x, Math.min(bounds.x, area.x + area.width - Math.min(width, 240)));
    const y = Math.max(area.y, Math.min(bounds.y, area.y + area.height - Math.min(height, 120)));
    return { ...bounds, width, height, x, y };
  } catch {
    return bounds;
  }
}

function sanitizeOverlay(raw, fallbackDark = isDarkTheme) {
  const dark = typeof raw === 'boolean'
    ? raw
    : (raw && typeof raw === 'object' && typeof raw.dark === 'boolean' ? raw.dark : Boolean(fallbackDark));
  const base = COLORS[dark ? 'dark' : 'light'];
  const srcObj = raw && typeof raw === 'object' ? raw : {};
  const color = typeof srcObj.color === 'string' && HEX_COLOR_RE.test(srcObj.color.trim())
    ? srcObj.color.trim().toLowerCase()
    : base.color;
  const symbolColor = typeof srcObj.symbolColor === 'string' && HEX_COLOR_RE.test(srcObj.symbolColor.trim())
    ? srcObj.symbolColor.trim().toLowerCase()
    : base.symbolColor;
  const hNum = Math.round(Number(srcObj.height));
  const height = Number.isFinite(hNum) && hNum >= 28 && hNum <= 64 ? hNum : BAR_H;
  const themeSource = typeof srcObj.themePref === 'string' && VALID_THEME_SOURCES.has(srcObj.themePref)
    ? srcObj.themePref
    : (typeof srcObj.themeSource === 'string' && VALID_THEME_SOURCES.has(srcObj.themeSource)
      ? srcObj.themeSource
      : (dark ? 'dark' : 'light'));
  return { dark, themeSource, color, symbolColor, height };
}

function applyTitleBarOverlay(forceRepaint = false) {
  if (nativeTheme && VALID_THEME_SOURCES.has(currentOverlay.themeSource)) {
    try { nativeTheme.themeSource = currentOverlay.themeSource; } catch {}
  }
  // Electron hides the native caption during HTML fullscreen. Keep the latest
  // theme in memory, but don't invalidate the caption over the playing video.
  if (!alive(win) || htmlFullscreenWindow === win) return;
  const activeBar = transientOverlay || currentOverlay;
  const opts = {
    color: activeBar.color,
    symbolColor: activeBar.symbolColor,
    height: activeBar.height,
  };
  try {
    // On Windows WCO (Electron 33), changing only color on a visible/maximized window can leave
    // stale caption-button paint until layout invalidates; a synchronous 1px height cycle flushes it.
    if (forceRepaint && process.platform === 'win32' && typeof win.setTitleBarOverlay === 'function') {
      const nudgeH = opts.height > 32 ? opts.height - 1 : opts.height + 1;
      win.setTitleBarOverlay({ ...opts, height: nudgeH });
    }
    if (!isMac) win.setTitleBarOverlay(opts);
    win.setBackgroundColor(currentOverlay.color);
  } catch { /* 旧版本不支持时忽略 */ }
}

function loadPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      prefs = {
        closeBehavior: VALID_CLOSE_BEHAVIORS.has(raw.closeBehavior) ? raw.closeBehavior : 'ask',
        trayNoticeShown: raw.trayNoticeShown === true,
        bounds: sanitizeBounds(raw.bounds),
        overlay: raw.overlay && typeof raw.overlay === 'object' ? sanitizeOverlay(raw.overlay) : null,
      };
    }
  } catch {
    prefs = { closeBehavior: 'ask', trayNoticeShown: false, bounds: null, overlay: null };
  }
  return prefs;
}

function publicPrefs() {
  return { closeBehavior: prefs.closeBehavior, trayNoticeShown: prefs.trayNoticeShown };
}

function savePrefsToDisk() {
  if (shotPath) return;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    const tmp = `${PREFS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(prefs, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, PREFS_FILE);
  } catch {
    try { fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2) + '\n', 'utf8'); } catch {}
  }
}

function updatePrefs(patch) {
  if (!patch || typeof patch !== 'object') return publicPrefs();
  let changed = false;
  if (typeof patch.closeBehavior === 'string' && VALID_CLOSE_BEHAVIORS.has(patch.closeBehavior) && patch.closeBehavior !== prefs.closeBehavior) {
    prefs.closeBehavior = patch.closeBehavior;
    changed = true;
  }
  if (typeof patch.trayNoticeShown === 'boolean' && patch.trayNoticeShown !== prefs.trayNoticeShown) {
    prefs.trayNoticeShown = patch.trayNoticeShown;
    changed = true;
  }
  if (patch.bounds !== undefined) {
    const clean = sanitizeBounds(patch.bounds);
    if (clean) {
      prefs.bounds = clean;
      changed = true;
    }
  }
  if (changed) {
    savePrefsToDisk();
    refreshTrayMenu();
    if (alive(win) && alive(win.webContents)) {
      try { win.webContents.send('mh-desktop:prefs', publicPrefs()); } catch {}
    }
  }
  return publicPrefs();
}

function captureWindowBounds() {
  if (!alive(win) || shotPath || htmlFullscreenWindow === win || win.isFullScreen?.()) return;
  try {
    const maximized = typeof win.isMaximized === 'function' && win.isMaximized();
    const rect = typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds();
    if (rect && rect.width >= 900 && rect.height >= 600) {
      prefs.bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, maximized };
      savePrefsToDisk();
    }
  } catch {}
}

function scheduleBoundsSave() {
  boundsSaveTimer = clearTimer(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    captureWindowBounds();
  }, 350);
}

function resolveIconPath() {
  if (process.platform === 'win32') {
    const ico = path.join(__dirname, 'icon.ico');
    if (fs.existsSync(ico)) return ico;
  }
  const png = path.join(__dirname, 'icon.png');
  return fs.existsSync(png) ? png : null;
}

function createTrayIcon() {
  const iconPath = resolveIconPath();
  if (iconPath && nativeImage && typeof nativeImage.createFromPath === 'function') {
    const img = nativeImage.createFromPath(iconPath);
    if (img && typeof img.isEmpty === 'function' && !img.isEmpty()) {
      if (iconPath.endsWith('.ico')) return img;
      return typeof img.resize === 'function' ? img.resize({ width: 32, height: 32, quality: 'best' }) : img;
    }
  }
  return iconPath || (nativeImage && typeof nativeImage.createEmpty === 'function' ? nativeImage.createEmpty() : undefined);
}

function trayTooltipText() {
  const parts = ['彗心'];
  if (trayStatus.running > 0) parts.push(`${trayStatus.running} 个任务运行中`);
  if (trayStatus.waiting > 0) parts.push(`${trayStatus.waiting} 项待处理`);
  if (parts.length === 1) parts.push('后台运行中');
  return parts.join(' · ');
}

function refreshTrayTooltip() {
  if (tray && typeof tray.setToolTip === 'function') {
    try { tray.setToolTip(trayTooltipText()); } catch {}
  }
}

function sendAction(action) {
  if (alive(win) && alive(win.webContents)) {
    try { win.webContents.send('mh-desktop:action', String(action)); } catch {}
  }
}

function readProfileHostOwner() {
  if (!app.isPackaged || !appUrl || !profileRoot || hostOwner) return hostOwner;
  try {
    const recordFile = path.join(profileRoot, 'standalone-instance.json');
    if (!fs.existsSync(recordFile)) return null;
    const saved = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    const targetPort = Number(new URL(appUrl).port);
    if (saved && saved.port === targetPort && typeof saved.owner === 'string' && /^[a-f0-9]{64}$/.test(saved.owner)) {
      hostOwner = saved.owner;
      return hostOwner;
    }
  } catch {}
  return null;
}

function requestHostAuthBootstrap(port, owner, nextPath = '/', timeoutMs = 2500) {
  if (!port || !owner || !/^[a-f0-9]{64}$/.test(owner)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    try {
      const safeNext = typeof nextPath === 'string' && nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/';
      const route = safeNext === '/' ? '/_mh/standalone-identity' : `/_mh/standalone-identity?next=${encodeURIComponent(safeNext)}`;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: route,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'X-MH-Owner': owner,
          'X-MH-Auth-Bootstrap': '1',
          'Content-Length': '0',
        },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { if (body.length < 4096) body += chunk; });
        res.once('end', () => {
          if (res.statusCode !== 200) return done(null);
          try {
            const data = JSON.parse(body);
            done(data && data.ok === true ? {
              authToken: typeof data.authToken === 'string' ? data.authToken : null,
              bootstrapPath: typeof data.bootstrapPath === 'string' ? data.bootstrapPath : null,
            } : null);
          } catch {
            done(null);
          }
        });
        res.once('error', () => done(null));
      });
      req.once('timeout', () => { req.destroy(); done(null); });
      req.once('error', () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });
}

function hasHostAuthBootstrap() {
  return Boolean(hostBootstrapIssuer || pendingBootstrapPath || hostOwner || readProfileHostOwner());
}

async function resolveWorkspaceLoadUrl() {
  if (!appUrl) return null;
  if (typeof hostBootstrapIssuer === 'function') {
    const boot = hostBootstrapIssuer('/');
    if (boot && typeof boot.path === 'string' && boot.path.startsWith('/')) {
      return new URL(boot.path, appUrl).href;
    }
  }
  if (pendingBootstrapPath) {
    const next = pendingBootstrapPath;
    pendingBootstrapPath = null;
    if (next.startsWith('/')) return new URL(next, appUrl).href;
  }
  const owner = hostOwner || readProfileHostOwner();
  if (owner) {
    try {
      const targetPort = Number(new URL(appUrl).port);
      const auth = await requestHostAuthBootstrap(targetPort, owner, '/');
      if (auth?.authToken) hostAuthToken = auth.authToken;
      if (auth?.bootstrapPath && auth.bootstrapPath.startsWith('/')) {
        return new URL(auth.bootstrapPath, appUrl).href;
      }
    } catch {}
  }
  return appUrl;
}

function probeHealth(timeoutMs = 1200) {
  if (!appUrl) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (val) => { if (!settled) { settled = true; resolve(val); } };
    try {
      const target = new URL('/api/health', appUrl);
      const req = http.get({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        timeout: timeoutMs,
        headers: {
          'Cache-Control': 'no-store',
          ...(hostAuthToken ? { 'X-Huixin-Token': hostAuthToken } : {}),
        },
      }, (res) => {
        let body = '';
        res.on('data', (chunk) => { if (body.length < 32768) body += chunk; });
        res.once('end', () => {
          if (res.statusCode !== 200) return done(null);
          try {
            const data = JSON.parse(body);
            done(data && data.ok === true ? data : null);
          } catch {
            done(null);
          }
        });
        res.once('error', () => done(null));
      });
      req.once('timeout', () => { req.destroy(); done(null); });
      req.once('error', () => done(null));
    } catch {
      done(null);
    }
  });
}

function requestBackendFlush(timeoutMs = 1200) {
  if (!appUrl) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const target = new URL('/api/app/flush', appUrl);
      const payload = JSON.stringify({});
      const req = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          'Origin': origin,
          'Sec-Fetch-Site': 'same-origin',
          ...(hostAuthToken ? { 'X-Huixin-Token': hostAuthToken } : {}),
        },
      }, (res) => {
        res.resume();
        res.once('end', () => done(res.statusCode >= 200 && res.statusCode < 300));
        res.once('error', () => done(false));
      });
      req.once('timeout', () => { req.destroy(); done(false); });
      req.once('error', () => done(false));
      req.end(payload);
    } catch {
      done(false);
    }
  });
}

function requestBackendShutdown(force, timeoutMs = 800) {
  if (!appUrl) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const target = new URL('/api/app/shutdown', appUrl);
      const payload = JSON.stringify({ force: force === true });
      const req = http.request({
        hostname: target.hostname,
        port: target.port || 80,
        path: target.pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          'Origin': origin,
          'Sec-Fetch-Site': 'same-origin',
          ...(hostAuthToken ? { 'X-Huixin-Token': hostAuthToken } : {}),
        },
      }, (res) => {
        res.resume();
        res.once('end', () => done(res.statusCode >= 200 && res.statusCode < 300));
        res.once('error', () => done(false));
      });
      req.once('timeout', () => { req.destroy(); done(false); });
      req.once('error', () => done(false));
      req.end(payload);
    } catch {
      done(false);
    }
  });
}

function recoveryHtml(headline, detail, dark) {
  const bg = dark ? '#0b0b0d' : '#dedfe3';
  const card = dark ? '#19191d' : '#f8f9fa';
  const border = dark ? 'rgba(255,255,255,0.08)' : 'rgba(28,27,25,0.09)';
  const text1 = dark ? '#e4e4e8' : '#1c1d20';
  const text2 = dark ? '#9a9aa6' : '#5f626a';
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>彗心</title>'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><style>'
    + '*{box-sizing:border-box}html,body{margin:0;height:100%;font:14px/1.6 "Segoe UI","PingFang SC",system-ui,sans-serif;background:' + bg + ';color:' + text1 + ';overflow:hidden}'
    + '.bar{position:fixed;inset:0 0 auto 0;height:40px;-webkit-app-region:drag}'
    + '.wrap{height:100%;display:grid;place-items:center;padding:24px}'
    + '.card{width:min(420px,100%);padding:28px 28px 24px;border-radius:18px;background:' + card + ';border:1px solid ' + border + ';text-align:center;box-shadow:0 16px 40px rgba(0,0,0,' + (dark ? '0.32' : '0.07') + ')}'
    + '.logo{width:44px;height:44px;margin:0 auto 14px;display:block}'
    + '.spin{width:22px;height:22px;margin:0 auto 14px;border-radius:50%;border:2px solid ' + border + ';border-top-color:#c9784e;animation:sp .85s linear infinite}'
    + '@keyframes sp{to{transform:rotate(360deg)}}'
    + 'h1{margin:0 0 8px;font-size:16px;font-weight:600}'
    + 'p{margin:0 0 18px;font-size:13px;color:' + text2 + '}'
    + '.btn{display:inline-flex;align-items:center;justify-content:center;height:34px;padding:0 18px;border-radius:17px;border:0;background:#c9784e;color:#fff;font:500 13px/1 inherit;cursor:pointer;text-decoration:none}'
    + '.btn:hover{filter:brightness(1.06)}'
    + '</style></head><body><div class="bar"></div><div class="wrap"><div class="card">'
    + '<svg class="logo" viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg"><rect x="1.5" y="1.5" width="29" height="29" rx="7.5" fill="#1c1b1f"/><path d="M20.5 10.6C13.6 11.4 9.2 15.8 6 24.4c4.7-5.6 9.8-8.8 14.9-11.2z" fill="#f7f2eb"/><path d="M21.2 11.6c-2.8 4.4-6.9 9.1-11.6 13.7 5.7-3.1 10.2-7.1 12.8-12.5z" fill="#ea6e36"/><path d="M21.2 6.2q.55 3.7 4.2 4.2-3.65.55-4.2 4.2-.55-3.65-4.2-4.2 3.65-.55 4.2-4.2z" fill="#fffdf9"/><circle cx="21.2" cy="10.4" r="1.35" fill="#ec6e36"/></svg>'
    + '<div class="spin" aria-hidden="true"></div>'
    + '<h1>' + esc(headline) + '</h1>'
    + '<p>' + esc(detail) + '</p>'
    + (appUrl ? '<a class="btn" href="' + esc(appUrl) + '">立即重试</a>' : '')
    + '</div></div></body></html>';
}

function clearCacheAndLoadApp() {
  if (!appUrl || !alive(win) || isQuitting) return;
  reconnectTimer = clearTimer(reconnectTimer);
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  showingRecovery = false;
  rendererReady = false;
  const doLoad = () => {
    if (!alive(win) || isQuitting) return;
    const load = (targetUrl) => {
      if (!alive(win) || isQuitting || !targetUrl) return;
      win.loadURL(targetUrl).catch(() => {
        if (!isQuitting) enterRecovery('正在连接本机彗心服务…', '服务暂未响应，正在后台自动探测，就绪后会自动进入。');
      });
    };
    if (!hasHostAuthBootstrap()) {
      load(appUrl);
      return;
    }
    resolveWorkspaceLoadUrl().then(load, () => load(appUrl));
  };
  const sess = win.webContents && win.webContents.session;
  if (sess && typeof sess.clearCache === 'function') {
    Promise.resolve(sess.clearCache()).then(doLoad, doLoad);
  } else {
    doLoad();
  }
}

function reloadAppHard() {
  if (!appUrl || !alive(win) || isQuitting) return;
  if (showingRecovery) { clearCacheAndLoadApp(); return; }
  rendererReady = false;
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  const wc = win.webContents;
  if (wc && typeof wc.reloadIgnoringCache === 'function') {
    wc.reloadIgnoringCache();
  } else {
    clearCacheAndLoadApp();
  }
}

function scheduleReconnect() {
  if (!appUrl || isQuitting || shotPath || reconnectTimer) return;
  const poll = async () => {
    reconnectTimer = null;
    if (isQuitting || !alive(win) || !showingRecovery) return;
    const health = await probeHealth(1000);
    if (health && showingRecovery && !isQuitting) {
      clearCacheAndLoadApp();
      return;
    }
    if (showingRecovery && !isQuitting) {
      reconnectTimer = setTimeout(poll, 450);
    }
  };
  reconnectTimer = setTimeout(poll, 450);
}

function enterRecovery(headline, detail) {
  if (!alive(win) || isQuitting) return;
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  rendererReady = false;
  showingRecovery = true;
  const html = recoveryHtml(headline, detail, isDarkTheme);
  win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  if (!shotPath && !macWindowHidden && typeof win.show === 'function') win.show();
  scheduleReconnect();
}

function armBlankWatchdog() {
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  if (shotPath || isQuitting || showingRecovery || !alive(win)) return;
  blankWatchdogTimer = setTimeout(async () => {
    blankWatchdogTimer = null;
    if (rendererReady || showingRecovery || isQuitting || !alive(win)) return;
    const wc = win.webContents;
    if (!alive(wc) || typeof wc.executeJavaScript !== 'function') return;
    try {
      const url = typeof wc.getURL === 'function' ? wc.getURL() : '';
      if (!sameOrigin(url)) return;
      const mounted = await wc.executeJavaScript(
        'Boolean(document.getElementById("app") && (document.getElementById("app").classList.contains("is-ready") || document.getElementById("boot")))'
      );
      if (mounted || rendererReady || isQuitting) return;
    } catch {
      // 执行失败说明渲染进程尚未就绪或页面为空，继续走恢复
    }
    if (blankRecoveryCount < 2) {
      blankRecoveryCount++;
      clearCacheAndLoadApp();
    } else {
      enterRecovery('界面加载异常，正在自动恢复…', '检测到页面空白，已清理缓存并等待本机服务重新载入。');
    }
  }, 4500);
}

function destroyTray() {
  if (tray) {
    try { tray.destroy(); } catch {}
    tray = null;
  }
}

function showMainWindow() {
  if (isQuitting || !ownsWindow || shotPath) return;
  macWindowHidden = false;
  if (!alive(win)) {
    create();
    return;
  }
  if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
  win.show();
  if (typeof win.focus === 'function') win.focus();
  if (showingRecovery) {
    probeHealth(800).then((health) => {
      if (health && showingRecovery && !isQuitting) clearCacheAndLoadApp();
    });
  }
}

function hideToTray() {
  if (!alive(win)) return;
  captureWindowBounds();
  win.hide();
  if (!prefs.trayNoticeShown && tray && typeof tray.displayBalloon === 'function') {
    try {
      tray.displayBalloon({
        iconType: 'info',
        title: '彗心已在后台运行',
        content: '点击系统托盘中的彗心图标可随时恢复主窗口，正在进行的任务会继续执行。',
        noSound: true,
      });
    } catch {}
    updatePrefs({ trayNoticeShown: true });
  }
}

function detachBrowser() {
  const host = browserHost;
  browserHost = null;
  return host?.dispose();
}

async function performQuit(options = {}) {
  if (isQuitting) return;
  isQuitting = true;
  reconnectTimer = clearTimer(reconnectTimer);
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
  boundsSaveTimer = clearTimer(boundsSaveTimer);
  closePromptPending = false;
  captureWindowBounds();
  destroyTray();
  if (alive(win)) {
    try { win.hide(); } catch {}
  }
  if (browserHost) await detachBrowser();
  const stopBackend = options.stopBackend || 'none';
  if (!shotPath && (stopBackend === 'if-idle' || stopBackend === 'force')) {
    // /api/app/shutdown flushes pending chat state even when returning 409 (tasks busy),
    // and cleanly closes + saves when idle, in a single round-trip.
    await requestBackendShutdown(stopBackend === 'force', options.shutdownTimeoutMs || 800);
  } else if (!shotPath && appUrl) {
    await requestBackendFlush(options.flushTimeoutMs || 1200);
  }
  app.quit();
}

let verifyingRelaunch = false;
async function performRelaunch() {
  if (isQuitting || verifyingRelaunch || !appUrl) return;
  let args;
  if (pendingDevHost) {
    verifyingRelaunch = true;
    try {
      const flag = await require('./dev-host.cjs').relaunchHostFlag(root);
      args = process.argv.slice(1).map(arg => arg.startsWith('--pending-host=') ? flag : arg);
    } catch (error) {
      if (!isQuitting) dialog.showErrorBox('彗心重启失败', `未能确认本机服务，已保留当前窗口。\n${displayError(error)}`);
      return;
    } finally { verifyingRelaunch = false; }
    if (isQuitting) return;
  }
  isQuitting = true;
  reconnectTimer = clearTimer(reconnectTimer);
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
  boundsSaveTimer = clearTimer(boundsSaveTimer);
  captureWindowBounds();
  destroyTray();
  // app.exit skips before-quit. Detach this window's browser bridge only.
  // The independent service owns the tasks and may have already restarted.
  if (browserHost) await detachBrowser();
  try {
    if (typeof app.releaseSingleInstanceLock === 'function') app.releaseSingleInstanceLock();
    if (typeof app.relaunch === 'function') {
      const localAppData = (process && process.env && process.env.LOCALAPPDATA) || '';
      const preferredExe = !app.isPackaged && process && process.versions && process.versions.electron && localAppData ? [
        path.join(localAppData, 'Huixin', 'electron-45.7.0', 'electron.exe'),
        path.join(localAppData, 'MH', 'electron-45.7.0', 'electron.exe'),
      ].find((p) => fs.existsSync(p)) : null;
      if (preferredExe && preferredExe.toLowerCase() !== String(process.execPath || '').toLowerCase()) {
        app.relaunch({ execPath: preferredExe, args: args || process.argv.slice(1) });
      } else if (args) {
        app.relaunch({ args });
      } else {
        app.relaunch();
      }
    }
    if (typeof app.exit === 'function') { app.exit(0); return; }
  } catch {}
  app.quit();
}

function applyCloseChoice(choice) {
  closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
  closePromptPending = false;
  if (!choice || choice.action === 'cancel') return;
  if (choice.action === 'tray') {
    if (choice.remember) updatePrefs({ closeBehavior: 'tray' });
    hideToTray();
    return;
  }
  if (choice.action === 'quit') {
    if (choice.remember) updatePrefs({ closeBehavior: 'quit' });
    // A packaged renderer can never force-stop another task, including when
    // explicitly connected to a development service supporting forced exit.
    const stopBackend = !app.isPackaged && choice.stopBackend === 'force'
      ? 'force'
      : choice.stopBackend === 'none'
        ? 'none'
        : 'if-idle';
    performQuit({ stopBackend });
  }
}

async function showNativeCloseDialog() {
  if (!alive(win) || isQuitting) return;
  closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
  closePromptPending = true;
  if (!dialog || typeof dialog.showMessageBox !== 'function') {
    applyCloseChoice({ action: 'quit', remember: false, stopBackend: 'if-idle' });
    return;
  }
  try {
    const res = await dialog.showMessageBox(win, {
      type: 'question',
      title: '关闭彗心窗口',
      message: '关闭主窗口时，希望彗心如何处理？',
      detail: app.isPackaged
        ? '后台运行时可从系统托盘恢复窗口。退出桌面端后，正在执行或排队的任务仍会在后台继续。'
        : '选择「后台运行」会最小化到系统托盘，点击托盘图标即可随时恢复，进行中的任务不会中断。',
      buttons: ['最小化到托盘后台运行', quitLabel, '取消'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
      checkboxLabel: '记住我的选择（可在「设置 → 通用」或托盘菜单中修改）',
      checkboxChecked: false,
    });
    if (res.response === 0) applyCloseChoice({ action: 'tray', remember: Boolean(res.checkboxChecked) });
    else if (res.response === 1) applyCloseChoice({ action: 'quit', remember: Boolean(res.checkboxChecked), stopBackend: 'if-idle' });
    else applyCloseChoice({ action: 'cancel' });
  } catch {
    closePromptPending = false;
  }
}

function requestCloseConfirmation() {
  if (closePromptPending) {
    if (alive(win) && typeof win.focus === 'function') win.focus();
    return;
  }
  if (rendererReady && !showingRecovery && alive(win) && alive(win.webContents)) {
    closePromptPending = true;
    try {
      win.webContents.send('mh-desktop:close-prompt', { closeBehavior: prefs.closeBehavior });
      closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
      closePromptFallbackTimer = setTimeout(() => {
        closePromptFallbackTimer = null;
        if (closePromptPending && !isQuitting) showNativeCloseDialog();
      }, 1200);
      return;
    } catch {
      closePromptPending = false;
    }
  }
  showNativeCloseDialog();
}

function refreshTrayMenu() {
  if (!tray || !Menu || typeof Menu.buildFromTemplate !== 'function') return;
  try {
    const menu = Menu.buildFromTemplate([
      { label: '打开彗心主窗口', click: () => showMainWindow() },
      { label: '新建任务', click: () => { showMainWindow(); sendAction('new-task'); } },
      { type: 'separator' },
      {
        label: '关闭主窗口时',
        submenu: [
          { label: '每次询问', type: 'radio', checked: prefs.closeBehavior === 'ask', click: () => updatePrefs({ closeBehavior: 'ask' }) },
          { label: '最小化到托盘后台运行', type: 'radio', checked: prefs.closeBehavior === 'tray', click: () => updatePrefs({ closeBehavior: 'tray' }) },
          { label: quitLabel, type: 'radio', checked: prefs.closeBehavior === 'quit', click: () => updatePrefs({ closeBehavior: 'quit' }) },
        ],
      },
      { type: 'separator' },
      { label: '重新载入界面', click: () => { showMainWindow(); reloadAppHard(); } },
      { label: quitLabel, click: () => performQuit({ stopBackend: 'if-idle' }) },
    ]);
    tray.setContextMenu(menu);
  } catch {}
}

function createTray() {
  if (shotPath || tray || !Tray || !Menu) return;
  try {
    const icon = createTrayIcon();
    tray = new Tray(icon);
    refreshTrayTooltip();
    refreshTrayMenu();
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch {
    tray = null;
  }
}

// The web app already binds these four shortcuts. A single key press must not
// execute both the native menu command and the renderer's keydown handler.
const MAC_ACTION_KEYS = new Map([
  ['new-task', 'N'], ['settings', ','], ['palette', 'K'], ['toggle-sidebar', 'B'],
]);

function flushMacAction() {
  if (!pendingMacAction || isQuitting || !rendererReady || !alive(win) || !alive(win.webContents)) return;
  const url = win.webContents.getURL();
  if (!sameOrigin(url) || new URL(url).pathname !== '/') return;
  sendAction(pendingMacAction);
  pendingMacAction = null;
}

function macAction(action) {
  if (isQuitting || !ownsWindow || shotPath) return;
  showMainWindow();
  // The first command can arrive while the verified host is still starting.
  pendingMacAction = action;
  flushMacAction();
}

function handleMacInput(event, input) {
  if (input.type !== 'keyDown' || !input.meta || input.control || input.alt || input.shift || input.isComposing) return;
  const key = String(input.key || '').toUpperCase();
  for (const [action, shortcut] of MAC_ACTION_KEYS) {
    if (key !== shortcut) continue;
    event.preventDefault();
    if (!input.isAutoRepeat) macAction(action);
    return;
  }
}

function installMacMenu() {
  const item = (label, action) => ({
    label, click: () => macAction(action),
    ...(MAC_ACTION_KEYS.has(action) ? { accelerator: 'Command+' + MAC_ACTION_KEYS.get(action) } : {}),
  });
  const separator = () => ({ type: 'separator' });
  const reload = (hard) => {
    if (isQuitting) return;
    showMainWindow();
    if (!appUrl || !alive(win)) return;
    if (hard) reloadAppHard();
    else if (showingRecovery) clearCacheAndLoadApp();
    else win.webContents.reload();
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '彗心', submenu: [
      item('关于彗心', 'about'), separator(), item('设置…', 'settings'), separator(),
      { role: 'services', label: '服务' }, separator(),
      { role: 'hide', label: '隐藏彗心' }, { role: 'hideOthers', label: '隐藏其他' },
      { role: 'unhide', label: '全部显示' }, separator(),
      { label: '退出彗心', accelerator: 'Command+Q', click: () => performQuit({ stopBackend: 'if-idle' }) },
    ] },
    { label: '文件', submenu: [
      item('新对话', 'new-task'), item('新建项目…', 'new-project'), separator(),
      { role: 'close', label: '关闭窗口', accelerator: 'Command+W' },
    ] },
    { role: 'editMenu', label: '编辑' },
    { label: '显示', submenu: [
      item('命令面板', 'palette'), item('显示或隐藏侧栏', 'toggle-sidebar'), separator(),
      { label: '外观', submenu: [
        item('跟随系统', 'theme-system'), item('浅色模式', 'theme-light'), item('深色模式', 'theme-dark'),
      ] },
      { role: 'zoomIn', label: '放大界面' }, { role: 'zoomOut', label: '缩小界面' },
      { role: 'resetZoom', label: '实际大小' }, { role: 'togglefullscreen' }, separator(),
      { label: '重新载入界面', accelerator: 'Command+R', click: () => reload(false) },
      { label: '强制刷新界面', accelerator: 'Command+Shift+R', click: () => reload(true) },
      { role: 'toggleDevTools', label: '开发者工具' },
    ] },
    { role: 'windowMenu', label: '窗口' },
    { role: 'help', label: '帮助', submenu: [
      item('键盘快捷键', 'shortcuts'), item('运行环境与诊断', 'environment'),
    ] },
  ]));
}

function create() {
  if (isQuitting || alive(win) || app.isReady?.() === false) return;
  loadPrefs();
  const sysDark = Boolean(nativeTheme && nativeTheme.shouldUseDarkColors);
  const initialOverlay = has('dark')
    ? sanitizeOverlay(true, true)
    : (prefs.overlay ? sanitizeOverlay(prefs.overlay, sysDark) : sanitizeOverlay({ dark: sysDark, themeSource: 'system' }, sysDark));
  isDarkTheme = initialOverlay.dark;
  currentOverlay = initialOverlay;
  if (nativeTheme && VALID_THEME_SOURCES.has(currentOverlay.themeSource)) {
    try { nativeTheme.themeSource = currentOverlay.themeSource; } catch {}
  }
  const saved = clampBoundsToScreen(prefs.bounds);
  const iconPath = resolveIconPath();
  const winOpts = {
    width: saved ? saved.width : 1440,
    height: saved ? saved.height : 900,
    minWidth: 900,
    minHeight: 600,
    // The user window must remain reachable even when the first paint stalls.
    show: !shotPath,
    backgroundColor: currentOverlay.color,
    title: '彗心',
    icon: iconPath || undefined,
    // Native macOS traffic lights stay above the page at every zoom level.
    ...(isMac ? { titleBarStyle: 'default' } : {
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: currentOverlay.color, symbolColor: currentOverlay.symbolColor, height: currentOverlay.height },
      autoHideMenuBar: true,
    }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: app.isPackaged ? ['--huixin-packaged'] : [],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: !shotPath,
    },
  };
  if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
    winOpts.x = saved.x;
    winOpts.y = saved.y;
  }
  win = new BrowserWindow(winOpts);
  if (!shotPath && saved && saved.maximized && typeof win.maximize === 'function') {
    win.maximize();
  }
  if (isMac) {
    if (!shotPath) installMacMenu();
  } else {
    if (typeof win.removeMenu === 'function') win.removeMenu();
    createTray();
  }

  // Removing the native menu also removes its reload accelerators. The HTML
  // menu's kbd labels do not register shortcuts with Electron.
  win.webContents.on('before-input-event', isMac ? handleMacInput : (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.alt || input.meta) return;
    const key = String(input.key || '').toLowerCase();
    const code = String(input.code || '').toLowerCase();
    const isR = (key === 'r' || code === 'keyr') && input.control;
    const isF5 = key === 'f5' || code === 'f5';
    if (!isR && !isF5) return;
    event.preventDefault();
    if (input.shift || (isF5 && input.control)) reloadAppHard();
    else if (showingRecovery) clearCacheAndLoadApp();
    else win.webContents.reload();
  });

  // 只允许留在本机彗心页面里；其他链接交给系统浏览器
  const mainSes = win.webContents && win.webContents.session;
  if (mainSes && typeof mainSes.setPermissionRequestHandler === 'function') {
    const isTrustedMainPermission = (wc, permission, requestingOrigin, details, isRequest) => {
      if (wc && (wc !== win?.webContents || wc.isDestroyed?.())) return false;
      const reqOrigin = requestingOrigin || details?.requestingUrl || details?.securityOrigin || (wc && typeof wc.getURL === 'function' ? wc.getURL() : '');
      if (!sameOrigin(reqOrigin)) return false;
      if (permission === 'fullscreen') {
        // The check callback can omit isMainFrame. Never trust an unrelated
        // WebContents, a recovery page or a conflicting frame origin.
        return !!wc && details?.isMainFrame !== false && sameOrigin(wc.getURL?.()) &&
          ![details?.requestingUrl, details?.securityOrigin, details?.embeddingOrigin, details?.requestingOrigin]
            .some(url => url && !sameOrigin(url));
      }
      if (permission === 'clipboard-read' || permission === 'clipboard-sanitized-write' || permission === 'notifications') return true;
      if (permission === 'media') {
        if (!wc || wc !== win?.webContents || !requestingOrigin || details?.isMainFrame !== true) return false;
        if ([details?.requestingUrl, details?.securityOrigin, details?.embeddingOrigin].some(url => url && !sameOrigin(url))) return false;
        if (isRequest) {
          const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
          return types.length > 0 && types.every((t) => t === 'audio');
        }
        return details?.mediaType === 'audio';
      }
      return false;
    };
    mainSes.setPermissionRequestHandler((wc, permission, callback, details) => {
      callback(isTrustedMainPermission(wc, permission, details?.requestingUrl || details?.securityOrigin, details, true));
    });
    if (typeof mainSes.setPermissionCheckHandler === 'function') {
      mainSes.setPermissionCheckHandler((wc, permission, requestingOrigin, details) =>
        isTrustedMainPermission(wc, permission, requestingOrigin, details, false)
      );
    }
  }
  // Reject embedded app pages in Chromium before they start a fullscreen
  // transition. A denied Electron request can otherwise leave the next video
  // request pending in the same WebContents, even after removing the frame.
  mainSes?.webRequest?.onHeadersReceived?.({ urls: ['http://127.0.0.1/*'], types: ['subFrame'] }, (details, reply) => {
    if (details.resourceType !== 'subFrame' || details.webContentsId == null || details.webContentsId !== win?.webContents?.id ||
        !sameOrigin(details.url)) return reply({});
    const headers = { ...details.responseHeaders };
    const key = Object.keys(headers).find(name => name.toLowerCase() === 'permissions-policy') || 'Permissions-Policy';
    headers[key] = [...(headers[key] || []), 'fullscreen=()'];
    reply({ responseHeaders: headers });
  });
  if (typeof win.webContents.setWindowOpenHandler === 'function') {
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (sameOrigin(url)) return { action: 'allow' };
      if (/^https?:/i.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
  }
  win.webContents.on('will-navigate', (e, url) => {
    if (!sameOrigin(url)) {
      e.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
  // HTML fullscreen can be nested inside F11. Electron owns the native window
  // transition; only resume caption painting when the video leaves fullscreen.
  const owner = win;
  const leaveHtmlFullscreen = () => {
    if (owner !== win || htmlFullscreenWindow !== owner) return;
    htmlFullscreenWindow = null;
    applyTitleBarOverlay(true);
  };
  owner.webContents.on('enter-html-full-screen', () => {
    if (owner === win) htmlFullscreenWindow = owner;
  });
  owner.webContents.on('leave-html-full-screen', leaveHtmlFullscreen);
  win.webContents.on('did-start-navigation', (_e, url, isInPlace, isMainFrame) => {
    if (owner !== win || !isMainFrame || isInPlace) return;
    browserHost?.layout({ visible: false });
    if (sameOrigin(url)) {
      rendererReady = false;
      showingRecovery = false;
    }
    transientOverlay = null;
    leaveHtmlFullscreen();
  });
  win.webContents.on('did-fail-load', (_e, errorCode, _errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (String(validatedURL || '').startsWith('data:')) return;
    enterRecovery('正在重新连接本机彗心服务…', '服务正在重启或暂时不可用，恢复后会自动重新载入。');
  });
  win.webContents.on('render-process-gone', () => {
    if (owner !== win) return;
    transientOverlay = null;
    leaveHtmlFullscreen();
    browserHost?.layout({ visible: false });
    if (isQuitting || shotPath) return;
    const now = Date.now();
    crashTimestamps.push(now);
    while (crashTimestamps.length && now - crashTimestamps[0] > 30000) crashTimestamps.shift();
    if (crashTimestamps.length <= 4) {
      enterRecovery('界面进程意外中断，正在自动恢复…', '正在重新连接本机服务并恢复彗心工作台。');
    } else {
      enterRecovery('界面多次中断，请点击重试', '自动恢复次数已达上限，请点击下方按钮重新加载。');
    }
  });
  win.webContents.on('did-finish-load', () => {
    const url = typeof win.webContents.getURL === 'function' ? win.webContents.getURL() : appUrl;
    if (sameOrigin(url)) {
      showingRecovery = false;
      reconnectTimer = clearTimer(reconnectTimer);
      armBlankWatchdog();
      applyTitleBarOverlay(false);
    }
  });

  // 截图模式：窗口放到屏幕外再显示，动画和重绘照常进行，但不打扰用户
  win.once('ready-to-show', () => {
    applyTitleBarOverlay(false);
    if (shotPath) { win.setPosition(-3000, -3000); win.showInactive(); }
    else if (!macWindowHidden) win.show();
  });
  win.on('show', () => applyTitleBarOverlay(false));
  win.on('restore', () => applyTitleBarOverlay(false));
  if (!shotPath && process.platform === 'win32') {
    let wakeTimer = null;
    // Windows can activate the frame before returning input to its WebView.
    // Recheck after the native focus transition, including quick Alt+Tab away.
    const scheduleWake = () => {
      if (wakeTimer) return;
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        if (owner !== win || isQuitting || !alive(owner) || !owner.isVisible() ||
            owner.isMinimized() || !owner.isFocused() || !owner.isEnabled()) return;
        const contents = owner.webContents;
        if (!alive(contents) || contents.isDevToolsFocused()) return;
        if (!contents.isFocused() && !browserHost?.isFocused()) owner.focusOnWebView();
        contents.invalidate();
      }, 0);
    };
    owner.on('focus', scheduleWake);
    owner.on('restore', scheduleWake);
    owner.on('show', scheduleWake);
    owner.once('closed', () => { wakeTimer = clearTimer(wakeTimer); });
  }
  win.on('maximize', () => {
    applyTitleBarOverlay(false);
    win.webContents.send('mh-desktop:state', { maximized: true });
    scheduleBoundsSave();
  });
  win.on('unmaximize', () => {
    applyTitleBarOverlay(false);
    win.webContents.send('mh-desktop:state', { maximized: false });
    scheduleBoundsSave();
  });
  win.on('resize', scheduleBoundsSave);
  win.on('move', scheduleBoundsSave);
  // Windows OS shutdown / logoff emits session-end on BrowserWindow (WM_ENDSESSION).
  // Flush pending backend chat state immediately before Windows terminates processes.
  if (typeof win.on === 'function') {
    win.on('session-end', () => {
      if (!isQuitting && !shotPath) performQuit({ stopBackend: 'if-idle', flushTimeoutMs: 1500, shutdownTimeoutMs: 1000 });
    });
  }
  win.on('close', (e) => {
    captureWindowBounds();
    if (isQuitting || shotPath) return;
    e.preventDefault();
    if (isMac) {
      // Keep drafts and the browser bridge alive when closing the last window.
      if (macWindowHidden) return;
      macWindowHidden = true;
      if (owner.isFullScreen()) {
        owner.once('leave-full-screen', () => {
          if (owner === win && macWindowHidden && alive(owner)) owner.hide();
        });
        owner.setFullScreen(false);
      } else owner.hide();
      return;
    }
    if (prefs.closeBehavior === 'tray') {
      if (tray) hideToTray();
      else performQuit({ stopBackend: 'if-idle' });
      return;
    }
    if (prefs.closeBehavior === 'quit') {
      performQuit({ stopBackend: 'if-idle' });
      return;
    }
    requestCloseConfirmation();
  });
  win.on('closed', () => {
    if (owner !== win) return;
    htmlFullscreenWindow = null;
    transientOverlay = null;
    detachBrowser();
    win = null;
    rendererReady = false;
    closePromptPending = false;
  });

  if (!appUrl) {
    enterRecovery('正在启动彗心…', '正在连接本机服务，连接后将自动打开工作台。');
    return;
  }
  loadWorkspace();
}

function loadWorkspace() {
  const electron = require('electron');
  if (!shotPath && typeof electron.WebContentsView === 'function' && origin) {
    const owner = win;
    browserHost = require('./browser-host.cjs').createBrowserHost({
      electron, win, serverOrigin: origin,
      notify(payload) {
        if (owner === win && trustedBrowserFrame(owner.webContents.mainFrame))
          owner.webContents.send('mh-desktop:browser-state', payload);
      },
    });
  }
  const loadTarget = (targetUrl) => {
    if (!alive(win) || isQuitting || !targetUrl) return;
    win.loadURL(targetUrl).catch(() => {
      enterRecovery('正在连接本机彗心服务…', '本机服务尚未响应（' + appUrl + '），就绪后会自动进入。');
    });
  };
  if (!hasHostAuthBootstrap()) {
    loadTarget(appUrl);
  } else {
    resolveWorkspaceLoadUrl().then(loadTarget, () => loadTarget(appUrl));
  }

  if (shotPath) {
    win.webContents.on('console-message', (_e, level, message, line, source) => {
      if (level >= 2) process.stdout.write('console: ' + message + ' @' + source + ':' + line + '\n');
    });
    win.webContents.once('did-finish-load', () => setTimeout(async () => {
      if (arg('eval')) {
        try { process.stdout.write('eval: ' + JSON.stringify(await win.webContents.executeJavaScript(arg('eval'))) + '\n'); }
        catch (err) { process.stdout.write('eval error: ' + err.message + '\n'); }
      }
      // 屏幕外的窗口不一定重绘：先强制失效再等两帧，截到的才是最新画面
      win.webContents.invalidate();
      await win.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
      const img = await win.webContents.capturePage();
      fs.writeFileSync(shotPath, img.toPNG());
      isQuitting = true;
      app.quit();
    }, Number(arg('wait') || 2500)));
  }
}

// 页面里的菜单、主题、托盘与原生对话框通过以下受控消息通信
function trustedBrowserFrame(frame) {
  if (!browserHost || !alive(win) || !alive(win.webContents) || !frame ||
      frame !== win.webContents.mainFrame || !sameOrigin(frame.url)) return false;
  return new URL(frame.url).pathname === '/';
}

ipcMain.on('mh-desktop:browser-layout', (e, box) => {
  if (e.sender !== win?.webContents || !trustedBrowserFrame(e.senderFrame)) return;
  browserHost.layout(box);
});

ipcMain.on('mh-desktop:overlay', (e, payload) => {
  if (!win || e.sender !== win.webContents) return;
  if (payload && typeof payload === 'object' && payload.transient === true) {
    const prevActive = transientOverlay || currentOverlay;
    const next = sanitizeOverlay(payload, true);
    const changed = next.color !== prevActive.color
      || next.symbolColor !== prevActive.symbolColor
      || next.height !== prevActive.height;
    transientOverlay = next;
    applyTitleBarOverlay(changed);
    return;
  }
  const hadTransient = Boolean(transientOverlay);
  const prevActive = transientOverlay || currentOverlay;
  transientOverlay = null;
  const next = sanitizeOverlay(payload, isDarkTheme);
  const barChanged = hadTransient
    || next.color !== prevActive.color
    || next.symbolColor !== prevActive.symbolColor
    || next.height !== prevActive.height;
  const prefChanged = next.dark !== currentOverlay.dark
    || next.color !== currentOverlay.color
    || next.symbolColor !== currentOverlay.symbolColor
    || next.height !== currentOverlay.height
    || next.themeSource !== currentOverlay.themeSource;
  isDarkTheme = next.dark;
  currentOverlay = next;
  applyTitleBarOverlay(barChanged || prefChanged);
  if (prefChanged) {
    prefs.overlay = { ...next };
    savePrefsToDisk();
  }
});

ipcMain.on('mh-desktop:ready', (e) => {
  if (!win || e.sender !== win.webContents) return;
  if (isMac && e.senderFrame !== win.webContents.mainFrame) return;
  rendererReady = true;
  showingRecovery = false;
  blankRecoveryCount = 0;
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  reconnectTimer = clearTimer(reconnectTimer);
  if (isMac) flushMacAction();
});

ipcMain.on('mh-desktop:relaunch', (e) => {
  if (!win || e.sender !== win.webContents) return;
  performRelaunch();
});

ipcMain.on('mh-desktop:tray-status', (e, status) => {
  if (!win || e.sender !== win.webContents || !status || typeof status !== 'object') return;
  const running = Math.max(0, Number(status.running) || 0);
  const waiting = Math.max(0, Number(status.waiting) || 0);
  if (running !== trayStatus.running || waiting !== trayStatus.waiting) {
    trayStatus = { running, waiting };
    refreshTrayTooltip();
  }
});

ipcMain.on('mh-desktop:close-prompt-ack', (e) => {
  if (!win || e.sender !== win.webContents) return;
  closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
});

ipcMain.on('mh-desktop:close-prompt-reply', (e, choice) => {
  if (!win || e.sender !== win.webContents) return;
  applyCloseChoice(choice);
});

ipcMain.on('mh-desktop:cmd', (e, cmd) => {
  if (!win || e.sender !== win.webContents) return;
  const wc = win.webContents;
  const zoom = (d) => wc.setZoomLevel(d === 0 ? 0 : Math.max(-3, Math.min(4, wc.getZoomLevel() + d)));
  const map = {
    undo: () => wc.undo(),
    redo: () => wc.redo(),
    cut: () => wc.cut(),
    copy: () => wc.copy(),
    paste: () => wc.paste(),
    selectAll: () => wc.selectAll(),
    reload: () => (showingRecovery ? clearCacheAndLoadApp() : wc.reload()),
    reloadHard: () => reloadAppHard(),
    devtools: () => wc.toggleDevTools(),
    zoomIn: () => zoom(0.5),
    zoomOut: () => zoom(-0.5),
    zoomReset: () => zoom(0),
    fullscreen: () => win.setFullScreen(!win.isFullScreen()),
    minimize: () => win.minimize(),
    hideToTray: () => (tray ? hideToTray() : win.minimize()),
    close: () => win.close(),
    quit: () => performQuit({ stopBackend: 'if-idle' }),
  };
  if (map[cmd]) map[cmd]();
});

const MAX_DROPPED_FILE_BYTES = 25 * 1024 * 1024;
const MAX_COPY_IMAGE_BYTES = 25 * 1024 * 1024;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function copyPngToClipboard(payload) {
  let buf = null;
  if (NodeBuffer.isBuffer(payload)) {
    buf = payload;
  } else if (ArrayBuffer.isView(payload)) {
    buf = NodeBuffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  } else if (payload instanceof ArrayBuffer || Object.prototype.toString.call(payload) === '[object ArrayBuffer]') {
    buf = NodeBuffer.from(payload);
  } else {
    return { ok: false, kind: 'invalid' };
  }
  if (!buf.length) return { ok: false, kind: 'empty' };
  if (buf.length > MAX_COPY_IMAGE_BYTES) {
    return { ok: false, kind: 'too-large', size: buf.length, maxBytes: MAX_COPY_IMAGE_BYTES };
  }
  if (buf.length < PNG_MAGIC.length || PNG_MAGIC.some((b, i) => buf[i] !== b)) {
    return { ok: false, kind: 'invalid-format' };
  }
  if (!clipboard || typeof clipboard.writeImage !== 'function' ||
      !nativeImage || typeof nativeImage.createFromBuffer !== 'function') {
    return { ok: false, kind: 'unsupported' };
  }
  try {
    const img = nativeImage.createFromBuffer(buf);
    if (!img || (typeof img.isEmpty === 'function' && img.isEmpty())) {
      return { ok: false, kind: 'decode-failed' };
    }
    clipboard.writeImage(img);
    return { ok: true };
  } catch (err) {
    return { ok: false, kind: 'write-failed', error: String(err && err.message || err) };
  }
}
const DROPPED_FILE_RETRY_DELAYS = [50, 100, 160, 250, 400, 600];
const WIN_DEVICE_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readDroppedFileFromDisk(req) {
  const rawPath = req && typeof req.path === 'string' ? req.path.trim() : '';
  const fallbackName = req && typeof req.name === 'string' ? req.name.trim() : '';
  const fallbackType = req && typeof req.type === 'string' ? req.type.trim() : '';
  if (!rawPath || rawPath.includes('\0') || /^\\\\[.?]\\/i.test(rawPath)) {
    return { ok: false, kind: 'invalid', name: fallbackName };
  }
  const resolvedPath = path.resolve(rawPath);
  const baseName = path.basename(resolvedPath) || fallbackName;
  if (process.platform === 'win32' && WIN_DEVICE_NAME_RE.test(baseName)) {
    return { ok: false, kind: 'invalid', name: fallbackName || baseName };
  }

  let lastErr = null;
  let lastStat = null;
  let waited = false;
  for (let attempt = 0; attempt <= DROPPED_FILE_RETRY_DELAYS.length; attempt++) {
    try {
      const stat = await fs.promises.stat(resolvedPath);
      lastStat = stat;
      lastErr = null;
      if (stat.isDirectory()) {
        return { ok: true, kind: 'directory', path: resolvedPath, name: baseName || resolvedPath };
      }
      if (!stat.isFile()) {
        return { ok: false, kind: 'unsupported-entry', name: fallbackName || baseName };
      }
      if (stat.size > MAX_DROPPED_FILE_BYTES) {
        return { ok: false, kind: 'too-large', size: stat.size, maxBytes: MAX_DROPPED_FILE_BYTES, name: fallbackName || baseName };
      }
      if (stat.size === 0) {
        if (attempt < DROPPED_FILE_RETRY_DELAYS.length) {
          waited = true;
          await waitMs(DROPPED_FILE_RETRY_DELAYS[attempt]);
          continue;
        }
        return { ok: false, kind: 'empty', name: fallbackName || baseName };
      }
      // 若文件是延迟落盘（微信/QQ/网盘/浏览器解密或写出），短暂等待字节数稳定，避免读到半截图片
      if (waited) {
        let prevSize = stat.size;
        for (let settle = 0; settle < 2; settle++) {
          await waitMs(60);
          try {
            const nextStat = await fs.promises.stat(resolvedPath);
            if (!nextStat.isFile()) break;
            if (nextStat.size > MAX_DROPPED_FILE_BYTES) {
              return { ok: false, kind: 'too-large', size: nextStat.size, maxBytes: MAX_DROPPED_FILE_BYTES, name: fallbackName || baseName };
            }
            if (nextStat.size === prevSize) break;
            prevSize = nextStat.size;
          } catch (_) {
            break;
          }
        }
      }
      const buf = await fs.promises.readFile(resolvedPath);
      if (buf.length > MAX_DROPPED_FILE_BYTES) {
        return { ok: false, kind: 'too-large', size: buf.length, maxBytes: MAX_DROPPED_FILE_BYTES, name: fallbackName || baseName };
      }
      if (buf.length === 0) {
        if (attempt < DROPPED_FILE_RETRY_DELAYS.length) {
          waited = true;
          await waitMs(DROPPED_FILE_RETRY_DELAYS[attempt]);
          continue;
        }
        return { ok: false, kind: 'empty', name: fallbackName || baseName };
      }
      return {
        ok: true,
        kind: 'file',
        name: fallbackName || baseName || 'file',
        type: fallbackType,
        size: buf.length,
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    } catch (err) {
      lastErr = err;
      const code = err && err.code;
      const retryable = code === 'ENOENT' || code === 'EBUSY' || code === 'EACCES' || code === 'EPERM';
      if (retryable && attempt < DROPPED_FILE_RETRY_DELAYS.length) {
        waited = true;
        await waitMs(DROPPED_FILE_RETRY_DELAYS[attempt]);
        continue;
      }
      break;
    }
  }
  if (lastStat && lastStat.isFile() && lastStat.size === 0) {
    return { ok: false, kind: 'empty', name: fallbackName || baseName };
  }
  const code = lastErr && lastErr.code ? String(lastErr.code) : 'ENOENT';
  const kind = (code === 'EACCES' || code === 'EPERM' || code === 'EBUSY') ? 'unreadable' : 'missing';
  return { ok: false, kind, code, name: fallbackName || baseName };
}

if (typeof ipcMain.handle === 'function') {
  ipcMain.handle('mh-desktop:copy-image', async (e, payload) => {
    if (!win || e.sender !== win.webContents) return { ok: false, kind: 'forbidden' };
    const senderUrl = (e.senderFrame && typeof e.senderFrame.url === 'string' && e.senderFrame.url) ||
      (typeof e.sender.getURL === 'function' ? e.sender.getURL() : '');
    let senderPath = '';
    try { senderPath = new URL(senderUrl).pathname; } catch { senderPath = ''; }
    if (!senderUrl || !sameOrigin(senderUrl) || senderPath !== '/') return { ok: false, kind: 'forbidden' };
    return copyPngToClipboard(payload);
  });
  ipcMain.handle('mh-desktop:read-dropped-file', async (e, req) => {
    if (!win || e.sender !== win.webContents) return { ok: false, kind: 'forbidden' };
    const senderUrl = (e.senderFrame && typeof e.senderFrame.url === 'string' && e.senderFrame.url) ||
      (typeof e.sender.getURL === 'function' ? e.sender.getURL() : '');
    if (!senderUrl || !sameOrigin(senderUrl)) return { ok: false, kind: 'forbidden' };
    return readDroppedFileFromDisk(req);
  });
  ipcMain.handle('mh-desktop:pick-folder', async (e, opts) => {
    if (!win || e.sender !== win.webContents) return { path: null, error: 'forbidden' };
    if (!dialog || typeof dialog.showOpenDialog !== 'function') return { path: null, error: 'unsupported' };
    const title = opts && typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : '选择项目文件夹';
    const dialogOpts = {
      title,
      buttonLabel: '选择此文件夹',
      properties: ['openDirectory'],
    };
    if (opts && typeof opts.defaultPath === 'string' && opts.defaultPath.trim()) {
      dialogOpts.defaultPath = opts.defaultPath.trim();
    }
    try {
      const result = await dialog.showOpenDialog(win, dialogOpts);
      if (!result || result.canceled || !Array.isArray(result.filePaths) || !result.filePaths[0]) {
        return { path: null, error: null };
      }
      return { path: result.filePaths[0], error: null };
    } catch (err) {
      return { path: null, error: String(err && err.message || err) };
    }
  });
  ipcMain.handle('mh-desktop:get-prefs', (e) => {
    if (!win || e.sender !== win.webContents) return publicPrefs();
    return publicPrefs();
  });
  ipcMain.handle('mh-desktop:set-prefs', (e, patch) => {
    if (!win || e.sender !== win.webContents) return publicPrefs();
    return updatePrefs(patch);
  });
}

if (ownsWindow && !appUrl) {
  const connectHost = verifiedHost => Promise.all([
    app.whenReady().then(create),
    verifiedHost.then(async (host) => {
      if (isQuitting) return;
      bindAppUrl(`http://127.0.0.1:${host.port}/`);
      if (typeof host.owner === 'string' && /^[a-f0-9]{64}$/.test(host.owner)) hostOwner = host.owner;
      if (typeof host.authToken === 'string' && host.authToken.trim()) hostAuthToken = host.authToken.trim();
      if (typeof host.issueAuthBootstrapCode === 'function') hostBootstrapIssuer = host.issueAuthBootstrapCode;
      if (hostOwner && (!hostAuthToken || !hostBootstrapIssuer)) {
        const auth = await requestHostAuthBootstrap(host.port, hostOwner, '/');
        if (auth?.authToken) hostAuthToken = auth.authToken;
        if (auth?.bootstrapPath) pendingBootstrapPath = auth.bootstrapPath;
      }
      if (alive(win)) loadWorkspace();
    }),
  ]);
  if (pendingDevHost) {
    const controller = new AbortController();
    app.once('before-quit', () => controller.abort());
    const host = require('./dev-host.cjs').waitForDevelopmentHost(root, process.argv, controller.signal);
    connectHost(host).catch(async error => {
      await app.whenReady();
      if (isQuitting) return;
      dialog.showErrorBox('彗心启动失败', `未能确认本机彗心服务。\n${displayError(error)}\n请检查 .mh-local-app/server.err.log。`);
      app.quit();
    });
  } else module.exports.connectHost = connectHost;
} else if (ownsWindow) app.whenReady().then(create);
app.on('second-instance', () => showMainWindow());
if (isMac && ownsWindow && !shotPath) app.on('activate', showMainWindow);
if (powerMonitor && typeof powerMonitor.on === 'function' && ownsWindow && !shotPath) {
  powerMonitor.on('shutdown', (event) => {
    if (!isQuitting && appUrl) {
      if (event && typeof event.preventDefault === 'function') event.preventDefault();
      performQuit({ stopBackend: 'if-idle', flushTimeoutMs: 1500, shutdownTimeoutMs: 1000 });
    }
  });
}
app.on('before-quit', (event) => {
  // Ensure OS shutdown, Dock Quit, and menu Quit all flush pending backend state
  // (and stop an idle packaged backend) before Electron tears down.
  if (app.isPackaged && ownsWindow && !shotPath && !isQuitting && appUrl && event?.preventDefault) {
    event.preventDefault();
    performQuit({ stopBackend: 'if-idle' });
    return;
  }
  if (!isQuitting && !shotPath && appUrl) {
    requestBackendFlush(1000);
  }
  isQuitting = true;
  detachBrowser();
  reconnectTimer = clearTimer(reconnectTimer);
  blankWatchdogTimer = clearTimer(blankWatchdogTimer);
  closePromptFallbackTimer = clearTimer(closePromptFallbackTimer);
  boundsSaveTimer = clearTimer(boundsSaveTimer);
  destroyTray();
});
app.on('window-all-closed', () => {
  if (isQuitting || shotPath || (!isMac && !tray)) app.quit();
});
