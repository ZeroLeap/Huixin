'use strict';
// 仅向本机彗心页面提供受控的桌面功能，包括窗口、托盘、目录选择、拖入文件读取、关闭偏好与就绪握手。
const { contextBridge, ipcRenderer, webUtils } = require('electron');

function listen(channel, fn) {
  if (typeof fn !== 'function') return () => {};
  const handler = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const isLoopbackAppPage = location.protocol === 'http:' && location.hostname === '127.0.0.1' && location.pathname === '/';

const MAX_COPY_IMAGE_BYTES = 25 * 1024 * 1024;

contextBridge.exposeInMainWorld('mhDesktop', {
  platform: process.platform,
  isPackaged: Array.isArray(process.argv) && process.argv.includes('--huixin-packaged'),
  ...(process.isMainFrame && isLoopbackAppPage ? {
    browserLayout: (box) => ipcRenderer.send('mh-desktop:browser-layout', box),
    onBrowserState: (fn) => listen('mh-desktop:browser-state', fn),
  } : {}),
  ...(isLoopbackAppPage ? {
    copyImage: (bytes) => {
      if (!bytes) return Promise.resolve({ ok: false, kind: 'invalid' });
      let view = null;
      if (ArrayBuffer.isView(bytes)) {
        view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      } else if (bytes instanceof ArrayBuffer || Object.prototype.toString.call(bytes) === '[object ArrayBuffer]') {
        view = new Uint8Array(bytes);
      } else {
        return Promise.resolve({ ok: false, kind: 'invalid' });
      }
      if (!view.byteLength) return Promise.resolve({ ok: false, kind: 'empty' });
      if (view.byteLength > MAX_COPY_IMAGE_BYTES) {
        return Promise.resolve({ ok: false, kind: 'too-large', size: view.byteLength, maxBytes: MAX_COPY_IMAGE_BYTES });
      }
      return ipcRenderer.invoke('mh-desktop:copy-image', view);
    },
    readDroppedFile: (file) => {
      if (!webUtils || typeof webUtils.getPathForFile !== 'function' || !file || typeof file !== 'object') {
        return Promise.resolve({ ok: false, kind: 'unsupported' });
      }
      let filePath = '';
      try { filePath = String(webUtils.getPathForFile(file) || ''); } catch (_) { filePath = ''; }
      if (!filePath) return Promise.resolve({ ok: false, kind: 'no-path' });
      return ipcRenderer.invoke('mh-desktop:read-dropped-file', {
        path: filePath,
        name: typeof file.name === 'string' ? file.name : '',
        type: typeof file.type === 'string' ? file.type : '',
      });
    },
  } : {}),
  setDark: (dark) => ipcRenderer.send('mh-desktop:overlay', !!dark),
  setOverlay: (opts) => ipcRenderer.send('mh-desktop:overlay', opts && typeof opts === 'object' ? opts : !!opts),
  cmd: (name) => ipcRenderer.send('mh-desktop:cmd', String(name)),
  ready: () => ipcRenderer.send('mh-desktop:ready'),
  relaunch: () => ipcRenderer.send('mh-desktop:relaunch'),
  pickFolder: (opts) => ipcRenderer.invoke('mh-desktop:pick-folder', opts || {}),
  // macOS uses the Dock. Do not advertise Windows tray preferences there.
  ...(process.platform !== 'darwin' ? {
    setTrayStatus: (status) => ipcRenderer.send('mh-desktop:tray-status', status || {}),
    getPrefs: () => ipcRenderer.invoke('mh-desktop:get-prefs'),
    setPrefs: (patch) => ipcRenderer.invoke('mh-desktop:set-prefs', patch || {}),
    ackClosePrompt: () => ipcRenderer.send('mh-desktop:close-prompt-ack'),
    respondClosePrompt: (choice) => ipcRenderer.send('mh-desktop:close-prompt-reply', choice || {}),
    onClosePrompt: (fn) => listen('mh-desktop:close-prompt', fn),
    onPrefs: (fn) => listen('mh-desktop:prefs', fn),
  } : {}),
  onState: (fn) => listen('mh-desktop:state', fn),
  onAction: (fn) => listen('mh-desktop:action', fn),
});
