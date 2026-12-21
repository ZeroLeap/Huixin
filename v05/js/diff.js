/* 彗心 v05 · 文件差异（MH.diff）
   parse(unifiedText, opts)            统一 diff 文本 → [{ path, oldPath, status, adds, dels, hunks:[{ header, oldStart, newStart, lines:[{ type, text, oldNo, newNo }] }] }]
   fromTexts(oldText, newText, path)   两段全文 → 同样的文件对象（Myers 线性空间算法，3 行上下文）
   renderFile(file, opts) / renderFiles(files, opts) / stats(files)
   兼容：git diff（含改名、二进制、带引号的中文路径）、裸 hunk、CRLF、\ No newline，以及后端 artifacts 不带 @@ 的整文件格式。 */
(function () {
  'use strict';
  const MH = (window.MH = window.MH || {});
  MH.actions = MH.actions || {};
  const D = (MH.diff = MH.diff || {});

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  const escText = (s) => (/[&<>]/.test(s) ? s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : s);
  const icon = (name, cls) => (MH.icon ? MH.icon(name, cls) : '');
  const CONTEXT = 3;

  /* =====================================================================
     解析统一 diff
     ===================================================================== */
  const RE_HUNK = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+ ?(.*)$/;

  /** git 带引号路径："a/\344\270\255.txt" → a/中.txt */
  function unquote(s) {
    if (s[0] !== '"') return s;
    let pct = '';
    const MAP = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, '\\': 92 };
    const byte = (b) => { pct += '%' + (b < 16 ? '0' : '') + b.toString(16); };
    for (let i = 1; i < s.length; i++) {
      const c = s[i];
      if (c === '"') break;
      if (c === '\\' && i + 1 < s.length) {
        const nx = s[++i];
        if (nx >= '0' && nx <= '7') {
          let o = nx;
          while (o.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') o += s[++i];
          byte(parseInt(o, 8) & 255);
        } else byte(MAP[nx] != null ? MAP[nx] : nx.charCodeAt(0) & 255);
      } else {
        let e;
        try { e = encodeURIComponent(c); } catch (err) { e = '%3F'; }
        if (e[0] === '%') pct += e; else byte(c.charCodeAt(0));
      }
    }
    try { return decodeURIComponent(pct); } catch (err) { return pct.replace(/%([0-9a-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16))); }
  }

  /** ---/+++ 行里的路径；/dev/null 返回 null */
  function headerPath(line) {
    let p = line.slice(4);
    if (p[0] === '"') {
      let e = 1;
      while (e < p.length && p[e] !== '"') e += p[e] === '\\' ? 2 : 1;
      p = unquote(p.slice(0, e + 1));
    } else {
      const t = p.indexOf('\t');
      if (t >= 0) p = p.slice(0, t);
      p = p.replace(/\s+$/, '');
    }
    return p === '/dev/null' ? null : p;
  }
  const PREFIX = /^[abciow12]\//;
  const strip = (p, re) => (p && re.test(p) ? p.replace(re, '') : p);

  /** diff --git a/x b/y → [x, y]（路径可含空格、可带引号） */
  function gitPaths(rest) {
    if (rest[0] === '"') {
      let e = 1;
      while (e < rest.length && rest[e] !== '"') e += rest[e] === '\\' ? 2 : 1;
      const a = unquote(rest.slice(0, e + 1));
      const r2 = rest.slice(e + 2);
      return [a, r2[0] === '"' ? unquote(r2) : r2];
    }
    const q = rest.indexOf(' "');
    if (q > 0) return [rest.slice(0, q), unquote(rest.slice(q + 1))];
    if (rest.length % 2 === 1) {
      const half = (rest.length - 1) / 2, a = rest.slice(0, half), b = rest.slice(half + 1);
      if (a.replace(PREFIX, '') === b.replace(PREFIX, '')) return [a, b];
    }
    const k = rest.lastIndexOf(' b/');
    if (k > 0) return [rest.slice(0, k), rest.slice(k + 1)];
    const sp = rest.indexOf(' ');
    return sp > 0 ? [rest.slice(0, sp), rest.slice(sp + 1)] : [rest, rest];
  }

  /** 统一 diff 文本 → 文件数组。opts: { path, status, context（无 @@ 的整文件格式压缩成几行上下文，默认 3；传 false 保留全部） } */
  D.parse = function (text, opts) {
    opts = opts || {};
    const src = String(text == null ? '' : text);
    const lines = src.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const files = [];
    let f = null, h = null, oldLeft = 0, newLeft = 0, counted = false, o = 0, nn = 0;

    const newFile = (init) => {
      f = Object.assign({ path: '', oldPath: null, status: 'modified', adds: 0, dels: 0, hunks: [], binary: false, _git: false, _hdr: false }, init);
      files.push(f);
      h = null;
      return f;
    };
    const ensureFile = () => f || newFile({ path: opts.path || '', oldPath: opts.path || '', status: opts.status || 'modified', _bare: true });
    const startHunk = (header, m) => {
      ensureFile();
      if (m) {
        const os = +m[1], oc = m[2] == null ? 1 : +m[2], ns = +m[3], nc = m[4] == null ? 1 : +m[4];
        h = { header: header, oldStart: os, newStart: ns, oldLines: oc, newLines: nc, lines: [], _counted: true };
        o = os; nn = ns; oldLeft = oc; newLeft = nc; counted = true;
        if (oc === 0) o = os + 1;
        if (nc === 0) nn = ns + 1;
      } else {
        const prev = f.hunks.length ? 1 : 0;
        if (!prev) { o = 1; nn = 1; }
        h = { header: header, oldStart: o, newStart: nn, oldLines: 0, newLines: 0, lines: [], _implicit: !header };
        counted = false;
      }
      f.hunks.push(h);
    };
    const addLine = (line) => {
      const c0 = line[0];
      if (c0 === '+') { h.lines.push({ type: 'add', text: line.slice(1), oldNo: null, newNo: nn++ }); f.adds++; newLeft--; }
      else if (c0 === '-') { h.lines.push({ type: 'del', text: line.slice(1), oldNo: o++, newNo: null }); f.dels++; oldLeft--; }
      else { h.lines.push({ type: 'ctx', text: line.slice(1), oldNo: o++, newNo: nn++ }); oldLeft--; newLeft--; }
    };

    for (let li = 0; li < lines.length; li++) {
      let line = lines[li];
      if (line.charCodeAt(line.length - 1) === 13) line = line.slice(0, -1);
      const c0 = line[0];
      if (h && c0 === '\\') { const last = h.lines[h.lines.length - 1]; if (last) last.noEol = true; continue; }
      if (h && counted && (oldLeft > 0 || newLeft > 0) && (c0 === ' ' || c0 === '+' || c0 === '-' || line === '')) { addLine(line || ' '); continue; }
      if (line.startsWith('diff --git ')) {
        const ps = gitPaths(line.slice(11));
        newFile({ oldPath: strip(ps[0], PREFIX), path: strip(ps[1], PREFIX), _git: true });
        continue;
      }
      if (f && f._git && !h && !f._hdr) {
        let m;
        if (/^new file mode /.test(line)) { f.status = 'added'; f.oldPath = null; continue; }
        if (/^deleted file mode /.test(line)) { f.status = 'deleted'; continue; }
        if ((m = /^(?:rename|copy) from (.*)$/.exec(line))) { f.oldPath = unquote(m[1]); f.status = 'renamed'; f._ren = true; continue; }
        if ((m = /^(?:rename|copy) to (.*)$/.exec(line))) { f.path = unquote(m[1]); f.status = 'renamed'; f._ren = true; continue; }
        if (/^(?:index |similarity index |dissimilarity index |old mode |new mode )/.test(line)) continue;
      }
      if (line.startsWith('--- ') && li + 1 < lines.length && lines[li + 1].startsWith('+++ ')) {
        const op = headerPath(line), np = headerPath(lines[li + 1].replace(/\r$/, ''));
        li++;
        if (!(f && f._git && !f._hdr && !f.hunks.length)) newFile({});
        f._hdr = true;
        const git = f._git || ((op === null || /^a\//.test(op)) && (np === null || /^b\//.test(np)));
        const a = git ? strip(op, /^a\//) : op, b = git ? strip(np, /^b\//) : np;
        if (a === null && b !== null) { f.status = 'added'; f.oldPath = null; f.path = b; }
        else if (b === null && a !== null) { f.status = 'deleted'; f.path = a; f.oldPath = a; }
        else if (a !== null && b !== null) {
          if (!f._ren) { f.path = b; f.oldPath = a; }
          if (a !== b) f.status = 'renamed';
        }
        h = null;
        continue;
      }
      if (line.startsWith('@@')) { startHunk(line, RE_HUNK.exec(line)); continue; }
      if (/^Binary files .* differ$/.test(line) || line === 'GIT binary patch') { ensureFile().binary = true; h = null; continue; }
      let mv;
      if (f && (mv = /^Moved to: (.+)$/.exec(line))) { f.oldPath = f.path; f.path = mv[1].trim(); f.status = 'renamed'; h = null; continue; }
      if (c0 === ' ' || c0 === '+' || c0 === '-') {
        if (!h) startHunk('', null);
        addLine(line);
        continue;
      }
      if (line === '' && h && !counted) { addLine(' '); continue; }
      h = null;
    }

    const ctxN = opts.context === false ? Infinity : opts.context == null ? CONTEXT : Math.max(0, opts.context | 0);
    for (const file of files) {
      if (!file.path) file.path = file.oldPath || opts.path || '';
      if (file.oldPath == null && file.status !== 'added') file.oldPath = file.path;
      const out = [];
      for (const hk of file.hunks) {
        const rows = hk.lines;
        if (!hk._counted) while (rows.length && rows[rows.length - 1].type === 'ctx' && rows[rows.length - 1].text === '') rows.pop();
        if (!hk._implicit) {
          hk.oldLines = 0; hk.newLines = 0;
          for (const ln of rows) { if (ln.oldNo != null) hk.oldLines++; if (ln.newNo != null) hk.newLines++; }
          delete hk._implicit; delete hk._counted;
          out.push(hk);
          continue;
        }
        if (ctxN === Infinity) { const one = buildHunks(rows, Infinity); if (one.length) out.push(one[0]); }
        else out.push.apply(out, buildHunks(rows, ctxN));
      }
      file.hunks = out;
      if (file._bare && !opts.status && file.hunks.length === 1) {
        const hk = file.hunks[0];
        if (hk.oldLines === 0 && hk.oldStart === 0 && hk.newLines > 0) { file.status = 'added'; file.oldPath = null; }
        else if (hk.newLines === 0 && hk.newStart === 0 && hk.oldLines > 0) file.status = 'deleted';
      }
      file.adds = 0; file.dels = 0;
      for (const hk of file.hunks) for (const ln of hk.lines) { if (ln.type === 'add') file.adds++; else if (ln.type === 'del') file.dels++; }
      delete file._git; delete file._hdr; delete file._bare; delete file._ren;
    }
    return files;
  };

  /* =====================================================================
     整文件对比：Myers O((N+M)D) 线性空间 + 唯一行剔除 + 代价上限
     ===================================================================== */
  function splitLines(t) {
    t = t == null ? '' : String(t).replace(/\r\n?/g, '\n');
    if (!t) return { lines: [], noEol: false };
    const noEol = t[t.length - 1] !== '\n';
    const lines = t.split('\n');
    if (!noEol) lines.pop();
    return { lines: lines, noEol: noEol };
  }

  /** diff-match-patch 的 bisect，改成整数数组；返回分割点 [x, y] 或 null */
  function bisect(a, aLo, aHi, b, bLo, bHi, limit) {
    const N = aHi - aLo, M = bHi - bLo;
    const maxD = Math.ceil((N + M) / 2), off = maxD, len = 2 * maxD + 2;
    const v1 = new Int32Array(len).fill(-1), v2 = new Int32Array(len).fill(-1);
    v1[off + 1] = 0; v2[off + 1] = 0;
    const delta = N - M, front = (delta & 1) !== 0;
    let k1s = 0, k1e = 0, k2s = 0, k2e = 0;
    for (let d = 0; d < maxD; d++) {
      if (d > limit) {
        let bx = -1, by = -1, best = -1;
        for (let k = -d; k <= d; k++) {
          const x = v1[off + k];
          if (x < 0) continue;
          const y = x - k;
          if (x <= N && y <= M && y >= 0 && x + y > best && x + y < N + M) { best = x + y; bx = x; by = y; }
        }
        return best > 0 ? [bx, by] : null;
      }
      for (let k1 = -d + k1s; k1 <= d - k1e; k1 += 2) {
        const i1 = off + k1;
        let x1 = k1 === -d || (k1 !== d && v1[i1 - 1] < v1[i1 + 1]) ? v1[i1 + 1] : v1[i1 - 1] + 1;
        let y1 = x1 - k1;
        while (x1 < N && y1 < M && a[aLo + x1] === b[bLo + y1]) { x1++; y1++; }
        v1[i1] = x1;
        if (x1 > N) k1e += 2;
        else if (y1 > M) k1s += 2;
        else if (front) {
          const i2 = off + delta - k1;
          if (i2 >= 0 && i2 < len && v2[i2] !== -1 && x1 >= N - v2[i2]) return [x1, y1];
        }
      }
      for (let k2 = -d + k2s; k2 <= d - k2e; k2 += 2) {
        const i2 = off + k2;
        let x2 = k2 === -d || (k2 !== d && v2[i2 - 1] < v2[i2 + 1]) ? v2[i2 + 1] : v2[i2 - 1] + 1;
        let y2 = x2 - k2;
        while (x2 < N && y2 < M && a[aHi - 1 - x2] === b[bHi - 1 - y2]) { x2++; y2++; }
        v2[i2] = x2;
        if (x2 > N) k2e += 2;
        else if (y2 > M) k2s += 2;
        else if (!front) {
          const i1 = off + delta - k2;
          if (i1 >= 0 && i1 < len && v1[i1] !== -1) {
            const x1 = v1[i1], y1 = off + x1 - i1;
            if (x1 >= N - x2) return [x1, y1];
          }
        }
      }
    }
    return null;
  }

  /** 把 a[aLo,aHi) 与 b[bLo,bHi) 的公共子序列配对按顺序写入 out（x0, y0, x1, y1 …） */
  function lcs(a, aLo, aHi, b, bLo, bHi, out, limit) {
    while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) { out.push(aLo, bLo); aLo++; bLo++; }
    let ea = aHi, eb = bHi;
    while (ea > aLo && eb > bLo && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
    const N = ea - aLo, M = eb - bLo;
    if (N > 0 && M > 0) {
      if (N === 1 || M === 1) {
        if (N === 1) { for (let j = bLo; j < eb; j++) if (b[j] === a[aLo]) { out.push(aLo, j); break; } }
        else { for (let i = aLo; i < ea; i++) if (a[i] === b[bLo]) { out.push(i, bLo); break; } }
      } else {
        const sp = bisect(a, aLo, ea, b, bLo, eb, limit);
        if (sp && sp[0] + sp[1] > 0 && sp[0] + sp[1] < N + M) {
          lcs(a, aLo, aLo + sp[0], b, bLo, bLo + sp[1], out, limit);
          lcs(a, aLo + sp[0], ea, b, bLo + sp[1], eb, out, limit);
        }
      }
    }
    for (let k = 0; k < aHi - ea; k++) out.push(ea + k, eb + k);
  }

  /** 行号对齐：返回整文件的行序列 [{ type, text, oldNo, newNo }] */
  function alignRows(A, B) {
    const a = A.lines, b = B.lines, N = a.length, M = b.length;
    const ids = new Map();
    const idOf = (s) => { let v = ids.get(s); if (v === undefined) { v = ids.size + 1; ids.set(s, v); } return v; };
    const ai = new Int32Array(N), bi = new Int32Array(M);
    for (let i = 0; i < N; i++) ai[i] = idOf(i === N - 1 && A.noEol ? a[i] + '\u0000' : a[i]);
    for (let j = 0; j < M; j++) bi[j] = idOf(j === M - 1 && B.noEol ? b[j] + '\u0000' : b[j]);
    const inA = new Set(ai), inB = new Set(bi);
    const ax = [], bx = [];
    for (let i = 0; i < N; i++) if (inB.has(ai[i])) ax.push(i);
    for (let j = 0; j < M; j++) if (inA.has(bi[j])) bx.push(j);
    const a2 = Int32Array.from(ax, (i) => ai[i]), b2 = Int32Array.from(bx, (j) => bi[j]);
    const pairs = [];
    const limit = Math.max(256, Math.ceil(Math.sqrt(a2.length + b2.length) * 6));
    lcs(a2, 0, a2.length, b2, 0, b2.length, pairs, limit);
    const rows = [];
    let i = 0, j = 0;
    for (let p = 0; p <= pairs.length; p += 2) {
      const pi = p < pairs.length ? ax[pairs[p]] : N, pj = p < pairs.length ? bx[pairs[p + 1]] : M;
      for (; i < pi; i++) rows.push({ type: 'del', text: a[i], oldNo: i + 1, newNo: null });
      for (; j < pj; j++) rows.push({ type: 'add', text: b[j], oldNo: null, newNo: j + 1 });
      if (pi < N && pj < M) { rows.push({ type: 'ctx', text: a[pi], oldNo: pi + 1, newNo: pj + 1 }); i = pi + 1; j = pj + 1; }
    }
    for (const r of rows) {
      if ((A.noEol && r.oldNo === N && r.type !== 'add') || (B.noEol && r.newNo === M && r.type !== 'del')) r.noEol = true;
    }
    return rows;
  }

  /** 整文件行序列 → 带 ctxN 行上下文的 hunk 列表 */
  function buildHunks(rows, ctxN) {
    const n = rows.length, ch = [];
    for (let k = 0; k < n; k++) if (rows[k].type !== 'ctx') ch.push(k);
    if (!ch.length) return [];
    const ranges = [];
    let s = Math.max(0, ch[0] - ctxN), e = Math.min(n, ch[0] + 1 + ctxN);
    for (let c = 1; c < ch.length; c++) {
      const k = ch[c];
      if (k - ctxN <= e) e = Math.min(n, k + 1 + ctxN);
      else { ranges.push([s, e]); s = k - ctxN; e = Math.min(n, k + 1 + ctxN); }
    }
    ranges.push([s, e]);
    const fmt = (st, cnt) => (cnt === 1 ? '' + st : st + ',' + cnt);
    return ranges.map((r) => {
      const lines = rows.slice(r[0], r[1]);
      let os = 0, ns = 0, oc = 0, nc = 0;
      for (const ln of lines) {
        if (ln.oldNo != null) { if (!oc) os = ln.oldNo; oc++; }
        if (ln.newNo != null) { if (!nc) ns = ln.newNo; nc++; }
      }
      if (!oc) { os = 0; for (let k = r[0] - 1; k >= 0; k--) if (rows[k].oldNo != null) { os = rows[k].oldNo; break; } }
      if (!nc) { ns = 0; for (let k = r[0] - 1; k >= 0; k--) if (rows[k].newNo != null) { ns = rows[k].newNo; break; } }
      return { header: '@@ -' + fmt(os, oc) + ' +' + fmt(ns, nc) + ' @@', oldStart: os, newStart: ns, oldLines: oc, newLines: nc, lines: lines };
    });
  }

  /** 两段全文对比。oldText 为空 → 新增；newText 为空 → 删除 */
  D.fromTexts = function (oldText, newText, path, opts) {
    opts = opts || {};
    const A = splitLines(oldText), B = splitLines(newText);
    const status = !A.lines.length && B.lines.length ? 'added' : A.lines.length && !B.lines.length ? 'deleted' : 'modified';
    const rows = alignRows(A, B);
    let adds = 0, dels = 0;
    for (const r of rows) { if (r.type === 'add') adds++; else if (r.type === 'del') dels++; }
    const ctxN = opts.context === false ? Infinity : opts.context == null ? CONTEXT : Math.max(0, opts.context | 0);
    return { path: path || '', oldPath: status === 'added' ? null : path || '', status: status, adds: adds, dels: dels, hunks: buildHunks(rows, ctxN) };
  };

  D.stats = function (files) {
    const s = { files: 0, adds: 0, dels: 0 };
    for (const f of files || []) { s.files++; s.adds += f.adds || 0; s.dels += f.dels || 0; }
    return s;
  };
  D._buildHunks = buildHunks;

  /* =====================================================================
     渲染
     ===================================================================== */
  const STATUS = { modified: '修改', added: '新增', deleted: '删除', renamed: '重命名' };
  const NAME_LANG = { dockerfile: 'sh', makefile: 'sh', gnumakefile: 'sh', '.bashrc': 'sh', '.zshrc': 'sh', '.profile': 'sh', '.bash_profile': 'sh', '.env': 'ini', '.gitconfig': 'ini', '.editorconfig': 'ini', '.npmrc': 'ini' };
  const TEXT_EXT = /\.(?:md|mdx|markdown|txt|log|csv|tsv|rst|adoc)$/i;

  /** 由文件名推断高亮语言（交给 MH.md.normLang 归一），未知返回 '' */
  function langOf(p) {
    const base = String(p || '').split(/[\\\/]/).pop().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAME_LANG, base)) return NAME_LANG[base];
    if (/^\.env\./.test(base)) return 'ini';
    const m = /\.([a-z0-9+#_-]+)$/.exec(base);
    if (!m || !MH.md || !MH.md.normLang) return '';
    return MH.md.normLang(m[1]);
  }
  D.langOf = langOf;

  /** 高亮结果按行切开：跨行的 span 在行尾关闭、下一行重新打开 */
  function splitHtmlLines(html) {
    const out = [], openStack = [], closeStack = [];
    let cur = '', i = 0;
    const n = html.length;
    while (i < n) {
      const c = html.charCodeAt(i);
      if (c === 60) {
        const e = html.indexOf('>', i);
        if (e < 0) { cur += html.slice(i); break; }
        const tag = html.slice(i, e + 1);
        if (tag.charCodeAt(1) === 47) { openStack.pop(); closeStack.pop(); }
        else {
          openStack.push(tag);
          let endName = 1;
          while (endName < tag.length - 1) {
            const tc = tag.charCodeAt(endName);
            if (!((tc >= 48 && tc <= 57) || (tc >= 65 && tc <= 90) || (tc >= 97 && tc <= 122) || tc === 95)) break;
            endName++;
          }
          closeStack.push('</' + tag.slice(1, endName) + '>');
        }
        cur += tag;
        i = e + 1;
        continue;
      }
      if (c === 10) {
        for (let k = closeStack.length - 1; k >= 0; k--) cur += closeStack[k];
        out.push(cur);
        cur = openStack.length ? openStack.join('') : '';
        i++;
        continue;
      }
      let j = i + 1;
      while (j < n) { const d = html.charCodeAt(j); if (d === 60 || d === 10) break; j++; }
      cur += html.slice(i, j);
      i = j;
    }
    out.push(cur);
    return out;
  }
  function hlLines(texts, lang) {
    if (!texts.length) return [];
    if (!lang || !MH.md || !MH.md.highlight) return texts.map(escText);
    const out = splitHtmlLines(MH.md.highlight(texts.join('\n'), lang));
    return out.length === texts.length ? out : texts.map(escText);
  }

  /* ---------- 词级差异：成对的删除行/新增行标出变化的词 ---------- */
  const CJK = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
  const TOK = new RegExp('[' + CJK + ']|[^\\s\\p{P}\\p{S}' + CJK + ']+|\\s+|[\\s\\S]', 'gu');
  function toRanges(toks, keep) {
    const r = [];
    let pos = 0;
    for (let k = 0; k < toks.length; k++) {
      const L = toks[k].length;
      if (!keep[k]) {
        const last = r[r.length - 1];
        if (last && last[1] === pos) last[1] = pos + L; else r.push([pos, pos + L]);
      }
      pos += L;
    }
    return r;
  }
  let wordDpBuf = new Uint16Array(0);
  function wordRanges(a, b) {
    if (a === b || a.length > 1000 || b.length > 1000) return null;
    const ta = a.match(TOK) || [], tb = b.match(TOK) || [];
    const n = ta.length, m = tb.length;
    if (!n || !m || n * m > 90000) return null;
    const ka = new Uint8Array(n), kb = new Uint8Array(m);
    let pre = 0, same = 0, sameNonWs = 0;
    while (pre < n && pre < m && ta[pre] === tb[pre]) {
      ka[pre] = 1; kb[pre] = 1;
      same += ta[pre].length;
      if (/\S/.test(ta[pre])) sameNonWs++;
      pre++;
    }
    let endA = n, endB = m;
    while (endA > pre && endB > pre && ta[endA - 1] === tb[endB - 1]) {
      endA--; endB--;
      ka[endA] = 1; kb[endB] = 1;
      same += ta[endA].length;
      if (/\S/.test(ta[endA])) sameNonWs++;
    }
    const rn = endA - pre, rm = endB - pre;
    if (rn > 0 && rm > 0) {
      const w = rm + 1, need = (rn + 1) * w;
      if (wordDpBuf.length < need) wordDpBuf = new Uint16Array(need);
      const dp = wordDpBuf;
      dp.fill(0, rn * w, need);
      for (let i = rn - 1; i >= 0; i--) {
        const row = i * w, nextRow = (i + 1) * w, tokA = ta[pre + i];
        dp[row + rm] = 0;
        for (let j = rm - 1; j >= 0; j--) {
          dp[row + j] = tokA === tb[pre + j]
            ? dp[nextRow + j + 1] + 1
            : (dp[nextRow + j] >= dp[row + j + 1] ? dp[nextRow + j] : dp[row + j + 1]);
        }
      }
      let i = 0, j = 0;
      while (i < rn && j < rm) {
        if (ta[pre + i] === tb[pre + j]) {
          ka[pre + i] = 1; kb[pre + j] = 1;
          same += ta[pre + i].length;
          if (/\S/.test(ta[pre + i])) sameNonWs++;
          i++; j++;
        } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
        else j++;
      }
    }
    if (!sameNonWs || (2 * same) / (a.length + b.length) < 0.4) return null;
    return { a: toRanges(ta, ka), b: toRanges(tb, kb) };
  }
  /** 在已高亮的 HTML 上按文字偏移套 <mark>；遇到标签先关再开，保证嵌套合法 */
  function overlay(html, ranges) {
    if (!ranges || !ranges.length) return html;
    let out = '', t = 0, ri = 0, open = false, i = 0;
    const n = html.length;
    while (i < n) {
      const c = html[i];
      if (c === '<') {
        const e = html.indexOf('>', i);
        if (e < 0) { out += html.slice(i); break; }
        if (open) { out += '</mark>'; open = false; }
        out += html.slice(i, e + 1);
        i = e + 1;
        continue;
      }
      const semi = c === '&' ? html.indexOf(';', i) : -1;
      const len = semi > i ? semi - i + 1 : 1;
      while (ri < ranges.length && ranges[ri][1] <= t) ri++;
      const want = ri < ranges.length && ranges[ri][0] <= t;
      if (want && !open) { out += '<mark class="diff-word">'; open = true; }
      else if (!want && open) { out += '</mark>'; open = false; }
      out += html.slice(i, i + len);
      i += len;
      t++;
    }
    if (open) out += '</mark>';
    return out;
  }

  const NOEOL = '<span class="diff-noeol" role="img" aria-label="文件末尾没有换行符" data-tip="文件末尾没有换行符">' + icon('alert-circle', 'ic-xs') + '</span>';
  function rowHtml(ln, code) {
    const t = ln.type === 'add' || ln.type === 'del' ? ln.type : 'ctx';
    return '<tr class="diff-line diff-' + t + '">' +
      '<td class="diff-no"' + (ln.oldNo != null ? ' data-no="' + ln.oldNo + '"' : '') + '></td>' +
      '<td class="diff-no"' + (ln.newNo != null ? ' data-no="' + ln.newNo + '"' : '') + '></td>' +
      '<td class="diff-sign">' + (t === 'add' ? '+' : t === 'del' ? '−' : '') + '</td>' +
      '<td class="diff-code">' + code + (ln.noEol ? NOEOL : '') + '</td></tr>';
  }
  function hunkHeader(h) {
    if (h.header) return h.header;
    const f = (s, c) => (c === 1 ? '' + s : s + ',' + c);
    return '@@ -' + f(h.oldStart, h.oldLines) + ' +' + f(h.newStart, h.newLines) + ' @@';
  }
  function pathHtml(p, cls) {
    const k = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    const dir = k >= 0 ? p.slice(0, k + 1) : '', base = k >= 0 ? p.slice(k + 1) : p;
    return '<span class="diff-path' + (cls ? ' ' + cls : '') + '">' + (dir ? '<span class="diff-dir">' + esc(dir) + '</span>' : '') + '<span class="diff-base">' + esc(base || p) + '</span></span>';
  }

  let lazyBodySeq = 0;
  const lazyBodies = new Map();
  const LAZY_BODY_MAX = 512;
  let restBodySeq = 0;
  const restBodies = new Map();
  const REST_BODY_MAX = 256;
  const bodyHtmlCache = typeof WeakMap === 'function' ? new WeakMap() : null;

  function renderHunkRows(h, startRow, endRow, lang, opts) {
    const lines = h.lines;
    const lo = startRow || 0;
    const hi = Math.min(lines.length, endRow == null ? lines.length : endRow);
    const sliceLen = hi - lo;
    if (sliceLen <= 0) return '';
    const oT = [], nT = [], oI = [], nI = [];
    for (let r = lo; r < hi; r++) {
      const ln = lines[r];
      const rel = r - lo;
      if (ln.type !== 'add') { oI.push(rel); oT.push(ln.text); }
      if (ln.type !== 'del') { nI.push(rel); nT.push(ln.text); }
    }
    const hl = opts.highlight === false ? (t) => t.map(escText) : (t) => hlLines(t, lang);
    const oH = hl(oT), nH = hl(nT), code = new Array(sliceLen);
    for (let k = 0; k < oI.length; k++) if (lines[lo + oI[k]].type === 'del') code[oI[k]] = oH[k];
    for (let k = 0; k < nI.length; k++) code[nI[k]] = nH[k];
    if (opts.wordDiff !== false) {
      for (let r = lo; r < hi;) {
        if (lines[r].type !== 'del') { r++; continue; }
        const d0 = r;
        while (r < hi && lines[r].type === 'del') r++;
        const a0 = r;
        while (r < hi && lines[r].type === 'add') r++;
        const pairs = Math.min(a0 - d0, r - a0);
        for (let k = 0; k < pairs; k++) {
          const wr = wordRanges(lines[d0 + k].text, lines[a0 + k].text);
          if (wr) {
            code[d0 + k - lo] = overlay(code[d0 + k - lo], wr.a);
            code[a0 + k - lo] = overlay(code[a0 + k - lo], wr.b);
          }
        }
      }
    }
    let out = '';
    for (let r = lo; r < hi; r++) out += rowHtml(lines[r], code[r - lo]);
    return out;
  }

  function renderRestRows(rec) {
    let out = '';
    for (let hi = rec.startHunk; hi < rec.hunks.length; hi++) {
      const h = rec.hunks[hi];
      const startRow = hi === rec.startHunk ? rec.startRow : 0;
      if (startRow === 0) {
        out += '<tr class="diff-hunk"><td class="diff-hunk-cell" colspan="4"><span class="diff-hunk-text">' + esc(hunkHeader(h)) + '</span></td></tr>';
      }
      out += renderHunkRows(h, startRow, h.lines.length, rec.lang, rec.opts);
    }
    return out;
  }

  function buildDiffBodyHtml(file, status, hunks, lang, limit, opts) {
    if (!hunks.length) {
      const note = file.binary ? '二进制文件，不显示差异' : status === 'renamed' ? '仅重命名，内容没有变化' : status === 'added' ? '空文件' : status === 'deleted' ? '文件已删除' : '没有内容改动';
      return '<div class="diff-empty">' + note + '</div>';
    }
    let total = 0, maxNo = 1;
    let hSig = status + '\x01' + lang + '\x01' + limit + '\x01' + (opts.highlight === false ? 0 : 1) + '\x01' + (opts.wordDiff === false ? 0 : 1) + '\x01' + hunks.length;
    for (let hi = 0; hi < hunks.length; hi++) {
      const h = hunks[hi], ls = h.lines;
      total += ls.length;
      hSig += '\x02' + ls.length + ':' + (ls[0] ? ls[0].text : '') + ':' + (ls.length > 1 ? ls[ls.length - 1].text : '');
      for (let r = 0; r < ls.length; r++) {
        const ln = ls[r];
        if (ln.oldNo > maxNo) maxNo = ln.oldNo;
        if (ln.newNo > maxNo) maxNo = ln.newNo;
      }
    }
    const cacheable = total <= limit;
    let byOpt = cacheable && bodyHtmlCache && hunks ? bodyHtmlCache.get(hunks) : null;
    if (byOpt) {
      const hit = byOpt.get(hSig);
      if (hit !== undefined) return hit;
    }
    let shown = '', restBtn = '';
    let count = 0;
    for (let hi = 0; hi < hunks.length; hi++) {
      const h = hunks[hi];
      const lines = h.lines;
      if (count >= limit) {
        const rk = 'dr_' + (++restBodySeq);
        if (restBodies.size >= REST_BODY_MAX) restBodies.delete(restBodies.keys().next().value);
        restBodies.set(rk, { hunks, startHunk: hi, startRow: 0, lang, opts: { highlight: opts.highlight, wordDiff: opts.wordDiff } });
        restBtn = '<button class="diff-more" type="button" data-action="diff-more" data-diff-rest="' + rk + '">' + icon('chevrons-ud', 'ic-sm') + '<span>显示全部 ' + total + ' 行</span></button>';
        break;
      }
      shown += '<tr class="diff-hunk"><td class="diff-hunk-cell" colspan="4"><span class="diff-hunk-text">' + esc(hunkHeader(h)) + '</span></td></tr>';
      const take = Math.min(lines.length, limit - count);
      shown += renderHunkRows(h, 0, take, lang, opts);
      count += take;
      if (take < lines.length) {
        const rk = 'dr_' + (++restBodySeq);
        if (restBodies.size >= REST_BODY_MAX) restBodies.delete(restBodies.keys().next().value);
        restBodies.set(rk, { hunks, startHunk: hi, startRow: take, lang, opts: { highlight: opts.highlight, wordDiff: opts.wordDiff } });
        restBtn = '<button class="diff-more" type="button" data-action="diff-more" data-diff-rest="' + rk + '">' + icon('chevrons-ud', 'ic-sm') + '<span>显示全部 ' + total + ' 行</span></button>';
        break;
      }
    }
    const html = '<div class="diff-scroll"><table class="diff-table" style="--diff-nw:' + String(maxNo).length + 'ch"><colgroup><col class="diff-col-no"><col class="diff-col-no"><col class="diff-col-sign"><col></colgroup><tbody>' + shown + '</tbody></table></div>' + restBtn;
    if (cacheable && bodyHtmlCache && hunks) {
      if (!byOpt) { byOpt = new Map(); bodyHtmlCache.set(hunks, byOpt); }
      if (byOpt.size >= 8) byOpt.delete(byOpt.keys().next().value);
      byOpt.set(hSig, html);
    }
    return html;
  }

  D.hydrateBody = function (body) {
    if (!body || !body.dataset || !body.dataset.diffLazy) return false;
    const key = body.dataset.diffLazy;
    const rec = lazyBodies.get(key);
    delete body.dataset.diffLazy;
    if (!rec) return false;
    lazyBodies.delete(key);
    body.innerHTML = buildDiffBodyHtml(rec.file, rec.status, rec.hunks, rec.lang, rec.limit, rec.opts);
    return true;
  };

  /** 单个文件。opts: { maxLines, collapsed, wrap, lang, highlight, wordDiff, actions（头部右侧额外 HTML）, lazy } */
  D.renderFile = function (file, opts) {
    opts = opts || {};
    file = file || {};
    const path = file.path || file.oldPath || '';
    const status = STATUS[file.status] ? file.status : 'modified';
    const lang = opts.lang != null ? (MH.md && MH.md.normLang ? MH.md.normLang(opts.lang) : '') : langOf(path);
    const hunks = file.hunks || [];
    const limit = opts.maxLines > 0 ? opts.maxLines : Infinity;
    const collapsed = !!opts.collapsed;

    let bodyAttr = '', body = '';
    if (collapsed && hunks.length && opts.lazy !== false) {
      const lazyKey = 'df_' + (++lazyBodySeq);
      if (lazyBodies.size >= LAZY_BODY_MAX) lazyBodies.delete(lazyBodies.keys().next().value);
      lazyBodies.set(lazyKey, { file, status, hunks, lang, limit, opts: { highlight: opts.highlight, wordDiff: opts.wordDiff } });
      bodyAttr = ' data-diff-lazy="' + lazyKey + '"';
    } else {
      body = buildDiffBodyHtml(file, status, hunks, lang, limit, opts);
    }

    const fileIcon = status === 'added' ? 'file-plus' : TEXT_EXT.test(path) ? 'file-text' : lang ? 'file-code' : 'file';
    const diffBadge = path && MH.fileBadge ? MH.fileBadge(path) : icon(fileIcon, 'ic-sm');
    const names = status === 'renamed' && file.oldPath && file.oldPath !== path
      ? pathHtml(file.oldPath, 'is-old') + '<span class="diff-arrow" aria-label="改名为">' + icon('arrow-right', 'ic-xs') + '</span>' + pathHtml(path)
      : pathHtml(path || '未命名文件');
    const stat = (file.adds ? '<span class="diff-adds">+' + file.adds + '</span>' : '') + (file.dels ? '<span class="diff-dels">−' + file.dels + '</span>' : '');
    const copyPathBtn = path && opts.copyPath !== false
      ? '<button class="icon-btn icon-btn-xs diff-copy-path" type="button" data-action="diff-copy-path" data-path="' + esc(path) + '" data-tip="复制相对路径" aria-label="复制相对路径">' +
        '<span class="am-copy-ic">' + icon('copy', 'ic-xs') + icon('check', 'ic-xs am-copy-ok') + '</span></button>'
      : '';
    const actionsInner = copyPathBtn + (opts.actions || '');
    const head = '<div class="diff-head">' +
      '<button class="diff-toggle" type="button" data-action="diff-toggle" aria-expanded="' + (collapsed ? 'false' : 'true') + '" title="' + esc(status === 'renamed' && file.oldPath ? file.oldPath + ' → ' + path : path) + '">' +
      icon('chevron-down', 'ic-sm diff-chev') + '<span class="diff-icon">' + diffBadge + '</span>' + names + '</button>' +
      '<span class="diff-status" data-status="' + status + '">' + STATUS[status] + '</span>' +
      (stat ? '<span class="diff-stat tnum">' + stat + '</span>' : '') +
      (actionsInner ? '<span class="diff-actions">' + actionsInner + '</span>' : '') +
      '</div>';
    return '<div class="diff-file' + (collapsed ? ' is-collapsed' : '') + (opts.wrap ? ' is-wrap' : '') + '" data-path="' + esc(path) + '" data-status="' + status + '">' +
      head + '<div class="diff-body"' + bodyAttr + '>' + body + '</div></div>';
  };

  /** 多个文件 + 汇总行「N 个文件 +a −d」。opts 同 renderFile，另有 summary:false 隐藏汇总 */
  D.renderFiles = function (files, opts) {
    files = files || [];
    opts = opts || {};
    const s = D.stats(files);
    const sum = opts.summary === false ? '' :
      '<div class="diff-summary"><span class="diff-summary-count">' + s.files + ' 个文件</span><span class="diff-adds">+' + s.adds + '</span><span class="diff-dels">−' + s.dels + '</span></div>';
    return '<div class="diff-files">' + sum + files.map((f) => D.renderFile(f, opts)).join('') + '</div>';
  };

  MH.actions['diff-toggle'] = function (el) {
    const f = el.closest('.diff-file');
    if (!f) return;
    const body = f.querySelector(':scope > .diff-body');
    const reduced = Boolean(MH.motion && MH.motion.reduced && MH.motion.reduced());
    const collapsing = !f.classList.contains('is-collapsed');
    if (!collapsing && body) D.hydrateBody(body);
    if (!body || !body.animate || reduced) {
      const c = f.classList.toggle('is-collapsed');
      el.setAttribute('aria-expanded', c ? 'false' : 'true');
      return;
    }
    if (body._mhAnim) { try { body._mhAnim.cancel(); } catch (_) {} body._mhAnim = null; }
    if (collapsing) {
      const startH = body.getBoundingClientRect().height;
      el.setAttribute('aria-expanded', 'false');
      if (startH < 2) { f.classList.add('is-collapsed'); return; }
      f.classList.add('is-collapsing');
      body.style.overflow = 'hidden';
      const anim = body.animate(
        [{ height: startH + 'px', opacity: 1, transform: 'none' }, { height: '0px', opacity: 0, transform: 'translateY(-4px)' }],
        { duration: 195, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' }
      );
      body._mhAnim = anim;
      anim.onfinish = () => {
        if (body._mhAnim !== anim) return;
        body._mhAnim = null; body.style.overflow = '';
        f.classList.remove('is-collapsing');
        f.classList.add('is-collapsed');
      };
      anim.oncancel = () => {
        if (body._mhAnim !== anim) return;
        body._mhAnim = null; body.style.overflow = '';
        f.classList.remove('is-collapsing');
      };
    } else {
      f.classList.remove('is-collapsed', 'is-collapsing');
      el.setAttribute('aria-expanded', 'true');
      const endH = body.getBoundingClientRect().height;
      if (endH < 2) return;
      body.style.overflow = 'hidden';
      const anim = body.animate(
        [{ height: '0px', opacity: 0, transform: 'translateY(-4px)' }, { height: endH + 'px', opacity: 1, transform: 'none' }],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
      body._mhAnim = anim;
      const done = () => { if (body._mhAnim === anim) { body._mhAnim = null; body.style.overflow = ''; } };
      anim.onfinish = done; anim.oncancel = done;
    }
  };
  MH.actions['diff-more'] = function (el) {
    const body = el.closest('.diff-body');
    if (!body) return;
    const tb = body.querySelector('.diff-table > tbody');
    const rk = el.dataset && el.dataset.diffRest;
    if (rk && tb) {
      const rec = restBodies.get(rk);
      restBodies.delete(rk);
      if (rec) {
        const tpl = document.createElement('template');
        tpl.innerHTML = '<table><tbody>' + renderRestRows(rec) + '</tbody></table>';
        const src = tpl.content.querySelector('tbody');
        if (src) {
          const frag = document.createDocumentFragment();
          while (src.firstChild) frag.appendChild(src.firstChild);
          tb.appendChild(frag);
        }
      }
      el.remove();
      return;
    }
    const tpl = body.querySelector('template.diff-rest');
    const src = tpl && tpl.content.querySelector('tbody');
    if (src && tb) {
      const frag = document.createDocumentFragment();
      while (src.firstChild) frag.appendChild(src.firstChild);
      tb.appendChild(frag);
    }
    if (tpl) tpl.remove();
    el.remove();
  };
  MH.actions['diff-copy-path'] = function (el, e) {
    if (e && e.stopPropagation) e.stopPropagation();
    const p = el && el.dataset && el.dataset.path;
    if (!p) return;
    const copy = MH.copyText || (MH.md && MH.md.copyText);
    if (typeof copy !== 'function') return;
    Promise.resolve(copy(p)).then((res) => {
      const ok = res !== false;
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok, doneLabel: '已复制路径' });
      if (MH.toast) MH.toast(ok ? '已复制路径：' + p : '复制失败', { key: 'diff-copy-path', icon: ok ? 'check-circle' : 'alert-circle', tone: ok ? 'ok' : 'err', duration: 2200 });
    }, () => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(el, { ok: false });
      if (MH.toast) MH.toast('复制失败', { key: 'diff-copy-path', icon: 'alert-circle', tone: 'err', duration: 2200 });
    });
  };
})();
