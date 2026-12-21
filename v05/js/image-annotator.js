/* 彗心 · 图片标注与编辑工作台（圈注画笔 / 形状箭头 / 编号评论图钉 / 隐私马赛克 / 橡皮擦 / 裁剪缩放） */
(function () {
  'use strict';
  const MH = window.MH || (window.MH = {});
  const esc = MH.esc || (s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const ic = (name, cls = 'ic-sm') => (typeof MH.icon === 'function' ? MH.icon(name, cls) : '');

  const COLORS = [
    { id: '#ff3b30', label: '标注红' },
    { id: '#ffcc00', label: '高亮黄' },
    { id: '#0a84ff', label: '科技蓝' },
    { id: '#34c759', label: '翡翠绿' },
    { id: '#ffffff', label: '纯白' },
    { id: '#18181b', label: '墨黑' },
  ];
  const WIDTHS = [
    { id: 3, label: '细' },
    { id: 5.5, label: '中' },
    { id: 10, label: '粗' },
  ];
  const SHAPES = [
    { id: 'freehand', label: '画笔圈注' },
    { id: 'arrow', label: '箭头' },
    { id: 'rect', label: '矩形' },
    { id: 'ellipse', label: '椭圆' },
  ];
  const MAX_EXPORT_BYTES = 3.85 * 1024 * 1024;
  const IMG_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|svg|ico|avif)$/i;
  const MIME_TO_EXT = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
    'image/gif': '.gif',
    'image/bmp': '.bmp',
    'image/svg+xml': '.svg',
    'image/x-icon': '.ico',
    'image/avif': '.avif',
  };
  let activeCloser = null;

  function isEditableTarget(el) {
    if (!el) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
  }

  function hasTextSelection() {
    try {
      const sel = window.getSelection && window.getSelection();
      return !!(sel && String(sel.toString() || '').trim().length > 0);
    } catch (_) {
      return false;
    }
  }

  function sanitizeImageFilename(rawName, fallbackExt, forceExt) {
    const ext = fallbackExt && fallbackExt.startsWith('.') ? fallbackExt.toLowerCase() : '.png';
    const baseRaw = String(rawName || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
    const cleaned = baseRaw
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[\s.]+|[\s.]+$/g, '')
      .slice(0, 120);
    const stem = cleaned || 'image';
    if (forceExt) {
      return (stem.replace(IMG_EXT_RE, '') || 'image') + ext;
    }
    return IMG_EXT_RE.test(stem) ? stem : stem + ext;
  }

  function dataUrlToBlob(dataUrl) {
    const parts = String(dataUrl || '').split(',');
    if (parts.length < 2) throw new Error('图片数据编码无效');
    const mimeMatch = /data:([^;]+);/i.exec(parts[0]);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const bin = atob(parts[1]);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  function canvasToPngBlob(canvas) {
    return new Promise((resolve, reject) => {
      if (!canvas || !canvas.width || !canvas.height) {
        reject(new Error('图片尚未加载完成'));
        return;
      }
      if (typeof canvas.toBlob === 'function') {
        try {
          canvas.toBlob((blob) => {
            if (blob) { resolve(blob); return; }
            try { resolve(dataUrlToBlob(canvas.toDataURL('image/png'))); }
            catch (err) { reject(err); }
          }, 'image/png');
          return;
        } catch (err) {
          reject(err);
          return;
        }
      }
      try { resolve(dataUrlToBlob(canvas.toDataURL('image/png'))); }
      catch (err) { reject(err); }
    });
  }

  function blobToUint8Array(blob) {
    if (blob && typeof blob.arrayBuffer === 'function') {
      return blob.arrayBuffer().then((buf) => new Uint8Array(buf));
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result));
      reader.onerror = () => reject(new Error('读取图片字节失败'));
      reader.readAsArrayBuffer(blob);
    });
  }

  function drawImageToCanvas(img) {
    const w = img.naturalWidth || img.width || 0;
    const h = img.naturalHeight || img.height || 0;
    if (!w || !h) throw new Error('图片尚未加载完成');
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return c;
  }

  async function sourceToPngBlob(source) {
    const target = typeof source === 'function' ? await source() : source;
    if (!target) throw new Error('未找到可复制的图片');
    if (typeof Blob !== 'undefined' && target instanceof Blob) {
      if (target.type === 'image/png') return target;
      const tmpUrl = URL.createObjectURL(target);
      try {
        const img = await loadImageElement(tmpUrl);
        return await canvasToPngBlob(drawImageToCanvas(img));
      } finally {
        URL.revokeObjectURL(tmpUrl);
      }
    }
    if (target.tagName === 'CANVAS' || (typeof target.getContext === 'function' && typeof target.toDataURL === 'function')) {
      return canvasToPngBlob(target);
    }
    let srcUrl = '';
    if (target.tagName === 'IMG') {
      srcUrl = target.currentSrc || target.getAttribute('src') || '';
      if (target.complete && target.naturalWidth > 0) {
        try {
          return await canvasToPngBlob(drawImageToCanvas(target));
        } catch (_) { /* fall back to reload/fetch below */ }
      }
    } else if (typeof target === 'string') {
      srcUrl = target;
    }
    if (!srcUrl) throw new Error('图片地址无效');
    try {
      const img = await loadImageElement(srcUrl);
      return await canvasToPngBlob(drawImageToCanvas(img));
    } catch (canvasErr) {
      if (typeof fetch === 'function') {
        const res = await fetch(srcUrl);
        if (!res.ok) throw canvasErr;
        const blob = await res.blob();
        if (blob && blob.type === 'image/png') return blob;
        if (blob && typeof createImageBitmap === 'function') {
          const bmp = await createImageBitmap(blob);
          try {
            const c = document.createElement('canvas');
            c.width = bmp.width;
            c.height = bmp.height;
            c.getContext('2d').drawImage(bmp, 0, 0);
            return await canvasToPngBlob(c);
          } finally {
            bmp.close();
          }
        }
      }
      throw canvasErr;
    }
  }

  async function copyImage(source, opts) {
    const o = opts || {};
    try {
      const pngBlob = await sourceToPngBlob(source);
      let desktopErr = null;
      if (window.mhDesktop && typeof window.mhDesktop.copyImage === 'function') {
        try {
          const bytes = await blobToUint8Array(pngBlob);
          const res = await window.mhDesktop.copyImage(bytes);
          if (res && res.ok) {
            if (o.button && typeof MH.flashCopied === 'function') MH.flashCopied(o.button, { doneLabel: '已复制' });
            if (!o.silent && MH.toast) MH.toast(o.toastText || '已复制图片到剪贴板', { icon: 'check-circle' });
            return true;
          }
          desktopErr = res && (res.error || res.kind) ? new Error(String(res.error || res.kind)) : null;
        } catch (err) {
          desktopErr = err;
        }
      }
      if (navigator.clipboard && typeof navigator.clipboard.write === 'function' && typeof ClipboardItem === 'function') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
        if (o.button && typeof MH.flashCopied === 'function') MH.flashCopied(o.button, { doneLabel: '已复制' });
        if (!o.silent && MH.toast) MH.toast(o.toastText || '已复制图片到剪贴板', { icon: 'check-circle' });
        return true;
      }
      throw desktopErr || new Error('CLIPBOARD_UNSUPPORTED');
    } catch (err) {
      if (o.button && typeof MH.flashCopied === 'function') MH.flashCopied(o.button, { ok: false, failLabel: '复制失败' });
      const raw = String((err && err.message) || '');
      let msg = '复制图片失败，当前环境不支持或剪贴板不可用';
      if (err && err.name === 'NotAllowedError') msg = '复制图片失败：请授予剪贴板写入权限';
      else if (/尚未加载|加载|尺寸无效|地址无效|未找到/.test(raw)) msg = '复制图片失败：' + raw;
      else if (raw === 'too-large') msg = '复制图片失败：图片体积超过 25 MB 限制';
      if (!o.silent && MH.toast) MH.toast(msg, { icon: 'alert-circle' });
      return false;
    }
  }

  function triggerBlobDownload(blob, filename) {
    const a = document.createElement('a');
    a.download = filename;
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const objUrl = URL.createObjectURL(blob);
      a.href = objUrl;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(objUrl); } catch (_) {} }, 1500);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      a.href = String(reader.result || '');
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    };
    reader.readAsDataURL(blob);
  }

  async function downloadImage(source, filename, opts) {
    const o = opts || {};
    try {
      const target = typeof source === 'function' ? await source() : source;
      if (!target) throw new Error('未找到可下载的图片');
      if (target.tagName === 'CANVAS' || (typeof target.getContext === 'function' && typeof target.toDataURL === 'function')) {
        const blob = await canvasToPngBlob(target);
        const safeName = sanitizeImageFilename(filename || 'image.png', '.png', true);
        triggerBlobDownload(blob, safeName);
        if (!o.silent && MH.toast) MH.toast(o.toastText || '已保存图片', { icon: 'check-circle' });
        return true;
      }
      const srcUrl = typeof target === 'string'
        ? target
        : (target.tagName === 'IMG' ? (target.currentSrc || target.getAttribute('src') || '') : '');
      let blob = null;
      if (srcUrl && typeof fetch === 'function') {
        try {
          const res = await fetch(srcUrl);
          if (res.ok) blob = await res.blob();
        } catch (_) { blob = null; }
      }
      if (blob && blob.size > 0) {
        const fallbackExt = MIME_TO_EXT[String(blob.type || '').toLowerCase()] || '.png';
        const safeName = sanitizeImageFilename(filename || 'image' + fallbackExt, fallbackExt, !!o.forceExt);
        triggerBlobDownload(blob, safeName);
        if (!o.silent && MH.toast) MH.toast(o.toastText || '已保存图片', { icon: 'check-circle' });
        return true;
      }
      const pngBlob = await sourceToPngBlob(target);
      const safeName = sanitizeImageFilename(filename || 'image.png', '.png', true);
      triggerBlobDownload(pngBlob, safeName);
      if (!o.silent && MH.toast) MH.toast(o.toastText || '已保存图片', { icon: 'check-circle' });
      return true;
    } catch (err) {
      if (!o.silent && MH.toast) MH.toast('保存图片失败：' + ((err && err.message) || '无法读取图片'), { icon: 'alert-circle' });
      return false;
    }
  }

  async function attachImageToComposer(source, filename) {
    try {
      const target = typeof source === 'function' ? await source() : source;
      if (!target) throw new Error('未找到可附带的图片');
      let file = null;
      if (target.tagName === 'CANVAS' || (typeof target.getContext === 'function' && typeof target.toDataURL === 'function')) {
        const pngBlob = await canvasToPngBlob(target);
        const safeName = sanitizeImageFilename(filename || 'image.png', '.png', true);
        file = new File([pngBlob], safeName, { type: 'image/png', lastModified: Date.now() });
      } else {
        const srcUrl = typeof target === 'string'
          ? target
          : (target.tagName === 'IMG' ? (target.currentSrc || target.getAttribute('src') || '') : '');
        if (srcUrl && typeof fetch === 'function') {
          try {
            const res = await fetch(srcUrl);
            if (res.ok) {
              const blob = await res.blob();
              const mime = String(blob.type || '').toLowerCase().split(';')[0].trim();
              if (blob.size > 0 && blob.size <= MAX_EXPORT_BYTES && /^(image\/png|image\/jpeg|image\/webp)$/.test(mime)) {
                const ext = MIME_TO_EXT[mime] || '.png';
                file = new File([blob], sanitizeImageFilename(filename || 'image' + ext, ext, false), { type: mime, lastModified: Date.now() });
              }
            }
          } catch (_) { file = null; }
        }
        if (!file) {
          const pngBlob = await sourceToPngBlob(target);
          if (pngBlob.size <= MAX_EXPORT_BYTES) {
            file = new File([pngBlob], sanitizeImageFilename(filename || 'image.png', '.png', true), { type: 'image/png', lastModified: Date.now() });
          } else {
            const img = target.tagName === 'IMG' && target.complete && target.naturalWidth > 0
              ? target
              : await loadImageElement(srcUrl);
            file = await canvasToFile(drawImageToCanvas(img), sanitizeImageFilename(filename || 'image.png', '.png', false), true);
          }
        }
      }
      const payload = { file, promptText: '', send: false, toastText: '已将图片附带到输入框' };
      if (typeof MH.emit === 'function') MH.emit('compose:annotated-image', payload);
      if (!payload._handled) {
        if (MH.toast) MH.toast('当前页面没有可附带的输入框', { icon: 'info' });
        return false;
      }
      return true;
    } catch (err) {
      if (MH.toast) MH.toast('附带图片失败：' + ((err && err.message) || '无法读取图片'), { icon: 'alert-circle' });
      return false;
    }
  }

  async function copyTextSafe(text, okMsg) {
    const str = String(text == null ? '' : text);
    if (!str) return false;
    try {
      const fn = MH.copyText || (MH.md && MH.md.copyText);
      if (typeof fn === 'function') {
        await Promise.resolve(fn(str));
      } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(str);
      } else {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', '');
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand && document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('execCommand copy failed');
      }
      if (MH.toast) MH.toast(okMsg || '已复制', { icon: 'check-circle' });
      return true;
    } catch (_) {
      if (MH.toast) MH.toast('复制失败', { icon: 'alert-circle' });
      return false;
    }
  }

  function normalizeMenuItems(rawItems) {
    const out = [];
    for (const it of (rawItems || [])) {
      if (!it) continue;
      if (it.type === 'sep') {
        if (!out.length || out[out.length - 1].type === 'sep') continue;
        out.push(it);
      } else {
        out.push(it);
      }
    }
    while (out.length && out[out.length - 1].type === 'sep') out.pop();
    return out;
  }

  function makeCursorAnchor(x, y) {
    const cx = Number.isFinite(x) ? x : 0;
    const cy = Number.isFinite(y) ? y : 0;
    return {
      getBoundingClientRect() {
        return { left: cx, top: cy, right: cx, bottom: cy, width: 0, height: 0 };
      },
    };
  }

  function openMenuAtEvent(event, opts) {
    if (!MH.menu || typeof MH.menu.open !== 'function') return null;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    const o = opts || {};
    const items = normalizeMenuItems(o.items);
    if (!items.length) return null;
    const x = event && Number.isFinite(event.clientX) ? event.clientX : Math.round(window.innerWidth / 2);
    const y = event && Number.isFinite(event.clientY) ? event.clientY : Math.round(window.innerHeight / 2);
    return MH.menu.open(makeCursorAnchor(x, y), {
      items,
      width: o.width || 226,
      side: 'bottom',
      align: 'start',
      gap: 2,
      reopen: true,
      className: 'img-ctx-menu' + (o.className ? ' ' + o.className : ''),
      label: o.label || '图片操作',
      onSelect: o.onSelect,
    });
  }

  function openImageContextMenu(event, cfg) {
    const o = cfg || {};
    const getSrc = () => (typeof o.getSrc === 'function' ? o.getSrc() : o.src) || '';
    const getSource = () => (typeof o.getSource === 'function' ? o.getSource() : (o.source || getSrc()));
    const name = String(o.name || '').trim();
    const filePath = String(o.filePath || '').trim();
    const canAnnotate = o.canAnnotate !== false && (typeof o.onAnnotate === 'function' || !!getSrc());
    const items = [
      { id: 'copy', title: '复制图片', icon: ic('copy'), kbd: o.showCopyKbd !== false ? ['Ctrl', 'C'] : null },
      { id: 'download', title: '下载图片', icon: ic('download') },
      { type: 'sep' },
      canAnnotate ? { id: 'annotate', title: '圈注 / 旋转 / 打码', icon: ic('pencil') } : null,
      o.allowAttach ? { id: 'attach', title: '附带到输入框', icon: ic('paperclip') } : null,
      typeof o.onOpenInPanel === 'function' ? { id: 'open-panel', title: '在右栏打开原文件', icon: ic('panel-right') } : null,
      { type: 'sep' },
      filePath ? { id: 'copy-path', title: '复制文件路径', icon: ic('link') } : null,
      name ? { id: 'copy-name', title: '复制文件名', icon: ic('file-text') } : null,
    ];
    return openMenuAtEvent(event, {
      items,
      label: name ? name + ' 的图片操作' : '图片操作',
      onSelect: (it) => {
        if (it.id === 'copy') {
          copyImage(getSource, { button: o.copyButton });
        } else if (it.id === 'download') {
          downloadImage(getSource, name || 'image.png');
        } else if (it.id === 'annotate') {
          if (typeof o.onAnnotate === 'function') {
            o.onAnnotate();
          } else {
            const src = getSrc();
            if (src) {
              if (typeof o.closeModal === 'function') o.closeModal();
              open({ src, name: name || '图片标注', saveLabel: '附带到输入舱', sendLabel: '附带发送' });
            }
          }
        } else if (it.id === 'attach') {
          if (typeof o.closeModal === 'function') o.closeModal();
          attachImageToComposer(getSource, name || 'image.png');
        } else if (it.id === 'open-panel' && typeof o.onOpenInPanel === 'function') {
          o.onOpenInPanel();
        } else if (it.id === 'copy-path' && filePath) {
          copyTextSafe(filePath, '已复制文件路径');
        } else if (it.id === 'copy-name' && name) {
          copyTextSafe(name, '已复制文件名');
        }
      },
    });
  }

  function bindLightbox(dialog, cfg) {
    if (!dialog) return () => {};
    const o = cfg || {};
    const stage = dialog.querySelector('[data-image-stage], [data-image-card]') || dialog.querySelector('.modal-body') || dialog;
    const copyBtn = dialog.querySelector('[data-img-copy]');
    const dlBtn = dialog.querySelector('[data-img-download]');
    const getImg = () => (stage && stage.querySelector ? stage.querySelector('img') : null);
    const getSource = () => {
      const img = getImg();
      if (img && img.complete && img.naturalWidth > 0) return img;
      return o.src || img;
    };
    const isUnavailable = () => !!(stage && stage.classList && stage.classList.contains('is-unavailable'));
    const onCopyClick = () => {
      if (isUnavailable()) {
        if (MH.toast) MH.toast('图片暂不可用，无法复制', { icon: 'alert-circle' });
        return;
      }
      copyImage(getSource, { button: copyBtn });
    };
    const onDlClick = () => {
      if (isUnavailable()) {
        if (MH.toast) MH.toast('图片暂不可用，无法下载', { icon: 'alert-circle' });
        return;
      }
      downloadImage(getSource, o.name || 'image.png');
    };
    const onContextMenu = (e) => {
      if (isUnavailable()) return;
      if (e.target && e.target.closest && e.target.closest('button, input, textarea')) return;
      openImageContextMenu(e, {
        ...o,
        getSource,
        getSrc: () => o.src || (getImg() && (getImg().currentSrc || getImg().getAttribute('src'))) || '',
        copyButton: copyBtn,
        showCopyKbd: true,
      });
    };
    const onKeyDown = (e) => {
      if (!dialog.isConnected || activeCloser) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      if (String(e.key || '').toLowerCase() !== 'c') return;
      if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return;
      if (hasTextSelection()) return;
      if (isUnavailable()) return;
      e.preventDefault();
      e.stopPropagation();
      copyImage(getSource, { button: copyBtn });
    };
    if (copyBtn) copyBtn.addEventListener('click', onCopyClick);
    if (dlBtn) dlBtn.addEventListener('click', onDlClick);
    if (stage) stage.addEventListener('contextmenu', onContextMenu);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      if (copyBtn) copyBtn.removeEventListener('click', onCopyClick);
      if (dlBtn) dlBtn.removeEventListener('click', onDlClick);
      if (stage) stage.removeEventListener('contextmenu', onContextMenu);
      window.removeEventListener('keydown', onKeyDown, true);
      if (MH.menu && typeof MH.menu.isOpen === 'function' && MH.menu.isOpen()) MH.menu.close(true);
    };
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      if (/^https?:\/\//i.test(src) && !src.startsWith(location.origin)) img.crossOrigin = 'anonymous';
      img.onload = () => (img.naturalWidth > 0 ? resolve(img) : reject(new Error('图片尺寸无效')));
      img.onerror = () => reject(new Error('未能加载该图片进行编辑'));
      img.src = src;
    });
  }

  function cloneCanvas(source) {
    const c = document.createElement('canvas');
    c.width = source.width;
    c.height = source.height;
    c.getContext('2d').drawImage(source, 0, 0);
    return c;
  }

  function rotateCanvas90(source, dir) {
    const w = source.width, h = source.height;
    const next = document.createElement('canvas');
    next.width = h;
    next.height = w;
    const ctx = next.getContext('2d');
    if (dir >= 0) {
      ctx.translate(h, 0);
      ctx.rotate(Math.PI / 2);
    } else {
      ctx.translate(0, w);
      ctx.rotate(-Math.PI / 2);
    }
    ctx.drawImage(source, 0, 0);
    return next;
  }

  function rotateNormalizedPoint(pt, dir) {
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    return dir >= 0
      ? { x: clamp01(1 - pt.y), y: clamp01(pt.x) }
      : { x: clamp01(pt.y), y: clamp01(1 - pt.x) };
  }

  function rotateNormalizedRect(r, dir) {
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    return dir >= 0
      ? { x: clamp01(1 - r.y - r.h), y: clamp01(r.x), w: r.h, h: r.w }
      : { x: clamp01(r.y), y: clamp01(1 - r.x - r.w), w: r.h, h: r.w };
  }

  function drawStroke(ctx, item, w, h) {
    const px = p => p.x * w;
    const py = p => p.y * h;
    const scale = Math.max(w, h) / 1000;
    const lw = Math.max(2, item.width * scale);
    ctx.save();
    ctx.strokeStyle = item.color;
    ctx.fillStyle = item.color;
    ctx.lineWidth = lw;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (item.shape === 'freehand') {
      const pts = item.points || [];
      if (!pts.length) { ctx.restore(); return; }
      ctx.beginPath();
      ctx.moveTo(px(pts[0]), py(pts[0]));
      if (pts.length === 1) {
        ctx.arc(px(pts[0]), py(pts[0]), lw * 0.5, 0, Math.PI * 2);
        ctx.fill();
      } else {
        for (let i = 1; i < pts.length - 1; i++) {
          const midX = (px(pts[i]) + px(pts[i + 1])) / 2;
          const midY = (py(pts[i]) + py(pts[i + 1])) / 2;
          ctx.quadraticCurveTo(px(pts[i]), py(pts[i]), midX, midY);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(px(last), py(last));
        ctx.stroke();
      }
    } else if (item.shape === 'rect') {
      const x1 = px(item.start), y1 = py(item.start), x2 = px(item.end), y2 = py(item.end);
      ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    } else if (item.shape === 'ellipse') {
      const x1 = px(item.start), y1 = py(item.start), x2 = px(item.end), y2 = py(item.end);
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
      const rx = Math.max(1, Math.abs(x2 - x1) / 2), ry = Math.max(1, Math.abs(y2 - y1) / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (item.shape === 'arrow') {
      const x1 = px(item.start), y1 = py(item.start), x2 = px(item.end), y2 = py(item.end);
      const ang = Math.atan2(y2 - y1, x2 - x1);
      const head = Math.max(12, lw * 3.6);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 6), y2 - head * Math.sin(ang - Math.PI / 6));
      ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 6), y2 - head * Math.sin(ang + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function applyMosaicRect(ctx, sourceCanvas, rx, ry, rw, rh) {
    const w = sourceCanvas.width, h = sourceCanvas.height;
    const x = Math.max(0, Math.floor(rx * w));
    const y = Math.max(0, Math.floor(ry * h));
    const bw = Math.min(w - x, Math.ceil(rw * w));
    const bh = Math.min(h - y, Math.ceil(rh * h));
    if (bw < 2 || bh < 2) return;
    const block = Math.max(10, Math.round(Math.max(w, h) / 72));
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.ceil(bw / block));
    small.height = Math.max(1, Math.ceil(bh / block));
    const sctx = small.getContext('2d');
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(sourceCanvas, x, y, bw, bh, 0, 0, small.width, small.height);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, 0, 0, small.width, small.height, x, y, bw, bh);
    ctx.restore();
  }

  function drawBakedPin(ctx, pin, idx, w, h) {
    const x = pin.x * w, y = pin.y * h;
    const r = Math.max(14, Math.min(28, Math.round(Math.max(w, h) * 0.0145)));
    ctx.save();
    ctx.translate(x, y - r * 1.12);
    ctx.shadowColor = 'rgba(0, 0, 0, 0.38)';
    ctx.shadowBlur = r * 0.6;
    ctx.shadowOffsetY = r * 0.2;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.moveTo(-r * 0.52, r * 0.72);
    ctx.lineTo(0, r * 1.38);
    ctx.lineTo(r * 0.52, r * 0.72);
    ctx.closePath();
    ctx.fillStyle = '#1f74f2';
    ctx.fill();
    ctx.lineWidth = Math.max(2, r * 0.14);
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
    ctx.shadowColor = 'transparent';
    ctx.fillStyle = '#ffffff';
    ctx.font = '700 ' + Math.round(r * 1.05) + 'px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(idx + 1), 0, 0.5);
    ctx.restore();
  }

  function hitTestStroke(item, pt, tol = 0.025) {
    if (item.shape === 'freehand') {
      return (item.points || []).some(p => Math.hypot(p.x - pt.x, p.y - pt.y) <= tol);
    }
    const minX = Math.min(item.start.x, item.end.x) - tol;
    const maxX = Math.max(item.start.x, item.end.x) + tol;
    const minY = Math.min(item.start.y, item.end.y) - tol;
    const maxY = Math.max(item.start.y, item.end.y) + tol;
    return pt.x >= minX && pt.x <= maxX && pt.y >= minY && pt.y <= maxY;
  }

  function hitTestMosaic(m, pt, tol = 0.015) {
    return pt.x >= m.x - tol && pt.x <= m.x + m.w + tol && pt.y >= m.y - tol && pt.y <= m.y + m.h + tol;
  }

  function formatPromptOutput(userNote, pins) {
    const note = String(userNote || '').trim();
    const lines = (pins || []).map((p, i) => {
      const txt = String(p.text || '').trim();
      const loc = Math.round(p.x * 100) + '%, ' + Math.round(p.y * 100) + '%';
      return (i + 1) + '. ' + (txt || '请查看此处标注') + '（位置 ' + loc + '）';
    });
    if (!lines.length) return note;
    const block = '[图片标注评论]\n' + lines.join('\n');
    return note ? note + '\n\n' + block : block;
  }

  function formatSketchTimestamp(date) {
    const d = date instanceof Date ? date : new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }

  async function canvasToFile(canvas, origName, sketchMode) {
    const base = sketchMode
      ? (origName && !/^白板绘图$/.test(origName) ? String(origName).replace(/\.(png|jpe?g|webp)$/i, '') : '草图-' + formatSketchTimestamp())
      : String(origName || 'annotated.png').replace(/\.(png|jpe?g|webp)$/i, '') + '-标注';
    const encode = (type, quality) => new Promise(res => canvas.toBlob(res, type, quality));
    let blob = await encode('image/png');
    let ext = '.png', mime = 'image/png';
    if (!blob || blob.size > MAX_EXPORT_BYTES) {
      blob = await encode('image/jpeg', 0.92);
      ext = '.jpg'; mime = 'image/jpeg';
      if (blob && blob.size > MAX_EXPORT_BYTES) blob = await encode('image/jpeg', 0.82);
    }
    if (!blob) throw new Error('图片导出失败');
    return new File([blob], base + ext, { type: mime, lastModified: Date.now() });
  }

  function createSketchCanvas(width, height, boardTheme) {
    const c = document.createElement('canvas');
    c.width = Math.max(320, Math.round(width || 1280));
    c.height = Math.max(200, Math.round(height || 800));
    const ctx = c.getContext('2d');
    ctx.fillStyle = boardTheme === 'dark' ? '#18181b' : '#ffffff';
    ctx.fillRect(0, 0, c.width, c.height);
    return c;
  }

  function open(opts) {
    if (!opts || (!opts.src && !opts.sketch)) return null;
    if (activeCloser) activeCloser();
    const isSketch = Boolean(opts.sketch);
    const initialBoard = opts.boardTheme === 'dark' ? 'dark' : 'light';

    const state = {
      sketch: isSketch,
      boardTheme: initialBoard,
      tool: opts.initialTool || 'draw',
      shape: 'freehand',
      color: opts.initialColor || (isSketch ? (initialBoard === 'dark' ? '#ffffff' : '#18181b') : COLORS[0].id),
      width: WIDTHS[1].id,
      zoom: 1,
      fitScale: 1,
      rotation: 0,
      origCanvas: null,
      workCanvas: null,
      strokes: [],
      mosaics: [],
      pins: [],
      activePinId: null,
      crop: null,
      undoStack: [],
      redoStack: [],
      draftStroke: null,
      draftMosaic: null,
      busy: false,
      closed: false,
    };

    const overlay = document.createElement('div');
    overlay.className = 'imga-overlay' + (isSketch ? ' is-sketch' : '');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', isSketch ? '白板绘图与草图' : '图片标注与编辑');
    overlay.innerHTML =
      '<div class="imga-topbar">' +
        '<div class="imga-top-left">' +
          '<span class="imga-filename">' + esc(opts.name || (isSketch ? '白板绘图' : '图片标注')) + '</span>' +
          '<span class="imga-dim-pill" data-imga-dim>读取中…</span>' +
        '</div>' +
        '<div class="imga-top-right">' +
          (isSketch
            ? '<button type="button" class="imga-top-btn" data-imga="toggle-board" title="切换白板 / 黑板画布背景">' + ic(initialBoard === 'dark' ? 'sun' : 'moon', 'ic-xs') + '<span>' + (initialBoard === 'dark' ? '切换白板' : '切换黑板') + '</span></button>'
            : '') +
          '<div class="imga-zoom-group">' +
            '<button type="button" class="imga-top-btn" data-imga="zoom-out" title="缩小" aria-label="缩小">−</button>' +
            '<span class="imga-zoom-val" data-imga-zoom>100%</span>' +
            '<button type="button" class="imga-top-btn" data-imga="zoom-in" title="放大" aria-label="放大">+</button>' +
            '<button type="button" class="imga-top-btn" data-imga="zoom-fit" title="适配窗口">适配</button>' +
          '</div>' +
          '<div class="imga-rotate-group">' +
            '<button type="button" class="imga-top-btn" data-imga="rotate-left" title="向左旋转 90° (Shift+R)" aria-label="向左旋转 90°">' + ic('rotate-ccw', 'ic-xs') + '<span class="imga-top-lbl">左旋</span></button>' +
            '<button type="button" class="imga-top-btn" data-imga="rotate-right" title="向右旋转 90° (R)" aria-label="向右旋转 90°">' + ic('rotate-cw', 'ic-xs') + '<span class="imga-top-lbl">右旋</span></button>' +
          '</div>' +
          '<button type="button" class="imga-top-btn" data-imga="undo" disabled title="撤销 (Ctrl+Z)">' + ic('undo', 'ic-xs') + '<span class="imga-top-lbl">撤销</span></button>' +
          '<button type="button" class="imga-top-btn" data-imga="redo" disabled title="重做 (Ctrl+Y)">' + ic('redo', 'ic-xs') + '<span class="imga-top-lbl">重做</span></button>' +
          '<button type="button" class="imga-top-btn" data-imga="reset" disabled title="' + (isSketch ? '清空全部绘制内容' : '清除全部标注并还原原图') + '">' + (isSketch ? '清空' : '还原') + '</button>' +
          '<button type="button" class="imga-top-btn" data-imga="download" title="' + (isSketch ? '下载草图 PNG' : '下载标注后的图片') + '">' + ic('download', 'ic-xs') + '<span class="imga-top-lbl">下载</span></button>' +
          '<span class="imga-top-sep" aria-hidden="true"></span>' +
          '<button type="button" class="imga-top-btn is-close" data-imga="close" aria-label="关闭 (Esc)" title="关闭 (Esc)">' + ic('x', 'ic-sm') + '<span class="imga-close-lbl">关闭</span></button>' +
        '</div>' +
      '</div>' +
      '<div class="imga-stage" data-imga-stage>' +
        '<div class="imga-loading" data-imga-loading><span class="spinner" aria-hidden="true"></span><span>正在加载高清画布…</span></div>' +
      '</div>' +
      '<div class="imga-bottom">' +
        '<div class="imga-subbar" data-imga-subbar></div>' +
        '<div class="imga-dock" role="toolbar" aria-label="' + (isSketch ? '白板绘图工具' : '图片标注工具') + '">' +
          '<span class="imga-grip" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>' +
          '<button type="button" class="imga-tool is-on" data-imga-tool="draw">' + ic('pencil', 'ic-sm') + '<span>' + (isSketch ? '画笔' : '标注') + '</span></button>' +
          '<button type="button" class="imga-tool" data-imga-tool="comment">' + ic('message-plus', 'ic-sm') + '<span>添加评论</span><span class="imga-tool-badge" data-imga-pin-count hidden>0</span></button>' +
          (isSketch ? '' : '<button type="button" class="imga-tool" data-imga-tool="mosaic">' + ic('workbench', 'ic-sm') + '<span>打码</span></button>') +
          '<button type="button" class="imga-tool" data-imga-tool="erase">' + ic('trash', 'ic-sm') + '<span>擦除</span></button>' +
          '<button type="button" class="imga-tool" data-imga-tool="crop">' + ic('expand', 'ic-sm') + '<span>裁剪缩放</span></button>' +
        '</div>' +
        '<form class="imga-prompt-bar" data-imga-form>' +
          '<span class="imga-prompt-stat" data-imga-stat>' + (isSketch ? '自由绘制草图、框图或流程，完成后自动附带到输入框' : '可直接在图上画圈或加评论') + '</span>' +
          '<input class="imga-prompt-input" name="note" type="text" autocomplete="off" placeholder="' + (isSketch ? '补充草图说明（可选）…' : '描述修改内容…') + '" value="' + esc(opts.initialNote || '') + '">' +
          '<button type="button" class="imga-apply-btn" data-imga="save">' + ic('check', 'ic-xs') + '<span>' + esc(opts.saveLabel || (isSketch ? '完成并附带' : '应用标注')) + '</span></button>' +
          (opts.allowSend !== false
            ? '<button type="submit" class="imga-apply-btn is-primary" data-imga="send">' + ic('send', 'ic-xs') + '<span>' + esc(opts.sendLabel || '附带发送') + '</span></button>'
            : '') +
        '</form>' +
      '</div>';

    document.body.appendChild(overlay);
    if (!MH.embed && MH.desktopOverlay && typeof MH.desktopOverlay.push === 'function') {
      MH.desktopOverlay.push('image-annotator', { dark: true, color: '#111217', symbolColor: '#e4e4e8' });
    }
    const stageEl = overlay.querySelector('[data-imga-stage]');
    const dimEl = overlay.querySelector('[data-imga-dim]');
    const zoomEl = overlay.querySelector('[data-imga-zoom]');
    const subbarEl = overlay.querySelector('[data-imga-subbar]');
    const statEl = overlay.querySelector('[data-imga-stat]');
    const pinCountEl = overlay.querySelector('[data-imga-pin-count]');
    const formEl = overlay.querySelector('[data-imga-form]');
    const undoBtn = overlay.querySelector('[data-imga="undo"]');
    const redoBtn = overlay.querySelector('[data-imga="redo"]');
    const resetBtn = overlay.querySelector('[data-imga="reset"]');

    let wrapEl = null, baseCanvas = null, drawCanvas = null, pinsLayer = null, cropLayer = null;

    function syncBoardToggleBtn() {
      if (!state.sketch) return;
      const toggleBtn = overlay.querySelector('[data-imga="toggle-board"]');
      if (toggleBtn) {
        toggleBtn.innerHTML = ic(state.boardTheme === 'dark' ? 'sun' : 'moon', 'ic-xs') + '<span>' + (state.boardTheme === 'dark' ? '切换白板' : '切换黑板') + '</span>';
      }
    }

    function snapshot() {
      return {
        workCanvas: state.workCanvas ? cloneCanvas(state.workCanvas) : null,
        origCanvas: state.sketch && state.origCanvas ? cloneCanvas(state.origCanvas) : null,
        boardTheme: state.boardTheme,
        color: state.color,
        rotation: state.rotation,
        crop: state.crop ? { ...state.crop } : null,
        strokes: state.strokes.map(s => ({ ...s, points: s.points ? s.points.map(p => ({ ...p })) : undefined, start: s.start ? { ...s.start } : undefined, end: s.end ? { ...s.end } : undefined })),
        mosaics: state.mosaics.map(m => ({ ...m })),
        pins: state.pins.map(p => ({ ...p })),
      };
    }

    function pushHistory() {
      state.undoStack.push(snapshot());
      if (state.undoStack.length > 30) state.undoStack.shift();
      state.redoStack.length = 0;
      updateHistoryUi();
    }

    function restoreSnap(snap) {
      if (!snap || !snap.workCanvas) return;
      state.workCanvas = cloneCanvas(snap.workCanvas);
      if (state.sketch && snap.origCanvas) state.origCanvas = cloneCanvas(snap.origCanvas);
      if (state.sketch && snap.boardTheme) state.boardTheme = snap.boardTheme;
      if (state.sketch && snap.color) state.color = snap.color;
      state.rotation = typeof snap.rotation === 'number' ? snap.rotation : 0;
      if (state.tool === 'crop' && snap.crop) state.crop = { ...snap.crop };
      state.strokes = snap.strokes.map(s => ({ ...s, points: s.points ? s.points.map(p => ({ ...p })) : undefined, start: s.start ? { ...s.start } : undefined, end: s.end ? { ...s.end } : undefined }));
      state.mosaics = snap.mosaics.map(m => ({ ...m }));
      state.pins = snap.pins.map(p => ({ ...p }));
      state.activePinId = null;
      syncBoardToggleBtn();
      syncCanvasSizes();
      redrawAll();
      renderPins();
      if (state.tool === 'crop' && state.crop) renderCropBox();
      renderSubbar();
      updateHistoryUi();
    }

    function updateHistoryUi() {
      if (undoBtn) undoBtn.disabled = !state.undoStack.length;
      if (redoBtn) redoBtn.disabled = !state.redoStack.length;
      const dirty = state.strokes.length + state.mosaics.length + state.pins.length > 0 ||
        state.rotation !== 0 ||
        (state.origCanvas && state.workCanvas && (state.origCanvas.width !== state.workCanvas.width || state.origCanvas.height !== state.workCanvas.height));
      if (resetBtn) resetBtn.disabled = !dirty;
      if (pinCountEl) {
        pinCountEl.textContent = String(state.pins.length);
        pinCountEl.hidden = !state.pins.length;
      }
      if (statEl) {
        const parts = [];
        if (state.rotation !== 0) parts.push('已旋转 ' + state.rotation + '°');
        if (state.strokes.length) parts.push(state.strokes.length + (state.sketch ? ' 笔绘制' : ' 处标注'));
        if (state.pins.length) parts.push(state.pins.length + ' 条评论');
        if (state.mosaics.length) parts.push(state.mosaics.length + ' 处打码');
        statEl.textContent = parts.length ? parts.join(' · ') : (state.sketch ? '自由绘制草图、框图或流程，完成后自动附带到输入框' : '直接在图上圈注或加评论');
        statEl.classList.toggle('has-edits', parts.length > 0);
      }
      if (state.workCanvas && dimEl) {
        dimEl.textContent = state.workCanvas.width + ' × ' + state.workCanvas.height;
      }
    }

    function syncCanvasSizes() {
      if (!state.workCanvas || !baseCanvas || !drawCanvas) return;
      const w = state.workCanvas.width, h = state.workCanvas.height;
      baseCanvas.width = w; baseCanvas.height = h;
      drawCanvas.width = w; drawCanvas.height = h;
      const stageW = Math.max(240, stageEl.clientWidth - 56);
      const stageH = Math.max(180, stageEl.clientHeight - 36);
      state.fitScale = Math.min(1, stageW / w, stageH / h);
      applyZoom();
    }

    function applyZoom() {
      if (!state.workCanvas || !baseCanvas || !wrapEl) return;
      const displayW = Math.max(120, Math.round(state.workCanvas.width * state.fitScale * state.zoom));
      const displayH = Math.max(80, Math.round(state.workCanvas.height * state.fitScale * state.zoom));
      baseCanvas.style.width = displayW + 'px';
      baseCanvas.style.height = displayH + 'px';
      wrapEl.style.width = displayW + 'px';
      wrapEl.style.height = displayH + 'px';
      if (zoomEl) zoomEl.textContent = Math.round(state.zoom * 100) + '%';
    }

    function redrawBase() {
      if (!state.workCanvas || !baseCanvas) return;
      const ctx = baseCanvas.getContext('2d');
      ctx.clearRect(0, 0, baseCanvas.width, baseCanvas.height);
      ctx.drawImage(state.workCanvas, 0, 0);
      for (const m of state.mosaics) {
        applyMosaicRect(ctx, state.workCanvas, m.x, m.y, m.w, m.h);
      }
    }

    function redrawDraw() {
      if (!drawCanvas) return;
      const ctx = drawCanvas.getContext('2d');
      const w = drawCanvas.width, h = drawCanvas.height;
      ctx.clearRect(0, 0, w, h);
      for (const s of state.strokes) drawStroke(ctx, s, w, h);
      if (state.draftStroke) drawStroke(ctx, state.draftStroke, w, h);
      if (state.draftMosaic) {
        ctx.save();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.22)';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = Math.max(2, Math.max(w, h) / 480);
        ctx.setLineDash([6, 4]);
        ctx.fillRect(state.draftMosaic.x * w, state.draftMosaic.y * h, state.draftMosaic.w * w, state.draftMosaic.h * h);
        ctx.strokeRect(state.draftMosaic.x * w, state.draftMosaic.y * h, state.draftMosaic.w * w, state.draftMosaic.h * h);
        ctx.restore();
      }
    }

    function redrawAll() {
      redrawBase();
      redrawDraw();
    }

    function renderSubbar() {
      if (!subbarEl) return;
      if (state.tool === 'draw') {
        subbarEl.hidden = false;
        subbarEl.innerHTML =
          SHAPES.map(s => '<button type="button" class="imga-shape-btn' + (state.shape === s.id ? ' is-on' : '') + '" data-imga-shape="' + s.id + '">' + esc(s.label) + '</button>').join('') +
          '<span class="imga-sub-sep"></span>' +
          '<div class="imga-colors">' + COLORS.map(c =>
            '<button type="button" class="imga-color-dot' + (state.color === c.id ? ' is-on' : '') + '" data-imga-color="' + c.id + '" style="background:' + c.id + '" title="' + esc(c.label) + '" aria-label="' + esc(c.label) + '"></button>'
          ).join('') + '</div>' +
          '<span class="imga-sub-sep"></span>' +
          WIDTHS.map(w => '<button type="button" class="imga-size-btn' + (state.width === w.id ? ' is-on' : '') + '" data-imga-width="' + w.id + '">' + esc(w.label) + '</button>').join('');
      } else if (state.tool === 'comment') {
        subbarEl.hidden = false;
        subbarEl.innerHTML =
          '<span>点击图像任意位置添加编号评论（支持拖动图钉微调位置）</span>' +
          (state.pins.length ? '<span class="imga-sub-sep"></span><span>已标 ' + state.pins.length + ' 条</span>' : '');
      } else if (state.tool === 'mosaic') {
        subbarEl.hidden = false;
        subbarEl.innerHTML = '<span>在敏感文字、密钥或隐私区域拖出矩形即可打上马赛克</span>';
      } else if (state.tool === 'erase') {
        subbarEl.hidden = false;
        subbarEl.innerHTML = '<span>点击或涂抹任意标注线条、形状或马赛克区域即可擦除</span>';
      } else if (state.tool === 'crop') {
        subbarEl.hidden = false;
        subbarEl.innerHTML =
          '<span>拖动白框裁剪，或旋转 / 缩放：</span>' +
          '<button type="button" class="imga-size-btn" data-imga="rotate-left">' + ic('rotate-ccw', 'ic-xs') + '左旋 90°</button>' +
          '<button type="button" class="imga-size-btn" data-imga="rotate-right">' + ic('rotate-cw', 'ic-xs') + '右旋 90°</button>' +
          '<span class="imga-sub-sep"></span>' +
          '<button type="button" class="imga-size-btn" data-imga="scale-75">缩放 75%</button>' +
          '<button type="button" class="imga-size-btn" data-imga="scale-50">缩放 50%</button>' +
          '<span class="imga-sub-sep"></span>' +
          '<button type="button" class="imga-shape-btn is-on" data-imga="crop-apply">应用裁剪</button>' +
          '<button type="button" class="imga-shape-btn" data-imga="crop-cancel">取消</button>';
      } else {
        subbarEl.hidden = true;
      }
    }

    function setTool(next) {
      if (state.tool === 'crop' && next !== 'crop') exitCropMode();
      state.tool = next;
      if (wrapEl) wrapEl.dataset.tool = next;
      overlay.querySelectorAll('[data-imga-tool]').forEach(b => b.classList.toggle('is-on', b.dataset.imgaTool === next));
      if (next === 'crop') enterCropMode();
      renderSubbar();
    }

    function renderPins() {
      if (!pinsLayer) return;
      pinsLayer.innerHTML = state.pins.map((pin, idx) => {
        const active = state.activePinId === pin.id;
        const flipLeft = pin.x > 0.62;
        const flipDown = pin.y < 0.14;
        const cls = 'imga-pin' + (active ? ' is-active' : '') + (flipLeft ? ' is-flip-left' : '') + (flipDown ? ' is-flip-down' : '');
        return '<div class="' + cls + '" data-pin-id="' + esc(pin.id) + '" style="left:' + (pin.x * 100).toFixed(2) + '%;top:' + (pin.y * 100).toFixed(2) + '%">' +
          '<button type="button" class="imga-pin-badge" data-pin-drag="' + esc(pin.id) + '" aria-label="评论 #' + (idx + 1) + '"><span class="imga-pin-num">' + (idx + 1) + '</span></button>' +
          (active
            ? '<div class="imga-pin-bubble">' +
                '<input type="text" class="imga-pin-input" data-pin-input="' + esc(pin.id) + '" placeholder="添加评论…" value="' + esc(pin.text || '') + '">' +
                '<button type="button" class="imga-pin-mini is-ok" data-pin-save="' + esc(pin.id) + '" title="确认 (Enter)" aria-label="确认">' + ic('check', 'ic-xs') + '</button>' +
                '<button type="button" class="imga-pin-mini is-del" data-pin-del="' + esc(pin.id) + '" title="删除评论" aria-label="删除">' + ic('trash', 'ic-xs') + '</button>' +
              '</div>'
            : (pin.text ? '<div class="imga-pin-preview" data-pin-open="' + esc(pin.id) + '" title="' + esc(pin.text) + '">' + esc(pin.text) + '</div>' : '')) +
        '</div>';
      }).join('');
      if (state.activePinId) {
        const inp = pinsLayer.querySelector('[data-pin-input="' + state.activePinId + '"]');
        if (inp) {
          inp.focus();
          inp.setSelectionRange(inp.value.length, inp.value.length);
        }
      }
    }

    function enterCropMode() {
      if (!cropLayer || !state.workCanvas) return;
      state.crop = { x: 0.08, y: 0.08, w: 0.84, h: 0.84 };
      cropLayer.hidden = false;
      renderCropBox();
    }

    function exitCropMode() {
      state.crop = null;
      if (cropLayer) { cropLayer.hidden = true; cropLayer.innerHTML = ''; }
    }

    function renderCropBox() {
      if (!cropLayer || !state.crop || !state.workCanvas) return;
      const c = state.crop;
      const pxW = Math.max(1, Math.round(c.w * state.workCanvas.width));
      const pxH = Math.max(1, Math.round(c.h * state.workCanvas.height));
      cropLayer.innerHTML =
        '<div class="imga-crop-box" data-crop-move style="left:' + (c.x * 100).toFixed(2) + '%;top:' + (c.y * 100).toFixed(2) + '%;width:' + (c.w * 100).toFixed(2) + '%;height:' + (c.h * 100).toFixed(2) + '%">' +
          '<div class="imga-crop-grid"></div>' +
          '<span class="imga-crop-handle" data-h="nw"></span>' +
          '<span class="imga-crop-handle" data-h="ne"></span>' +
          '<span class="imga-crop-handle" data-h="sw"></span>' +
          '<span class="imga-crop-handle" data-h="se"></span>' +
          '<span class="imga-crop-size">' + pxW + ' × ' + pxH + '</span>' +
        '</div>';
    }

    function applyCropNow() {
      if (!state.crop || !state.workCanvas) return;
      const c = state.crop;
      const sx = Math.round(c.x * state.workCanvas.width);
      const sy = Math.round(c.y * state.workCanvas.height);
      const sw = Math.max(16, Math.round(c.w * state.workCanvas.width));
      const sh = Math.max(16, Math.round(c.h * state.workCanvas.height));
      pushHistory();
      // Bake current mosaics onto workCanvas first, then crop
      const baked = document.createElement('canvas');
      baked.width = state.workCanvas.width;
      baked.height = state.workCanvas.height;
      const bctx = baked.getContext('2d');
      bctx.drawImage(state.workCanvas, 0, 0);
      for (const m of state.mosaics) applyMosaicRect(bctx, state.workCanvas, m.x, m.y, m.w, m.h);
      const next = document.createElement('canvas');
      next.width = sw; next.height = sh;
      next.getContext('2d').drawImage(baked, sx, sy, sw, sh, 0, 0, sw, sh);
      // Remap strokes & pins into cropped normalized coordinates
      const remapPt = p => ({ x: (p.x - c.x) / c.w, y: (p.y - c.y) / c.h });
      state.strokes = state.strokes.map(s => s.shape === 'freehand'
        ? { ...s, points: s.points.map(remapPt) }
        : { ...s, start: remapPt(s.start), end: remapPt(s.end) });
      state.pins = state.pins.map(p => ({ ...p, x: (p.x - c.x) / c.w, y: (p.y - c.y) / c.h }))
        .filter(p => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1);
      state.mosaics = [];
      state.workCanvas = next;
      exitCropMode();
      setTool('draw');
      syncCanvasSizes();
      redrawAll();
      renderPins();
      updateHistoryUi();
      if (MH.toast) MH.toast('已裁剪至 ' + sw + ' × ' + sh);
    }

    function scaleCanvasBy(factor) {
      if (!state.workCanvas) return;
      const nw = Math.max(64, Math.round(state.workCanvas.width * factor));
      const nh = Math.max(64, Math.round(state.workCanvas.height * factor));
      pushHistory();
      const next = document.createElement('canvas');
      next.width = nw; next.height = nh;
      const nctx = next.getContext('2d');
      nctx.imageSmoothingEnabled = true;
      nctx.imageSmoothingQuality = 'high';
      nctx.drawImage(state.workCanvas, 0, 0, nw, nh);
      state.workCanvas = next;
      syncCanvasSizes();
      redrawAll();
      updateHistoryUi();
      if (MH.toast) MH.toast('已缩放至 ' + nw + ' × ' + nh);
    }

    function rotateBy(dir) {
      if (!state.workCanvas) return;
      const step = dir >= 0 ? 1 : -1;
      pushHistory();
      state.workCanvas = rotateCanvas90(state.workCanvas, step);
      state.strokes = state.strokes.map(s => (s.shape === 'freehand'
        ? { ...s, points: (s.points || []).map(p => rotateNormalizedPoint(p, step)) }
        : { ...s, start: rotateNormalizedPoint(s.start, step), end: rotateNormalizedPoint(s.end, step) }));
      state.mosaics = state.mosaics.map(m => rotateNormalizedRect(m, step));
      state.pins = state.pins.map(p => {
        const np = rotateNormalizedPoint(p, step);
        return { ...p, x: np.x, y: np.y };
      });
      if (state.crop) state.crop = rotateNormalizedRect(state.crop, step);
      state.rotation = (state.rotation + (step >= 0 ? 90 : 270)) % 360;
      state.zoom = 1;
      syncCanvasSizes();
      redrawAll();
      renderPins();
      if (state.tool === 'crop' && state.crop) renderCropBox();
      updateHistoryUi();
    }

    function composeFinalCanvas() {
      const out = document.createElement('canvas');
      out.width = state.workCanvas.width;
      out.height = state.workCanvas.height;
      const ctx = out.getContext('2d');
      ctx.drawImage(state.workCanvas, 0, 0);
      for (const m of state.mosaics) applyMosaicRect(ctx, state.workCanvas, m.x, m.y, m.w, m.h);
      for (const s of state.strokes) drawStroke(ctx, s, out.width, out.height);
      state.pins.forEach((pin, idx) => drawBakedPin(ctx, pin, idx, out.width, out.height));
      return out;
    }

    async function finish(shouldSend) {
      if (state.busy || !state.workCanvas) return;
      // Commit active pin text if open
      if (state.activePinId) {
        const inp = pinsLayer?.querySelector('[data-pin-input="' + state.activePinId + '"]');
        const p = state.pins.find(x => x.id === state.activePinId);
        if (inp && p) p.text = inp.value.trim();
        state.activePinId = null;
      }
      state.busy = true;
      overlay.querySelectorAll('.imga-apply-btn').forEach(b => { b.disabled = true; });
      try {
        const finalCanvas = composeFinalCanvas();
        const file = await canvasToFile(finalCanvas, opts.name, state.sketch);
        const noteText = formEl ? formEl.elements.note.value : '';
        const promptText = formatPromptOutput(noteText, state.pins);
        const pinsList = state.pins.map((p, i) => ({ index: i + 1, x: p.x, y: p.y, text: p.text || '' }));
        const payload = {
          file,
          promptText,
          noteText: noteText.trim(),
          pins: pinsList,
          comments: pinsList,
          send: !!shouldSend,
        };
        close();
        if (typeof opts.onSave === 'function') await opts.onSave(payload);
        else if (typeof opts.onApply === 'function') await opts.onApply(payload);
        else MH.emit('compose:annotated-image', payload);
      } catch (err) {
        if (MH.toast) MH.toast(err?.message || '图片导出失败');
      } finally {
        state.busy = false;
        if (!state.closed) overlay.querySelectorAll('.imga-apply-btn').forEach(b => { b.disabled = false; });
      }
    }

    function normPoint(e) {
      const r = drawCanvas.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width))),
        y: Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height))),
      };
    }

    function bindCanvasEvents() {
      let drawing = false, erasingDirty = false;
      drawCanvas.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !state.workCanvas) return;
        const pt = normPoint(e);
        if (state.tool === 'comment') {
          e.preventDefault();
          pushHistory();
          const pin = { id: 'p_' + Math.random().toString(36).slice(2, 8), x: pt.x, y: pt.y, text: '' };
          state.pins.push(pin);
          state.activePinId = pin.id;
          renderPins();
          renderSubbar();
          updateHistoryUi();
          return;
        }
        if (state.tool === 'draw') {
          drawing = true;
          drawCanvas.setPointerCapture(e.pointerId);
          state.draftStroke = state.shape === 'freehand'
            ? { shape: 'freehand', color: state.color, width: state.width, points: [pt] }
            : { shape: state.shape, color: state.color, width: state.width, start: pt, end: pt };
          redrawDraw();
        } else if (state.tool === 'mosaic') {
          drawing = true;
          drawCanvas.setPointerCapture(e.pointerId);
          state.draftMosaic = { startX: pt.x, startY: pt.y, x: pt.x, y: pt.y, w: 0, h: 0 };
          redrawDraw();
        } else if (state.tool === 'erase') {
          drawing = true;
          erasingDirty = false;
          drawCanvas.setPointerCapture(e.pointerId);
          eraseAt(pt);
        }
      });

      function eraseAt(pt) {
        const hitStrokeIdx = state.strokes.findIndex(s => hitTestStroke(s, pt));
        const hitMosaicIdx = state.mosaics.findIndex(m => hitTestMosaic(m, pt));
        if (hitStrokeIdx >= 0 || hitMosaicIdx >= 0) {
          if (!erasingDirty) { pushHistory(); erasingDirty = true; }
          if (hitStrokeIdx >= 0) state.strokes.splice(hitStrokeIdx, 1);
          if (hitMosaicIdx >= 0) state.mosaics.splice(hitMosaicIdx, 1);
          redrawAll();
          updateHistoryUi();
        }
      }

      drawCanvas.addEventListener('pointermove', (e) => {
        if (!drawing) return;
        const pt = normPoint(e);
        if (state.tool === 'draw' && state.draftStroke) {
          if (state.draftStroke.shape === 'freehand') state.draftStroke.points.push(pt);
          else state.draftStroke.end = pt;
          redrawDraw();
        } else if (state.tool === 'mosaic' && state.draftMosaic) {
          const dm = state.draftMosaic;
          dm.x = Math.min(dm.startX, pt.x);
          dm.y = Math.min(dm.startY, pt.y);
          dm.w = Math.abs(pt.x - dm.startX);
          dm.h = Math.abs(pt.y - dm.startY);
          redrawDraw();
        } else if (state.tool === 'erase') {
          eraseAt(pt);
        }
      });

      const endDraw = () => {
        if (!drawing) return;
        drawing = false;
        if (state.tool === 'draw' && state.draftStroke) {
          const s = state.draftStroke;
          state.draftStroke = null;
          const meaningful = s.shape === 'freehand' ? s.points.length >= 1 : Math.hypot(s.end.x - s.start.x, s.end.y - s.start.y) > 0.005;
          if (meaningful) {
            pushHistory();
            state.strokes.push(s);
            updateHistoryUi();
          }
          redrawDraw();
        } else if (state.tool === 'mosaic' && state.draftMosaic) {
          const dm = state.draftMosaic;
          state.draftMosaic = null;
          if (dm.w > 0.008 && dm.h > 0.008) {
            pushHistory();
            state.mosaics.push({ x: dm.x, y: dm.y, w: dm.w, h: dm.h });
            updateHistoryUi();
          }
          redrawAll();
        }
      };
      drawCanvas.addEventListener('pointerup', endDraw);
      drawCanvas.addEventListener('pointercancel', endDraw);

      // Pin drag & bubble events
      let dragPin = null, dragMoved = false, dragStart = null;
      pinsLayer.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const badge = e.target.closest('[data-pin-drag]');
        if (!badge) return;
        e.stopPropagation();
        const pin = state.pins.find(p => p.id === badge.dataset.pinDrag);
        if (!pin) return;
        dragPin = pin;
        dragMoved = false;
        dragStart = { x: e.clientX, y: e.clientY };
        badge.setPointerCapture(e.pointerId);
      });
      pinsLayer.addEventListener('pointermove', (e) => {
        if (!dragPin || !dragStart) return;
        if (!dragMoved && Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) < 4) return;
        if (!dragMoved) { pushHistory(); dragMoved = true; }
        const pt = normPoint(e);
        dragPin.x = pt.x; dragPin.y = pt.y;
        const node = pinsLayer.querySelector('[data-pin-id="' + dragPin.id + '"]');
        if (node) {
          node.style.left = (pt.x * 100).toFixed(2) + '%';
          node.style.top = (pt.y * 100).toFixed(2) + '%';
        }
      });
      pinsLayer.addEventListener('pointerup', () => {
        if (!dragPin) return;
        const pin = dragPin;
        const wasMoved = dragMoved;
        dragPin = null; dragMoved = false; dragStart = null;
        if (!wasMoved) {
          state.activePinId = state.activePinId === pin.id ? null : pin.id;
          renderPins();
        }
      });
      pinsLayer.addEventListener('click', (e) => {
        const saveBtn = e.target.closest('[data-pin-save]');
        if (saveBtn) {
          const pin = state.pins.find(p => p.id === saveBtn.dataset.pinSave);
          const inp = pinsLayer.querySelector('[data-pin-input="' + saveBtn.dataset.pinSave + '"]');
          if (pin && inp) pin.text = inp.value.trim();
          state.activePinId = null;
          renderPins();
          updateHistoryUi();
          return;
        }
        const delBtn = e.target.closest('[data-pin-del]');
        if (delBtn) {
          pushHistory();
          state.pins = state.pins.filter(p => p.id !== delBtn.dataset.pinDel);
          state.activePinId = null;
          renderPins();
          renderSubbar();
          updateHistoryUi();
          return;
        }
        const openPrev = e.target.closest('[data-pin-open]');
        if (openPrev) {
          state.activePinId = openPrev.dataset.pinOpen;
          renderPins();
        }
      });
      pinsLayer.addEventListener('keydown', (e) => {
        const inp = e.target.closest('[data-pin-input]');
        if (!inp) return;
        e.stopPropagation();
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          const pin = state.pins.find(p => p.id === inp.dataset.pinInput);
          if (pin) pin.text = inp.value.trim();
          state.activePinId = null;
          renderPins();
          updateHistoryUi();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          state.activePinId = null;
          renderPins();
        }
      });

      // Crop drag handles
      let cropOp = null;
      cropLayer.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || !state.crop) return;
        const handle = e.target.closest('[data-h]');
        const mover = e.target.closest('[data-crop-move]');
        if (!handle && !mover) return;
        e.preventDefault();
        const pt = normPoint(e);
        cropOp = { kind: handle ? handle.dataset.h : 'move', startPt: pt, orig: { ...state.crop } };
        cropLayer.setPointerCapture(e.pointerId);
      });
      cropLayer.addEventListener('pointermove', (e) => {
        if (!cropOp || !state.crop) return;
        const pt = normPoint(e);
        const dx = pt.x - cropOp.startPt.x, dy = pt.y - cropOp.startPt.y;
        const o = cropOp.orig;
        const min = 0.08;
        if (cropOp.kind === 'move') {
          state.crop.x = Math.max(0, Math.min(1 - o.w, o.x + dx));
          state.crop.y = Math.max(0, Math.min(1 - o.h, o.y + dy));
        } else {
          let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
          if (cropOp.kind.includes('w')) x1 = Math.max(0, Math.min(x2 - min, o.x + dx));
          if (cropOp.kind.includes('e')) x2 = Math.min(1, Math.max(x1 + min, o.x + o.w + dx));
          if (cropOp.kind.includes('n')) y1 = Math.max(0, Math.min(y2 - min, o.y + dy));
          if (cropOp.kind.includes('s')) y2 = Math.min(1, Math.max(y1 + min, o.y + o.h + dy));
          state.crop = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
        }
        renderCropBox();
      });
      cropLayer.addEventListener('pointerup', () => { cropOp = null; });
    }

    overlay.addEventListener('click', (e) => {
      const toolBtn = e.target.closest('[data-imga-tool]');
      if (toolBtn) { setTool(toolBtn.dataset.imgaTool); return; }
      const shapeBtn = e.target.closest('[data-imga-shape]');
      if (shapeBtn) { state.shape = shapeBtn.dataset.imgaShape; renderSubbar(); return; }
      const colorBtn = e.target.closest('[data-imga-color]');
      if (colorBtn) { state.color = colorBtn.dataset.imgaColor; renderSubbar(); return; }
      const widthBtn = e.target.closest('[data-imga-width]');
      if (widthBtn) { state.width = Number(widthBtn.dataset.imgaWidth) || 5.5; renderSubbar(); return; }
      const act = e.target.closest('[data-imga]')?.dataset.imga;
      if (!act) return;
      if (act === 'close') close();
      else if (act === 'zoom-in') { state.zoom = Math.min(3, +(state.zoom + 0.25).toFixed(2)); applyZoom(); }
      else if (act === 'zoom-out') { state.zoom = Math.max(0.5, +(state.zoom - 0.25).toFixed(2)); applyZoom(); }
      else if (act === 'zoom-fit') { state.zoom = 1; applyZoom(); }
      else if (act === 'rotate-left') rotateBy(-1);
      else if (act === 'rotate-right') rotateBy(1);
      else if (act === 'undo' && state.undoStack.length) {
        state.redoStack.push(snapshot());
        restoreSnap(state.undoStack.pop());
      } else if (act === 'redo' && state.redoStack.length) {
        state.undoStack.push(snapshot());
        restoreSnap(state.redoStack.pop());
      } else if (act === 'reset' && state.origCanvas) {
        pushHistory();
        state.workCanvas = cloneCanvas(state.origCanvas);
        state.strokes = []; state.mosaics = []; state.pins = []; state.activePinId = null; state.rotation = 0; state.zoom = 1;
        exitCropMode();
        syncCanvasSizes();
        redrawAll();
        renderPins();
        updateHistoryUi();
      } else if (act === 'crop-apply') applyCropNow();
      else if (act === 'crop-cancel') { exitCropMode(); setTool('draw'); }
      else if (act === 'scale-75') scaleCanvasBy(0.75);
      else if (act === 'scale-50') scaleCanvasBy(0.5);
      else if (act === 'toggle-board' && state.sketch && state.workCanvas) {
        pushHistory();
        const prev = state.boardTheme;
        state.boardTheme = prev === 'dark' ? 'light' : 'dark';
        const w = state.workCanvas.width, h = state.workCanvas.height;
        const fresh = createSketchCanvas(w, h, state.boardTheme);
        state.origCanvas = cloneCanvas(fresh);
        state.workCanvas = fresh;
        if (prev === 'light' && state.color === '#18181b') state.color = '#ffffff';
        else if (prev === 'dark' && state.color === '#ffffff') state.color = '#18181b';
        syncBoardToggleBtn();
        redrawAll();
        renderSubbar();
        updateHistoryUi();
      } else if (act === 'download' && state.workCanvas) {
        downloadAnnotatorCanvas();
      } else if (act === 'save') finish(false);
    });

    function downloadAnnotatorCanvas() {
      if (!state.workCanvas) return;
      const dlName = state.sketch
        ? ('草图-' + formatSketchTimestamp() + '.png')
        : (String(opts.name || 'image').replace(IMG_EXT_RE, '') + '-标注.png');
      downloadImage(() => composeFinalCanvas(), dlName, { forceExt: true, toastText: '已保存图片' });
    }

    if (stageEl) {
      stageEl.addEventListener('contextmenu', (e) => {
        if (state.closed || !state.workCanvas) return;
        if (e.target && e.target.closest && e.target.closest('input, textarea, .imga-pin-bubble')) return;
        const hasHistory = state.undoStack.length > 0 || state.redoStack.length > 0;
        const items = [
          { id: 'copy', title: '复制当前图片', icon: ic('copy'), kbd: ['Ctrl', 'C'] },
          { id: 'download', title: '下载当前图片', icon: ic('download') },
          { type: 'sep' },
          { id: 'rotate-left', title: '向左旋转 90°', icon: ic('rotate-ccw'), kbd: ['Shift', 'R'] },
          { id: 'rotate-right', title: '向右旋转 90°', icon: ic('rotate-cw'), kbd: ['R'] },
          { id: 'zoom-fit', title: '适配窗口', icon: ic('expand') },
          hasHistory ? { type: 'sep' } : null,
          hasHistory ? { id: 'undo', title: '撤销', icon: ic('undo'), kbd: ['Ctrl', 'Z'], disabled: !state.undoStack.length } : null,
          hasHistory ? { id: 'redo', title: '重做', icon: ic('redo'), kbd: ['Ctrl', 'Y'], disabled: !state.redoStack.length } : null,
        ];
        openMenuAtEvent(e, {
          items,
          label: '画布图片操作',
          onSelect: (it) => {
            if (it.id === 'copy') {
              copyImage(() => composeFinalCanvas());
            } else if (it.id === 'download') {
              downloadAnnotatorCanvas();
            } else if (it.id === 'rotate-left') {
              rotateBy(-1);
            } else if (it.id === 'rotate-right') {
              rotateBy(1);
            } else if (it.id === 'zoom-fit') {
              state.zoom = 1;
              applyZoom();
            } else if (it.id === 'undo' && state.undoStack.length) {
              state.redoStack.push(snapshot());
              restoreSnap(state.undoStack.pop());
            } else if (it.id === 'redo' && state.redoStack.length) {
              state.undoStack.push(snapshot());
              restoreSnap(state.redoStack.pop());
            }
          },
        });
      });
    }

    if (formEl) {
      formEl.addEventListener('submit', (e) => {
        e.preventDefault();
        finish(true);
      });
    }

    function onKeyDown(e) {
      if (state.closed) return;
      const inField = isEditableTarget(e.target) || isEditableTarget(document.activeElement);
      if (e.key === 'Escape') {
        if (MH.menu && typeof MH.menu.isOpen === 'function' && MH.menu.isOpen()) {
          e.preventDefault();
          e.stopPropagation();
          MH.menu.close();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        if (state.activePinId) { state.activePinId = null; renderPins(); return; }
        if (state.tool === 'crop') { exitCropMode(); setTool('draw'); return; }
        close();
        return;
      }
      if (!inField && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'c') {
        if (state.workCanvas && !hasTextSelection()) {
          e.preventDefault();
          e.stopPropagation();
          copyImage(() => composeFinalCanvas());
        }
      } else if (!inField && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) {
          if (state.redoStack.length) { state.undoStack.push(snapshot()); restoreSnap(state.redoStack.pop()); }
        } else if (state.undoStack.length) {
          state.redoStack.push(snapshot());
          restoreSnap(state.undoStack.pop());
        }
      } else if (!inField && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        if (state.redoStack.length) { state.undoStack.push(snapshot()); restoreSnap(state.redoStack.pop()); }
      } else if (!inField && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        rotateBy(e.shiftKey ? -1 : 1);
      }
    }
    const onResize = () => { if (!state.closed) syncCanvasSizes(); };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);

    function close() {
      if (state.closed) return;
      state.closed = true;
      if (MH.menu && typeof MH.menu.close === 'function') MH.menu.close(true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
      if (!MH.embed && MH.desktopOverlay && typeof MH.desktopOverlay.pop === 'function') {
        MH.desktopOverlay.pop('image-annotator');
      }
      overlay.remove();
      if (activeCloser === close) activeCloser = null;
      if (typeof opts.onClose === 'function') opts.onClose();
    }
    activeCloser = close;

    function mountCanvas(c) {
      if (state.closed) return;
      state.origCanvas = cloneCanvas(c);
      state.workCanvas = c;

      stageEl.innerHTML =
        '<div class="imga-canvas-wrap" data-tool="' + esc(state.tool) + '">' +
          '<div class="imga-canvas-clip">' +
            '<canvas class="imga-canvas-base"></canvas>' +
            '<canvas class="imga-canvas-draw"></canvas>' +
            '<div class="imga-crop-layer" hidden></div>' +
          '</div>' +
          '<div class="imga-pins-layer"></div>' +
        '</div>';
      wrapEl = stageEl.querySelector('.imga-canvas-wrap');
      baseCanvas = stageEl.querySelector('.imga-canvas-base');
      drawCanvas = stageEl.querySelector('.imga-canvas-draw');
      pinsLayer = stageEl.querySelector('.imga-pins-layer');
      cropLayer = stageEl.querySelector('.imga-crop-layer');
      bindCanvasEvents();
      syncCanvasSizes();
      redrawAll();
      updateHistoryUi();
    }

    renderSubbar();
    if (isSketch) {
      mountCanvas(createSketchCanvas(opts.width || 1280, opts.height || 800, state.boardTheme));
    } else {
      loadImageElement(opts.src).then((img) => {
        if (state.closed) return;
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext('2d').drawImage(img, 0, 0);
        mountCanvas(c);
      }).catch((err) => {
        if (state.closed) return;
        stageEl.innerHTML = '<div class="imga-loading"><span>' + esc(err?.message || '图片加载失败') + '</span></div>';
      });
    }

    return close;
  }

  function openSketch(opts) {
    return open(Object.assign({
      sketch: true,
      width: 1280,
      height: 800,
      boardTheme: 'light',
      name: '白板绘图',
      saveLabel: '完成并附带',
      sendLabel: '附带发送',
    }, opts || {}));
  }

  MH.copyImage = copyImage;
  MH.imageActions = {
    copyImage,
    downloadImage,
    attachImageToComposer,
    copyTextSafe,
    sanitizeImageFilename,
    openMenuAtEvent,
    openContextMenu: openImageContextMenu,
    bindLightbox,
  };
  MH.imageContextMenu = {
    open: openImageContextMenu,
    openCustom: openMenuAtEvent,
    bindLightbox,
  };
  MH.imageAnnotator = {
    open,
    openSketch,
    formatPromptOutput,
    isOpen: () => !!activeCloser,
    close: () => { if (activeCloser) activeCloser(); },
  };
})();
