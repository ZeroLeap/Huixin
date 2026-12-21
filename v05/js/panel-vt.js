/* Plain-text projection of the active VT screen, for the bounded PTY transcript. */
(function () {
  'use strict';
  const ESC = '\x1b';
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const dimension = (n, fallback, high) => Number.isInteger(n) ? clamp(n, 1, high) : fallback;
  const mark = /\p{Mark}/u;

  function cellWidth(code, character) {
    if (code < 127) return 1;
    if (mark.test(character) || code === 0x200d) return 0;
    // CJK wide/fullwidth and common supplementary ideographs / emoji.
    return (code >= 0x1100 && code <= 0x115f) || code === 0x2329 || code === 0x232a
      || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
      || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)
      || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd) ? 2 : 1;
  }

  const CURSOR_KEYS = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D', Home: 'H', End: 'F' };
  const EDITING_KEYS = { Insert: 2, Delete: 3, PageUp: 5, PageDown: 6, F5: 15, F6: 17, F7: 18, F8: 19, F9: 20, F10: 21, F11: 23, F12: 24 };
  const SIMPLE_KEYS = { Enter: '\r', Tab: '\t', Escape: ESC, Backspace: '\x7f' };
  let lastScreenInput = null, lastScreenCols = 0, lastScreenRows = 0, lastScreenOut = '';

  function screen(text, options = {}) {
    const cols = dimension(options.cols, 100, 500), rows = dimension(options.rows, 30, 200);
    // The server retains at most 256 KiB. Bound standalone calls as well.
    const raw = String(text || '');
    text = raw.length > 262144 ? raw.slice(-262144) : raw;
    if (text === lastScreenInput && cols === lastScreenCols && rows === lastScreenRows) return lastScreenOut;
    const newPage = () => ({ lines: Array(rows), x: 0, y: 0, top: 0, bottom: rows - 1, wrap: true, pending: false, saved: [0, 0] });
    const linePool = [];
    let main = newPage(), p = main;

    function allocLine() {
      return linePool.length ? linePool.pop() : [];
    }
    function recycleLine(line) {
      if (line && linePool.length < rows) { line.length = 0; linePool.push(line); }
    }
    function move(x, y) {
      p.x = x < 0 ? 0 : x >= cols ? cols - 1 : x;
      p.y = y < 0 ? 0 : y >= rows ? rows - 1 : y;
      p.pending = false;
    }
    function scroll(top, bottom, count) {
      const span = bottom - top + 1;
      const shift = Math.min(count < 0 ? -count : count, span);
      if (!shift) return;
      const lines = p.lines;
      if (count > 0) {
        for (let y = top; y < top + shift; y++) recycleLine(lines[y]);
        for (let y = top; y <= bottom - shift; y++) lines[y] = lines[y + shift];
        for (let y = bottom - shift + 1; y <= bottom; y++) lines[y] = undefined;
      } else {
        for (let y = bottom - shift + 1; y <= bottom; y++) recycleLine(lines[y]);
        for (let y = bottom; y >= top + shift; y--) lines[y] = lines[y - shift];
        for (let y = top; y < top + shift; y++) lines[y] = undefined;
      }
    }
    function lineFeed() {
      p.pending = false;
      if (p.y === p.bottom) scroll(p.top, p.bottom, 1);
      else if (p.y + 1 < rows) p.y++;
    }
    // An empty string marks the trailing cell of a double-width character.
    function clearRange(line, start, end) {
      if (!line || !line.length) return;
      if (line[start] === '') start--;
      if (line[end + 1] === '') end++;
      const lo = start < 0 ? 0 : start;
      const hi = end + 1 < line.length ? end + 1 : line.length;
      for (let x = lo; x < hi; x++) line[x] = undefined;
    }
    function write(character, code) {
      const width = cellWidth(code, character);
      if (!width) {
        const line = p.lines[p.y];
        let last = p.pending ? p.x : p.x - 1;
        if (line && line[last] === '') last--;
        if (line && line[last]) line[last] += character;
        return;
      }
      if (p.wrap && (p.pending || (width === 2 && cols > 1 && p.x === cols - 1))) {
        lineFeed();
        p.x = 0;
      }
      let line = p.lines[p.y];
      if (!line) line = p.lines[p.y] = allocLine();
      const px = p.x;
      if (width === 1) {
        if (line[px] === '' && px > 0) line[px - 1] = undefined;
        if (line[px + 1] === '') line[px + 1] = undefined;
      } else {
        clearRange(line, px, px + width - 1);
      }
      line[px] = character;
      if (width === 2 && px + 1 < cols) line[px + 1] = '';
      p.pending = px + width >= cols;
      p.x = px + width < cols ? px + width : cols - 1;
    }
    const params = [];
    function csi(start, end, cmd) {
      let idx = start;
      const privateMode = idx < end && text.charCodeAt(idx) === 63; // '?'
      if (privateMode) idx++;
      params.length = 0;
      let val = 0;
      for (let k = idx; k < end; k++) {
        const c = text.charCodeAt(k);
        if (c >= 48 && c <= 57) {
          val = val * 10 + (c - 48);
          if (val > 65535) val = 65535;
        } else if (c === 59) {
          params.push(val);
          val = 0;
        } else {
          return;
        }
      }
      params.push(val);
      const n = params[0] || 1, mode = params[0] || 0;
      if (privateMode) {
        if (cmd !== 'h' && cmd !== 'l') return;
        for (let k = 0; k < params.length; k++) {
          const value = params[k];
          if (value === 47 || value === 1047 || value === 1049) {
            if (cmd === 'h' && p === main) p = newPage();
            if (cmd === 'l') p = main;
          } else if (value === 7) { p.wrap = cmd === 'h'; p.pending = false; }
        }
        return;
      }
      switch (cmd) {
        case 'A': move(p.x, p.y - n); break;
        case 'B': case 'e': move(p.x, p.y + n); break;
        case 'C': case 'a': move(p.x + n, p.y); break;
        case 'D': move(p.x - n, p.y); break;
        case 'E': move(0, p.y + n); break;
        case 'F': move(0, p.y - n); break;
        case 'G': case '\x60': move(n - 1, p.y); break;
        case 'd': move(p.x, n - 1); break;
        case 'H': case 'f': move((params[1] || 1) - 1, n - 1); break;
        case 's': p.saved = [p.x, p.y]; break;
        case 'u': move(p.saved[0], p.saved[1]); break;
        case 'K':
          if (mode === 2) p.lines[p.y] = undefined;
          else if (mode < 2) clearRange(p.lines[p.y], mode ? 0 : p.x, mode ? p.x : cols - 1);
          break;
        case 'J':
          if (mode === 2) p.lines = Array(rows);
          else if (mode < 2) {
            clearRange(p.lines[p.y], mode ? 0 : p.x, mode ? p.x : cols - 1);
            p.lines.fill(undefined, mode ? 0 : p.y + 1, mode ? p.y : rows);
          }
          break;
        case 'X': clearRange(p.lines[p.y], p.x, Math.min(cols - 1, p.x + n - 1)); break;
        case 'P': p.lines[p.y]?.splice(p.x, Math.min(cols, n)); break;
        case '@':
          if (p.lines[p.y]) {
            p.lines[p.y].splice(p.x, 0, ...Array(Math.min(cols - p.x, n)));
            p.lines[p.y].length = Math.min(p.lines[p.y].length, cols);
          }
          break;
        case 'L': case 'M':
          if (p.y >= p.top && p.y <= p.bottom) scroll(p.y, p.bottom, cmd === 'M' ? n : -n);
          break;
        case 'S': case 'T': scroll(p.top, p.bottom, cmd === 'S' ? n : -n); break;
        case 'r': {
          const top = n - 1, bottom = (params[1] || rows) - 1;
          if (top >= 0 && top < bottom && bottom < rows) { p.top = top; p.bottom = bottom; move(0, 0); }
          break;
        }
      }
    }
    const len = text.length;
    for (let i = 0; i < len;) {
      const c0 = text.charCodeAt(i);
      if (c0 >= 32 && c0 <= 126) {
        if (p.wrap && p.pending) {
          lineFeed();
          p.x = 0;
        }
        let line = p.lines[p.y];
        if (!line) line = p.lines[p.y] = allocLine();
        const px = p.x;
        if (line[px] === '' && px > 0) line[px - 1] = undefined;
        if (line[px + 1] === '') line[px + 1] = undefined;
        line[px] = text[i];
        p.pending = px + 1 >= cols;
        p.x = px + 1 < cols ? px + 1 : cols - 1;
        i++;
        continue;
      }
      if (c0 === 10 || c0 === 11 || c0 === 12) { lineFeed(); i++; continue; }
      if (c0 === 13) { move(0, p.y); i++; continue; }
      if (c0 === 8) { move(p.x - 1, p.y); i++; continue; }
      if (c0 === 9) { move(((p.x >> 3) + 1) << 3, p.y); i++; continue; }
      if (c0 === 27 || c0 === 0x9b || c0 === 0x9d || c0 === 0x90) {
        i++;
        const ch = c0 === 27 ? text[i++] : c0 === 155 ? '[' : c0 === 157 ? ']' : 'P';
        if (ch === '[') {
          const start = i;
          while (i < len) {
            const b = text.charCodeAt(i);
            if (b < 0x20 || b > 0x3f) break;
            i++;
          }
          if (i === len) break;
          const end = text.charCodeAt(i);
          if (end >= 0x40 && end <= 0x7e) {
            if (i - start <= 64) csi(start, i, text[i]);
            i++;
          }
        } else if (ch === ']' || ch === 'P' || ch === '^' || ch === '_' || ch === 'X') {
          // Consume OSC/DCS including clipboard, title and hyperlink payloads.
          while (i < len) {
            const b = text.charCodeAt(i++);
            if ((ch === ']' && b === 7) || b === 0x9c) break;
            if (b === 27 && text.charCodeAt(i) === 92) { i++; break; }
          }
        } else if (ch === '7') p.saved = [p.x, p.y];
        else if (ch === '8') move(p.saved[0], p.saved[1]);
        else if (ch === 'D' || ch === 'E') { lineFeed(); if (ch === 'E') p.x = 0; }
        else if (ch === 'M') {
          if (p.y === p.top) scroll(p.top, p.bottom, -1);
          else move(p.x, p.y - 1);
        } else if (ch === 'c') { main = newPage(); p = main; }
        else if (ch) {
          const cc = ch.charCodeAt(0);
          if (cc >= 0x20 && cc <= 0x2f) {
            while (i < len) {
              const b = text.charCodeAt(i);
              if (b < 0x20 || b > 0x2f) break;
              i++;
            }
            i++; // Charset designator or another ESC intermediate sequence.
          }
        }
        continue;
      }
      if (c0 < 32 || (c0 >= 0x7f && c0 <= 0x9f)) { i++; continue; }
      const code = text.codePointAt(i);
      const step = code > 0xffff ? 2 : 1;
      write(step === 1 ? text[i] : text.slice(i, i + 2), code);
      i += step;
    }
    const result = new Array(rows);
    for (let y = 0; y < rows; y++) {
      const line = p.lines[y];
      if (!line || !line.length) { result[y] = ''; continue; }
      let s = '';
      for (let x = 0; x < line.length; x++) {
        const cell = line[x];
        s += cell === undefined ? ' ' : cell;
      }
      result[y] = s.trimEnd();
    }
    while (result.length && !result[result.length - 1]) result.pop();
    const out = result.join('\n');
    lastScreenInput = text;
    lastScreenCols = cols;
    lastScreenRows = rows;
    lastScreenOut = out;
    return out;
  }

  function key(event) {
    if (!event || event.isComposing || event.metaKey || typeof event.key !== 'string') return null;
    const k = event.key;
    if (event.getModifierState?.('AltGraph')) return [...k].length === 1 ? k : null;
    if (event.ctrlKey && event.shiftKey && /^[CV]$/i.test(k)) return null;
    const modifier = 1 + Number(!!event.shiftKey) + 2 * Number(!!event.altKey) + 4 * Number(!!event.ctrlKey);
    if (Object.hasOwn(CURSOR_KEYS, k)) return ESC + '[' + (modifier > 1 ? '1;' + modifier : '') + CURSOR_KEYS[k];
    if (Object.hasOwn(EDITING_KEYS, k)) return ESC + '[' + EDITING_KEYS[k] + (modifier > 1 ? ';' + modifier : '') + '~';
    if (/^F[1-4]$/.test(k)) return ESC + (modifier > 1 ? '[1;' + modifier : 'O') + 'PQRS'[Number(k[1]) - 1];
    if (k === 'Tab' && event.shiftKey) return ESC + '[Z';
    const prefix = event.altKey ? ESC : '';
    if (Object.hasOwn(SIMPLE_KEYS, k)) return prefix + SIMPLE_KEYS[k];
    if ([...k].length !== 1) return null;
    if (event.ctrlKey) {
      if (k === ' ' || k === '2') return prefix + '\x00';
      const n = k.toUpperCase().charCodeAt(0);
      return n >= 64 && n <= 95 ? prefix + String.fromCharCode(n - 64) : null;
    }
    return prefix + k;
  }

  window.MH.panelVT = { screen, key };
})();
