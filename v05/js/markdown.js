/* 彗心 v05 · Markdown 渲染与代码高亮（MH.md）
   render(text, opts)  → 安全 HTML，外层 <div class="md">；流式半截输入：未闭合的 ``` 按打开的代码块显示，未完成的 ** 与链接按纯文本显示
   inline(text, opts)  → 只处理行内语法
   highlight(code, lang) → 正则分词高亮，输出扁平 <span class="tk-*">，不嵌套、不破坏 HTML，去掉标签后与原文逐字相同
   原始 HTML 一律转义；链接只放行 http/https/mailto，其余按文本显示。 */
(function () {
  'use strict';
  const server = typeof window === 'undefined' && typeof module !== 'undefined' && !!module.exports;
  const MH = server ? {} : (window.MH = window.MH || {});
  MH.actions = MH.actions || {};
  const md = (MH.md = MH.md || {});

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
  const escText = (s) => (/[&<>]/.test(s) ? s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : s);
  const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
  const S = (re) => re.source;
  const icon = (name, cls) => (MH.icon ? MH.icon(name, cls) : '');

  /* =====================================================================
     代码高亮
     每种语言 = 一条合并正则（每条规则一个捕获组）+ 每条规则的类名或分类函数。
     分类函数 (text, st) 返回类名 / null / { c, n }（改长度）/ { h, n }（自带已转义 HTML）。
     ===================================================================== */
  const SLC = S(/\/\/.*/);
  const MLC = S(/\/\*[\s\S]*?(?:\*\/|$)/);
  const HASHC = S(/#.*/);
  const DQ = S(/"(?:[^"\\\n]|\\[\s\S])*"?/);
  const SQ = S(/'(?:[^'\\\n]|\\[\s\S])*'?/);
  const DQML = S(/"(?:[^"\\]|\\[\s\S])*"?/);
  const BT = S(/`(?:[^`\\]|\\[\s\S])*`?/);
  const NUM = S(/(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)(?:[A-Za-z_]\w*)?/);
  const ID = S(/[A-Za-z_$][\w$]*/);
  const IDW = S(/[A-Za-z_]\w*/);
  const PUNC = S(/[{}()\[\];,.:?~@\/#\\]|[-+*%&|^!<>=]+/);
  const CONST_RE = /^[A-Z][A-Z0-9_]+$/;
  const DEF_FN = words('function def fn func');
  const DEF_TYPE = words('class interface type enum struct trait union record');

  function lang(rules, init, extra) {
    return Object.assign({
      re: new RegExp(rules.map((r) => '(' + r[1] + ')').join('|'), 'g'),
      cls: rules.map((r) => r[0]),
      init: init || null
    }, extra || {});
  }

  function nextIdx(code, i) {
    while (i < code.length) { const c = code.charCodeAt(i); if (c !== 32 && c !== 9) return i; i++; }
    return i;
  }

  function run(code, L) {
    const re = L.re, cls = L.cls, nr = cls.length;
    const st = { code: code, prev: '', prevCls: '', lang: L, start: 0, end: 0 };
    if (L.init) L.init(st);
    re.lastIndex = 0;
    let out = '', last = 0, m;
    while ((m = re.exec(code)) !== null) {
      const text = m[0];
      if (!text) { re.lastIndex++; continue; }
      let g = 1;
      while (g <= nr && m[g] === undefined) g++;
      let c = cls[g - 1];
      const s = m.index;
      let len = text.length, html = null;
      st.start = s; st.end = s + len;
      if (typeof c === 'function') {
        const r = c(text, st);
        if (r && typeof r === 'object') {
          if (r.n != null && r.n > 0) len = Math.min(r.n, code.length - s);
          if (r.h != null) html = r.h;
          c = r.c || null;
        } else c = r || null;
      }
      if (s > last) out += escText(code.slice(last, s));
      const tok = len === text.length ? text : code.slice(s, s + len);
      if (html != null) out += html;
      else out += c ? '<span class="tk-' + c + '">' + escText(tok) + '</span>' : escText(tok);
      last = s + len;
      re.lastIndex = last;
      if (c !== 'cm') { st.prev = tok; st.prevCls = c || ''; }
    }
    if (last < code.length) out += escText(code.slice(last));
    return out;
  }

  /** C 系语言的标识符分类：关键字 / 字面量 / 类型 / 函数 / 常量 */
  function idClass(o) {
    return function (w, st) {
      if (o.pre) { const r = o.pre(w, st); if (r !== undefined) return r; }
      const code = st.code, p = st.prev;
      const ni = nextIdx(code, st.end), nc = code[ni];
      if (p === '.' && st.prevCls === 'punc') return nc === '(' ? 'fn' : null;
      const k = o.ci ? w.toLowerCase() : w;
      if (o.kw.has(k)) return 'kw';
      if (o.lit && o.lit.has(k)) return 'num';
      if (o.type && o.type.has(k)) return 'type';
      if (st.prevCls === 'kw') {
        const pk = o.ci ? p.toLowerCase() : p;
        if (DEF_FN.has(pk)) return 'fn';
        if (DEF_TYPE.has(pk)) return 'type';
      }
      if (nc === '(') return 'fn';
      if (o.macro && nc === '!' && code[ni + 1] !== '=') return 'fn';
      const c0 = w.charCodeAt(0);
      if (c0 >= 65 && c0 <= 90 && w.length > 1) return CONST_RE.test(w) ? 'num' : 'type';
      return null;
    };
  }

  /* ---------- JavaScript / TypeScript / JSX ---------- */
  const JS_KW = words('break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return super switch this throw try typeof var void while with yield async await of from as static');
  const JS_LIT = words('true false null undefined NaN Infinity');
  const TS_KW = new Set([...JS_KW, ...words('interface type enum implements namespace declare readonly private public protected abstract is keyof infer satisfies unique module override asserts')]);
  const TS_TYPE = words('any unknown never string number boolean symbol bigint object');
  const REGEX_KW = words('return typeof instanceof in of new delete void throw case do else yield await');
  const JS_REGEX = /\/(?![*\/])(?:[^\\\/\n\[]|\\.|\[(?:[^\\\]\n]|\\.)*\])+\/[dgimsuyv]*/y;
  const JSX_OPEN = /<([A-Za-z][\w.:-]*)/y;
  const JSX_CLOSE = /<\/([A-Za-z][\w.:-]*)?\s*>?/y;

  function exprOk(st) {
    const p = st.prev, c = st.prevCls;
    if (!p) return true;
    if (c === 'kw') return REGEX_KW.has(p) || p === 'default' || p === 'return';
    if (c === 'tag') return true;
    if (c === 'punc') return !/[)\]]$/.test(p);
    return false;
  }
  /** JSX 子节点文字区：不按代码着色 */
  const inChildren = (st) => st.jsx && !st.jsx.inTag && st.jsx.open > 0 && st.jsx.cexpr === 0;

  function jsxPunc(t, st) {
    const J = st.jsx, code = st.code, s = st.start;
    if (J.inTag) {
      if (J.depth > 0) {
        if (t === '{') J.depth++;
        else if (t === '}') J.depth--;
        return undefined;
      }
      if (t === '{') { J.depth = 1; return 'punc'; }
      if (t === '/' && code[s + 1] === '>') { J.inTag = false; return { c: 'punc', n: 2 }; }
      if (t[0] === '>') { J.inTag = false; J.open++; return { c: 'punc', n: 1 }; }
      return 'punc';
    }
    if (J.open > 0) {
      if (t === '{') { J.cexpr++; return 'punc'; }
      if (t === '}' && J.cexpr > 0) { J.cexpr--; return 'punc'; }
    }
    if (t[0] === '<' && (J.open > 0 && J.cexpr === 0 || exprOk(st))) {
      const nx = code[s + 1] || '';
      if (nx === '>') { J.open++; return { c: 'tag', h: '<span class="tk-punc">&lt;&gt;</span>', n: 2 }; }
      if (nx === '/') {
        JSX_CLOSE.lastIndex = s;
        const m = JSX_CLOSE.exec(code);
        if (m) {
          const name = m[1] || '', rest = m[0].slice(2 + name.length);
          if (J.open > 0) J.open--;
          return { c: 'tag', n: m[0].length, h: '<span class="tk-punc">&lt;/</span>' + (name ? '<span class="tk-tag">' + escText(name) + '</span>' : '') + (rest ? '<span class="tk-punc">' + escText(rest) + '</span>' : '') };
        }
      } else if (/[A-Za-z]/.test(nx)) {
        JSX_OPEN.lastIndex = s;
        const m = JSX_OPEN.exec(code);
        if (m) {
          J.inTag = true; J.depth = 0;
          return { c: 'tag', n: m[0].length, h: '<span class="tk-punc">&lt;</span><span class="tk-tag">' + escText(m[1]) + '</span>' };
        }
      }
    }
    if (inChildren(st)) return null;
    return undefined;
  }

  function jsPunc(t, st) {
    if (st.jsx) { const r = jsxPunc(t, st); if (r !== undefined) return r; }
    if (t === '/' && exprOk(st)) {
      JS_REGEX.lastIndex = st.start;
      const m = JS_REGEX.exec(st.code);
      if (m) return { c: 'str', n: m[0].length };
    }
    return 'punc';
  }
  const jsxGuard = (cls) => (t, st) => (inChildren(st) ? { c: null, n: 1 } : cls);
  const jsxInit = (st) => { st.jsx = { inTag: false, depth: 0, open: 0, cexpr: 0 }; };
  const jsxAttr = (w, st) => (st.jsx && st.jsx.inTag && st.jsx.depth === 0 ? 'tag tk-attr' : inChildren(st) ? null : undefined);

  function jsLang(ts, jsx) {
    return lang([
      [jsxGuard('cm'), SLC], [jsxGuard('cm'), MLC],
      [jsxGuard('str'), BT], [jsxGuard('str'), DQ], [jsxGuard('str'), SQ],
      [(t, st) => (inChildren(st) ? null : 'num'), NUM],
      [idClass({ kw: ts ? TS_KW : JS_KW, lit: JS_LIT, type: ts ? TS_TYPE : null, pre: jsx ? jsxAttr : null }), ID],
      [jsPunc, PUNC]
    ], jsx ? jsxInit : null);
  }

  /* ---------- JSON ---------- */
  const JSON_LANG = lang([
    ['cm', SLC], ['cm', MLC],
    [(t, st) => (st.code[nextIdx(st.code, st.end)] === ':' ? 'tag' : 'str'), DQ],
    ['str', SQ],
    ['num', S(/-?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/)],
    [(w, st) => (w === 'true' || w === 'false' || w === 'null' ? 'num' : st.code[nextIdx(st.code, st.end)] === ':' ? 'tag' : null), ID],
    ['punc', S(/[{}\[\],:]/)]
  ]);

  /* ---------- Python ---------- */
  const PY = lang([
    ['cm', HASHC],
    ['str', S(/[rRbBuUfF]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$))/)],
    ['str', S(/[rRbBuUfF]{0,2}(?:"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?)/)],
    ['fn', S(/@[A-Za-z_][\w.]*/)],
    ['num', NUM],
    [idClass({ kw: words('and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'), lit: words('True False None'), type: words('int float str bool list dict set tuple bytes object') }), IDW],
    ['punc', PUNC]
  ]);

  /* ---------- Shell / PowerShell ---------- */
  const SH_KW = words('if then else elif fi for while until do done case esac in function select time return exit break continue local export readonly declare typeset unset shift source alias unalias eval exec set trap');
  function cmdPos(st) {
    const c = st.code;
    let i = st.start - 1;
    while (i >= 0 && (c[i] === ' ' || c[i] === '\t')) i--;
    if (i < 0) return true;
    const ch = c[i];
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === '`' || ch === '{') return true;
    if ((ch === '$' || ch === '>') && (i === 0 || c[i - 1] === '\n')) return true;
    if (st.prevCls === 'kw' && /^(then|do|else|elif|if|while|until|time|exec)$/.test(st.prev)) return true;
    if (st.prevCls === 'type' && /^[A-Za-z_]\w*=/.test(st.prev)) return true;
    return st.prev === 'sudo';
  }
  const SH = lang([
    ['cm', S(/(?<![^\s;|&(])#.*/)],
    ['str', S(/'[^'\n]*'?/)],
    ['str', DQ],
    ['type', S(/\$(?:\{[^}\n]*\}?|[A-Za-z_]\w*|[0-9@#?$!*-])/)],
    [(w, st) => {
      if (/^\d+(?:\.\d+)?$/.test(w)) return 'num';
      if (SH_KW.has(w)) return 'kw';
      if (/^--?[A-Za-z][\w-]*(?:=.*)?$/.test(w)) return 'flag';
      if (cmdPos(st) && /^[A-Za-z_]\w*=/.test(w)) return 'type';
      if (cmdPos(st)) return 'fn';
      return null;
    }, S(/[\w@%+=:,.\/~^-]+/)],
    ['punc', S(/[|&;()<>{}\[\]!]+/)]
  ]);

  const PS_KW = words('begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach function if in param process return switch throw trap try until using while workflow');
  const PS_OP = words('-eq -ne -gt -ge -lt -le -like -notlike -match -notmatch -replace -contains -notcontains -in -notin -split -join -and -or -not -xor -band -bor -is -isnot -as -f -ceq -cne -ieq -ine -creplace -ireplace -cmatch -imatch -ilike -clike -shl -shr');
  const PS = lang([
    ['cm', S(/<#[\s\S]*?(?:#>|$)/)],
    ['cm', S(/#.*/)],
    ['str', S(/@"[\s\S]*?(?:\n"@|$)/)],
    ['str', S(/@'[\s\S]*?(?:\n'@|$)/)],
    ['str', S(/"(?:[^"`\n]|`[\s\S]|"")*"?/)],
    ['str', S(/'(?:[^'\n]|'')*'?/)],
    ['type', S(/\$(?:\{[^}\n]*\}?|[A-Za-z_]\w*:[A-Za-z_]\w*|[\w?^$]+)/)],
    ['type', S(/\[[A-Za-z][\w.]*(?:\[\])?\](?=\s*[$\w(:\[])/)],
    ['num', NUM],
    [(w, st) => {
      const k = w.toLowerCase();
      if (k[0] === '-') return PS_OP.has(k) ? 'kw' : /^--?[a-z][\w-]*$/i.test(w) ? 'flag' : null;
      if (PS_KW.has(k)) return 'kw';
      if (/^[A-Z][A-Za-z]+-[A-Z][A-Za-z0-9]*$/.test(w)) return 'fn';
      if (st.code[nextIdx(st.code, st.end)] === '(' || cmdPos(st)) return 'fn';
      return null;
    }, S(/--?[A-Za-z_][\w-]*|[A-Za-z_][\w-]*/)],
    ['punc', S(/::|[{}()\[\];,.|&=<>!+*\/%@]/)]
  ]);

  /* ---------- CSS（选择器 / 属性名 / 属性值 三态） ---------- */
  const cssInit = (st) => { st.css = { s: 0, depth: 0 }; };
  const CSS = lang([
    ['cm', MLC],
    ['str', DQ], ['str', SQ],
    ['kw', S(/@[\w-]+/)],
    [(t, st) => (st.css.s === 2 ? 'num' : 'fn'), S(/#[\w-]+/)],
    ['num', S(/(?:\d+(?:\.\d+)?|\.\d+)(?:%|[A-Za-z]+)?/)],
    [(t, st) => (st.css.s === 2 ? null : 'fn'), S(/\.[A-Za-z_-][\w-]*/)],
    [(t, st) => {
      if (st.css.s === 1) { st.css.s = 2; return { c: 'punc', n: 1 }; }
      return st.css.s === 2 ? { c: 'punc', n: 1 } : 'fn';
    }, S(/::?[A-Za-z-][\w-]*/)],
    [(w, st) => {
      const s = st.css.s;
      if (s === 1) return 'type';
      if (s === 2) {
        if (st.prev === '!') return 'kw';
        return st.code[st.end] === '(' ? 'fn' : 'num';
      }
      return 'tag';
    }, S(/-?-?[A-Za-z_][\w-]*/)],
    [(t, st) => {
      const C = st.css;
      if (t === '{') { C.depth++; C.s = 1; }
      else if (t === '}') { C.depth = Math.max(0, C.depth - 1); C.s = C.depth > 0 ? 1 : 0; }
      else if (t === ';') { if (C.s === 2) C.s = 1; }
      else if (t === ':') { if (C.s === 1) C.s = 2; }
      return 'punc';
    }, S(/[{}();:,>+~*&=|^$!\/\[\]]/)]
  ], cssInit);

  /* ---------- HTML / XML（标签内再分属性；HTML 里的 script/style 按 JS/CSS 高亮） ---------- */
  const TAG_IN = /(\s+)|([^\s"'>\/=]+)|(=)|("[^"]*"?|'[^']*'?)|(\/?>)|([\s\S])/g;
  function htmlTag(t, st) {
    const close = t[1] === '/';
    const nm = /^<\/?([A-Za-z][\w:.-]*)/.exec(t);
    let h = '<span class="tk-punc">' + (close ? '&lt;/' : '&lt;') + '</span><span class="tk-tag">' + escText(nm[1]) + '</span>';
    const rest = t.slice(nm[0].length);
    TAG_IN.lastIndex = 0;
    let m;
    while ((m = TAG_IN.exec(rest)) !== null) {
      if (m[1]) h += m[1];
      else if (m[2]) h += '<span class="tk-tag tk-attr">' + escText(m[2]) + '</span>';
      else if (m[3]) h += '<span class="tk-punc">=</span>';
      else if (m[4]) h += '<span class="tk-str">' + escText(m[4]) + '</span>';
      else if (m[5]) h += '<span class="tk-punc">' + escText(m[5]) + '</span>';
      else h += escText(m[6]);
    }
    let n = t.length;
    const name = nm[1].toLowerCase();
    if (!close && st.lang.embed && (name === 'script' || name === 'style') && t.endsWith('>') && !t.endsWith('/>')) {
      const endRe = name === 'script' ? /<\/script\s*>/gi : /<\/style\s*>/gi;
      endRe.lastIndex = st.start + t.length;
      const em = endRe.exec(st.code);
      const body = st.code.slice(st.start + t.length, em ? em.index : st.code.length);
      if (body) {
        const sub = name === 'style' ? 'css' : /type\s*=\s*["']?[^"'>]*json/i.test(t) ? 'json' : 'js';
        h += run(body, LANGS[sub]);
        n += body.length;
      }
    }
    return { c: 'tag', h: h, n: n };
  }
  function markupLang(embed) {
    return lang([
      ['cm', S(/<!--[\s\S]*?(?:-->|$)/)],
      ['str', S(/<!\[CDATA\[[\s\S]*?(?:\]\]>|$)/)],
      ['kw', S(/<![A-Za-z][^>]*>?/)],
      ['kw', S(/<\?[\s\S]*?(?:\?>|$)/)],
      [htmlTag, S(/<\/?[A-Za-z][\w:.-]*(?:[^>"']|"[^"]*"?|'[^']*'?)*>?/)],
      ['num', S(/&(?:#\d+|#x[\da-fA-F]+|[A-Za-z][\w]*);/)]
    ], null, { embed: embed });
  }

  /* ---------- Go / Rust / Java / C / C++ / C# ---------- */
  const GO = lang([
    ['cm', SLC], ['cm', MLC],
    ['str', S(/`[^`]*`?/)], ['str', DQ], ['str', S(/'(?:[^'\\\n]|\\.)*'?/)],
    ['num', NUM],
    [idClass({
      kw: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var'),
      lit: words('true false nil iota'),
      type: words('bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable')
    }), IDW],
    ['punc', PUNC]
  ]);

  const RUST = lang([
    ['cm', SLC], ['cm', MLC],
    ['str', S(/b?r(?:"[^"]*"?|#"[\s\S]*?(?:"#|$)|##"[\s\S]*?(?:"##|$))/)],
    ['str', S(/b?"(?:[^"\\]|\\[\s\S])*"?/)],
    ['str', S(/b?'(?:[^'\\\n]|\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F]{1,6}\}|.))'/)],
    ['type', S(/'[A-Za-z_]\w*(?!')/)],
    ['type', S(/#!?\[[^\]\n]*\]?/)],
    ['num', NUM],
    [idClass({
      kw: words('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while macro_rules union'),
      lit: words('true false'),
      type: words('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str'),
      macro: true
    }), IDW],
    ['punc', PUNC]
  ]);

  const C_KW = 'break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while';
  const C_TYPE = 'auto char double float int long short signed unsigned void bool _Bool size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t uintptr_t intptr_t wchar_t';
  const CPP_KW = C_KW + ' alignas alignof and asm catch class constexpr consteval constinit const_cast co_await co_return co_yield decltype delete dynamic_cast explicit export friend mutable namespace new noexcept not operator or private protected public reinterpret_cast requires static_assert static_cast template this thread_local throw try typeid typename using virtual xor override final concept';
  const JAVA_KW = 'abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public return static strictfp super switch synchronized this throw throws transient try volatile while var record sealed permits yield';
  const CS_KW = 'abstract as base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach goto if implicit in interface internal is lock namespace new operator out override params private protected public readonly ref return sealed sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using virtual volatile while async await var dynamic get set init record when where yield nameof partial global';
  function cLang(kind) {
    const pre = kind === 'c' || kind === 'cpp';
    const kw = kind === 'c' ? C_KW : kind === 'cpp' ? CPP_KW : kind === 'java' ? JAVA_KW : CS_KW;
    const type = kind === 'java' ? 'boolean byte char double float int long short void' : kind === 'cs' ? 'bool byte char decimal double float int long object sbyte short string uint ulong ushort void nint nuint' : C_TYPE + (kind === 'cpp' ? ' char8_t char16_t char32_t' : '');
    const lit = kind === 'c' ? 'NULL true false' : kind === 'cpp' ? 'nullptr NULL true false' : 'true false null';
    const rules = [['cm', SLC], ['cm', MLC]];
    if (pre) {
      rules.push(['kw', S(/(?<![^\n])[ \t]*#[ \t]*[A-Za-z]+/)]);
      rules.push([(t, st) => (/#\s*(?:include|import)$/.test(st.prev) ? 'str' : { c: 'punc', n: 1 }), S(/<[\w.\/+-]+>/)]);
      rules.push(['str', S(/R"[^(\s"]{0,16}\([\s\S]*?(?:\)[^)\s"]{0,16}"|$)/)]);
    }
    if (kind === 'cs') rules.push(['str', S(/(?:\$@|@\$|@)"(?:[^"]|"")*"?/)], ['str', S(/\$"(?:[^"\\\n]|\\.)*"?/)]);
    if (kind === 'java') rules.push(['str', S(/"""[\s\S]*?(?:"""|$)/)]);
    rules.push(['str', DQ], ['str', S(/'(?:[^'\\\n]|\\.){1,8}'/)]);
    if (kind === 'java') rules.push(['type', S(/@[A-Za-z_]\w*/)]);
    rules.push(['num', NUM], [idClass({ kw: words(kw), lit: words(lit), type: words(type) }), IDW], ['punc', PUNC]);
    return lang(rules);
  }

  /* ---------- YAML / INI·TOML / SQL ---------- */
  const YAML = lang([
    ['cm', S(/(?<![^\s])#.*/)],
    ['tag', S(/(?<=(?:^|\n)[ \t]*(?:-[ \t]+)*|[{,][ \t]*)(?:"[^"\n]*"|'[^'\n]*'|[^\s#:{}\[\],'"&*!|>-][^\n:#]*?)(?=[ \t]*:(?:[ \t]|$|\n))/)],
    ['str', DQ], ['str', S(/'(?:[^'\n]|'')*'?/)],
    ['type', S(/[&*][\w-]+/)], ['type', S(/!!?[\w\/.:-]*/)],
    ['num', S(/(?<![\w.-])-?(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.inf|\.nan)(?![\w.-])/)],
    [(w) => (/^(?:true|false|yes|no|on|off|null|True|False|Yes|No|On|Off|Null|TRUE|FALSE|NULL)$/.test(w) ? 'num' : null), S(/[A-Za-z_][\w.-]*/)],
    ['punc', S(/[-:{}\[\],|>?~]/)]
  ]);
  const INI = lang([
    ['cm', S(/(?<![^\n])[ \t]*[#;].*/)],
    ['cm', S(/(?<=[ \t])#.*/)],
    ['type', S(/(?<![^\n])[ \t]*\[\[?[^\]\n]*\]?\]?/)],
    ['tag', S(/(?<=(?:^|\n)[ \t]*)[\w.$"'-]+(?=[ \t]*[=:])/)],
    ['str', S(/"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)/)],
    ['str', DQ], ['str', S(/'[^'\n]*'?/)],
    ['num', S(/(?<![\w.-])[-+]?(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?(?:[-:T]\d[\d:.TZ+-]*)?)(?![\w.-])/)],
    [(w) => (/^(?:true|false|yes|no|on|off)$/i.test(w) ? 'num' : null), S(/[A-Za-z_][\w.-]*/)],
    ['punc', S(/[=:\[\]{},]/)]
  ]);
  const SQL_KW = words('select from where and or not insert into values update set delete create table drop alter add column index primary key foreign references join left right inner outer full cross on as group by order having limit offset union all distinct case when then else end is null like ilike in between exists view trigger procedure function returns return begin commit rollback transaction if default unique check constraint asc desc with recursive over partition window cast database schema use grant revoke explain analyze vacuum replace pragma natural using any some true false returning conflict do nothing');
  const SQL_TYPE = words('int integer bigint smallint tinyint serial bigserial decimal numeric real float double precision varchar char character text boolean bool date time timestamp timestamptz interval json jsonb uuid blob bytea');
  const SQL = lang([
    ['cm', S(/--.*/)], ['cm', MLC],
    ['str', S(/'(?:[^']|'')*'?/)],
    ['tag', S(/"(?:[^"]|"")*"?|`[^`]*`?/)],
    ['num', NUM],
    [idClass({ kw: SQL_KW, type: SQL_TYPE, ci: true }), IDW],
    ['punc', PUNC]
  ]);

  const LANGS = {
    js: jsLang(false, true), jsx: jsLang(false, true), ts: jsLang(true, false), tsx: jsLang(true, true),
    json: JSON_LANG, python: PY, sh: SH, powershell: PS, css: CSS,
    go: GO, rust: RUST, java: cLang('java'), c: cLang('c'), cpp: cLang('cpp'), cs: cLang('cs'),
    yaml: YAML, ini: INI, sql: SQL
  };
  LANGS.html = markupLang(true);
  LANGS.xml = markupLang(false);

  const ALIAS = {
    javascript: 'js', mjs: 'js', cjs: 'js', node: 'js', es6: 'js', ecmascript: 'js',
    typescript: 'ts', mts: 'ts', cts: 'ts',
    jsonc: 'json', json5: 'json', jsonl: 'json', ndjson: 'json', webmanifest: 'json',
    py: 'python', python3: 'python', py3: 'python', pyw: 'python', pyi: 'python', gyp: 'python',
    bash: 'sh', shell: 'sh', zsh: 'sh', ksh: 'sh', console: 'sh', shellsession: 'sh', terminal: 'sh', dockerfile: 'sh', docker: 'sh', makefile: 'sh', make: 'sh', bashrc: 'sh', zshrc: 'sh',
    ps: 'powershell', ps1: 'powershell', pwsh: 'powershell', psm1: 'powershell', psd1: 'powershell', posh: 'powershell',
    scss: 'css', less: 'css', sass: 'css', postcss: 'css', pcss: 'css',
    htm: 'html', xhtml: 'html', vue: 'html', svelte: 'html', astro: 'html',
    svg: 'xml', xaml: 'xml', plist: 'xml', rss: 'xml', atom: 'xml', xsd: 'xml', xsl: 'xml', csproj: 'xml', vcxproj: 'xml', props: 'xml', resx: 'xml', mathml: 'xml',
    golang: 'go', rs: 'rust', h: 'c', 'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp', ino: 'cpp',
    csharp: 'cs', 'c#': 'cs', yml: 'yaml', toml: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', env: 'ini', dotenv: 'ini', editorconfig: 'ini', gitconfig: 'ini', npmrc: 'ini',
    mysql: 'sql', postgresql: 'sql', postgres: 'sql', pgsql: 'sql', sqlite: 'sql', plsql: 'sql', tsql: 'sql', mssql: 'sql',
    patch: 'diff', udiff: 'diff'
  };
  /** 语言名归一：js/javascript → js；未知返回 '' */
  function normLang(l) {
    if (!l) return '';
    const k = String(l).trim().toLowerCase().replace(/^[{.]+|[}]+$/g, '').replace(/^language-/, '');
    if (LANGS[k] || k === 'diff') return k;
    return ALIAS[k] || '';
  }

  /** ```diff 围栏：按行着色，每行一个块，方便整行底色 */
  function highlightDiff(code) {
    const lines = code.split('\n'), last = lines.length - 1;
    let out = '';
    for (let i = 0; i <= last; i++) {
      const ln = lines[i];
      let c = '';
      if (/^(?:diff |index |--- |\+\+\+ |new file|deleted file|similarity |rename |old mode|new mode|Binary files)/.test(ln) || ln[0] === '\\') c = ' tk-meta';
      else if (ln[0] === '@' && ln[1] === '@') c = ' tk-hunk';
      else if (ln[0] === '+') c = ' tk-ins';
      else if (ln[0] === '-') c = ' tk-del';
      out += '<span class="tk-line' + c + '">' + escText(ln + (i < last ? '\n' : '')) + '</span>';
    }
    return out;
  }

  const hlCache = new Map();
  const HL_MAX = 2000000;
  /** 代码高亮：返回转义后的 HTML（不含外层 pre/code） */
  function highlight(code, l) {
    code = code == null ? '' : String(code);
    const key = normLang(l);
    if (!code || !key || code.length > HL_MAX) return escText(code);
    const cacheable = code.length >= 48 && code.length <= 60000;
    const ck = cacheable ? key + '\u0001' + code : '';
    if (cacheable) {
      const hit = hlCache.get(ck);
      if (hit !== undefined) { hlCache.delete(ck); hlCache.set(ck, hit); return hit; }
    }
    const out = key === 'diff' ? highlightDiff(code) : run(code, LANGS[key]);
    if (cacheable) {
      hlCache.set(ck, out);
      if (hlCache.size > 256) hlCache.delete(hlCache.keys().next().value);
    }
    return out;
  }

  md.highlight = highlight;
  md.normLang = normLang;
  md.languages = Object.keys(LANGS).concat('diff');
  md._esc = esc;
  md._escText = escText;

  /* =====================================================================
     行内解析：转义 / 行内代码 / 链接 / 自动链接 / 强调 / 删除线 / 换行
     ===================================================================== */
  const PUNCT_ASCII = /[!-\/:-@\[-`{-~]/;
  const WS_RE = /\s/;
  const PUNCT_U = /[\p{P}\p{S}]/u;
  const SPECIAL = /[\\`*_~\[<\n]|!\[|https?:\/\/|:{1,2}codex-file-citation\{/gi;
  const URL_RE = /https?:\/\/[^\s<>"'`  -⁯⺀-鿿가-힯豈-﫿　-〿＀-￯]+/iy;
  const AUTO_URL = /^<((?:https?|mailto):[^<>\s]*)>/i;
  const AUTO_MAIL = /^<([A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+)>/;
  const UNESC = /\\([!-\/:-@\[-`{-~])/g;

  const safeUrl = (u) => /^(?:https?:\/\/[^\s\/?#]|mailto:)/i.test(u);
  const hrefAttr = (u) => esc(u.replace(/[\u0000- \u007f]/g, (c) => encodeURIComponent(c)));

  /* ---------- 文件路径识别（行内代码与本地路径链接） ---------- */
  md.canOpenExternalDocument = file => /\.(?:xlsx|docx|pptx|pdf|csv|tsv|ods|odt|odp|txt|md|png|jpe?g|gif|webp|bmp|mp[34]|wav|mov|webm)$/i.test(file);
  const KNOWN_EXT = words('js mjs cjs jsx ts mts cts tsx json jsonc json5 md mdx markdown txt log csv tsv css scss sass less html htm xhtml xml svg yml yaml toml ini cfg conf env lock py pyi pyw rb go rs java kt kts swift c h cc cpp cxx hpp hh cs fs vb php pl lua r dart scala clj ex exs erl hs ml sh bash zsh fish ps1 psm1 psd1 bat cmd sql graphql gql proto vue svelte astro png jpg jpeg gif webp ico bmp pdf zip gz tgz tar wasm map patch diff gradle properties plist xaml csproj sln vcxproj props targets cmake mk tf hcl ipynb pem crt exe dll so dylib');
  const KNOWN_NAME = words('Dockerfile Makefile LICENSE README CHANGELOG Procfile Gemfile Rakefile Jenkinsfile Vagrantfile CODEOWNERS .gitignore .gitattributes .env .editorconfig .npmrc .nvmrc .prettierrc .eslintrc .babelrc .dockerignore');
  const LINE_SUFFIX = /^(.*?)(?::(\d+)(?::(\d+))?(?:-\d+)?|#L(\d+)(?:C(\d+))?(?:-L?\d+)?)$/;
  const DOMAIN_SEG = /^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|cn|ai|app|co|me|so|xyz|gov|edu|info|tech|cloud|site)$/i;

  /** 判断文字是不是文件路径：返回 { path, line, col } 或 null（path 不含行号后缀） */
  function pathInfo(raw, options) {
    let s = String(raw == null ? '' : raw).trim();
    if (!s || s.length > 400) return null;
    // Markdown destinations use URL escaping; decode exactly once before the
    // normal path checks, so encoded control characters are still rejected.
    if ((!options || !options.literal || /^file:\/\//i.test(s)) && /%[0-9a-f]{2}/i.test(s)) { try { s = decodeURIComponent(s); } catch (e) { return null; } }
    if (/^file:\/\//i.test(s)) {
      s = /^file:\/\/(?:localhost)?\//i.test(s) ? s.replace(/^file:\/\/(?:localhost)?/i, '') : '//' + s.slice(7);
    }
    if (/^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1);
    let line = null, col = null;
    // Codex 的 path 明确指向文件本身，保留文件名中的 #L12 等字面后缀。
    const citation = options && options.citation;
    const m = !citation && LINE_SUFFIX.exec(s);
    if (m && (m[2] || m[4])) { s = m[1]; line = m[2] || m[4]; col = m[3] || m[5] || null; }
    if (!s || s.indexOf('://') >= 0) return null;
    const win = /^[A-Za-z]:[\\\/]/.test(s), unc = /^(?:\\\\|\/\/)[^\\/\s]+[\\/][^\\/\s]/.test(s);
    if (/[\u0000-\u001f\u007f<>"|?*`:]/.test(s.slice(win ? 2 : 0))) return null;
    if (/\s[\\\/]|[\\\/]\s/.test(s)) return null;
    if (win || unc) return s.length > 3 ? { path: s, line, col } : null;
    if (s[0] === '-' || (s[0] === '@' && !/[\\\/]/.test(s))) return null;
    const segs = s.split(/[\\\/]/);
    const base = segs[segs.length - 1];
    if (!base) return null;
    const ext = /\.([A-Za-z][A-Za-z0-9_+-]{0,11})$/.exec(base);
    const named = KNOWN_NAME.has(base);
    if (segs.length > 1 || citation) {
      if (!(ext || named) || !/[A-Za-z一-鿿]/.test(base)) return null;
      for (let i = 1; i < segs.length; i++) if (!segs[i]) return null;
      if (s[0] !== '/' && !s.startsWith('~/') && DOMAIN_SEG.test(segs[0])) return null;
      return { path: s, line, col };
    }
    if (named || (ext && KNOWN_EXT.has(ext[1].toLowerCase()) && /[\w一-鿿]/.test(base))) return { path: s, line, col, resolve: 'basename' };
    return null;
  }
  const lineAttrs = (p) => ' data-action="th-open-file" role="link" tabindex="0"' + (p.line ? ' data-line="' + esc(p.line) + '"' : '') + (p.col ? ' data-col="' + esc(p.col) + '"' : '');
  // The display text is not a filesystem target. Only structured paths from
  // this message's verified execution scope can locate a bare inline filename.
  // Scope strings are filesystem paths, not URI destinations: do not decode %.
  const EMPTY_TARGETS = new Map();
  const fileScopeCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function fileScopeEntry(scope) {
    if (!scope || typeof scope !== 'object') return { targets: EMPTY_TARGETS, sig: '' };
    const paths = Array.isArray(scope.paths) ? scope.paths : null;
    const len = paths ? paths.length : -1;
    const first = len > 0 ? paths[0] : '';
    const last = len > 0 ? paths[len - 1] : '';
    const cached = fileScopeCache && fileScopeCache.get(scope);
    if (cached && cached.project === scope.project && cached.complete === scope.complete && cached.paths === paths && cached.len === len && cached.first === first && cached.last === last) {
      return cached;
    }
    const targets = buildFileScopeTargets(scope);
    const sig = (scope.complete === false ? '0' : '1') + '\u0003' + (scope.project || '') + '\u0003' + (paths ? paths.join('\u0002') : '');
    const entry = { project: scope.project, complete: scope.complete, paths, len, first, last, targets, sig };
    if (fileScopeCache) fileScopeCache.set(scope, entry);
    return entry;
  }
  function fileScopeTargets(scope) {
    return fileScopeEntry(scope).targets;
  }
  function buildFileScopeTargets(scope) {
    const result = new Map();
    if (!scope || scope.complete === false || typeof scope.project !== 'string' || !Array.isArray(scope.paths) || scope.paths.length > 512) return result;
    const rawRoot = scope.project.replace(/\\/g, '/');
    let root = rawRoot.replace(/\/+$/, '');
    if (/^[a-z]:$/i.test(root)) root += '/'; else if (!root && rawRoot.startsWith('/')) root = '/';
    const windows = /^[a-z]:\//i.test(root) || root.startsWith('//'), prefix = root.endsWith('/') ? root : root + '/';
    if (!root || !/^(?:[a-z]:\/|\/)/i.test(root) || root.split('/').some(p => p === '.' || p === '..')) return result;
    const key = value => windows ? value.toLowerCase() : value;
    for (const raw of scope.paths) {
      if (typeof raw !== 'string' || !raw || raw.length > 4096 || /[\u0000-\u001f\u007f<>"|?*`]/.test(raw)) continue;
      let rel = raw.replace(/\\/g, '/');
      if (/^(?:[a-z]:\/|\/)/i.test(rel)) {
        if (!key(rel).startsWith(key(prefix))) continue;
        rel = rel.slice(prefix.length);
      }
      rel = rel.replace(/^(?:\.\/)+/, '');
      const parts = rel.split('/');
      if (!rel || /:/.test(rel) || parts.some(p => !p || p === '.' || p === '..' || /[. ]$/.test(p))) continue;
      const name = key(parts[parts.length - 1]);
      let targets = result.get(name); if (!targets) { targets = new Map(); result.set(name, targets); }
      if (!targets.has(key(rel))) targets.set(key(rel), rel);
    }
    result.caseInsensitive = windows;
    return result;
  }
  function inlineFileTarget(p, ctx) {
    if (!p || p.resolve !== 'basename') return p;
    const targets = ctx.fileTargets, key = targets && targets.caseInsensitive ? p.path.toLowerCase() : p.path;
    const matches = targets && targets.get(key);
    return matches && matches.size === 1 ? { ...p, path: matches.values().next().value, resolve: null } : null;
  }

  /** 从 from 起找恰好 k 个反引号的闭合串，返回下标或 -1 */
  function findTicks(s, from, k) {
    let i = from;
    for (;;) {
      const j = s.indexOf('`', i);
      if (j < 0) return -1;
      let r = 1;
      while (s[j + r] === '`') r++;
      if (r === k) return j;
      i = j + r;
    }
  }

  function codeSpan(code, ctx) {
    const parsed = ctx.paths ? pathInfo(code, { literal: true }) : null;
    const p = inlineFileTarget(parsed, ctx);
    const clickable = !!(p && !/(?:^|[\\/])\.artifacts(?:[\\/]|$)/i.test(p.path));
    const ft = clickable && MH.fileMeta ? MH.fileMeta(p.path).kind : '';
    const ftAttr = ft && ft !== 'file' ? ' data-ft="' + ft + '"' : '';
    if (clickable) {
      return '<code class="code-inline is-path"' + ftAttr + ' data-path="' + esc(p.path) + '"' + lineAttrs(p) + '>' + esc(code) + '</code>';
    }
    return '<code class="code-inline"' + (parsed && parsed.resolve === 'basename' ? ' title="文件尚未唯一定位"' : '') + '>' + esc(code) + '</code>';
  }

  /** 解析 [文字](地址 "标题")，src[i] === '['；失败返回 null（按普通文字处理） */
  function parseLink(src, i) {
    const n = src.length, lim = Math.min(n, i + 3000);
    let j = i + 1, depth = 0;
    for (; j < lim; j++) {
      const c = src[j];
      if (c === '\\') { j++; continue; }
      if (c === '`') {
        let k = 1;
        while (src[j + k] === '`') k++;
        const cl = findTicks(src, j + k, k);
        j = cl >= 0 && cl < lim ? cl + k - 1 : j + k - 1;
        continue;
      }
      if (c === '[') depth++;
      else if (c === ']') { if (depth === 0) break; depth--; }
    }
    if (j >= lim || src[j] !== ']' || src[j + 1] !== '(') return null;
    const label = src.slice(i + 1, j);
    let k = j + 2;
    const skipWs = () => { while (k < n && (src[k] === ' ' || src[k] === '\t' || src[k] === '\n')) k++; };
    skipWs();
    let dest;
    if (src[k] === '<') {
      const e = src.indexOf('>', k + 1);
      if (e < 0) return null;
      dest = src.slice(k + 1, e);
      if (/[<\n]/.test(dest)) return null;
      k = e + 1;
    } else {
      const s0 = k;
      let par = 0;
      for (; k < n; k++) {
        const c = src[k];
        if (c === '\\' && k + 1 < n && PUNCT_ASCII.test(src[k + 1])) { k++; continue; }
        if (c === '(') { if (++par > 32) return null; }
        else if (c === ')') { if (par === 0) break; par--; }
        else if (c <= ' ' || c === '\u007f') break;
        if (k - s0 > 4096) return null;
      }
      dest = src.slice(s0, k);
    }
    dest = dest.replace(UNESC, '$1');
    skipWs();
    let title = '';
    const q = src[k];
    if (q === '"' || q === "'" || q === '(') {
      const qe = q === '(' ? ')' : q;
      let e = k + 1;
      for (; e < n; e++) { if (src[e] === '\\') { e++; continue; } if (src[e] === qe) break; }
      if (e >= n) return null;
      title = src.slice(k + 1, e).replace(UNESC, '$1');
      k = e + 1;
      skipWs();
    }
    if (src[k] !== ')') return null;
    return { label: label, dest: dest, title: title, end: k + 1 };
  }

  function fileLinkHtml(p, dest, label, rawLabel, opts) {
    if (opts && opts.badge) {
      return '<span class="md-path is-path md-path-badge" data-path="' + esc(p.path) + '"' + lineAttrs(p) + ' title="' + esc(dest) + '">' + (label || esc(dest)) + '</span>';
    }
    const line = p.line && !LINE_SUFFIX.test(rawLabel) && !/(?:line\s*\d+|第\s*\d+\s*行)/i.test(rawLabel) && label
      ? '<span class="md-path-line"> · 第 ' + esc(p.line) + ' 行</span>' : '';
    const badge = typeof MH.fileBadge === 'function' ? MH.fileBadge(p.path, 'md-path-ft') : icon('file-code', 'ic-xs');
    return '<span class="md-path is-path" data-path="' + esc(p.path) + '"' + lineAttrs(p) + ' title="' + esc(dest) + '">' +
      badge + '<span class="md-path-text">' + (label || esc(dest)) + line + '</span></span>';
  }

  // Read quoted attributes in order. Only path is a destination; metadata
  // cannot supply a link, session ID or artifact ID. Keep partial streams inert.
  function fileCitation(src, start, ctx) {
    const body = src.slice(start, start + 4096);
    const attr = /[ \t]*([A-Za-z_][\w-]*)[ \t]*=[ \t]*(?:"([^"\n]*)"|'([^'\n]*)')(?=[ \t}])/y;
    let path, pos = 0, m;
    while ((m = attr.exec(body))) {
      pos = attr.lastIndex;
      if (m[1] === 'path') path = path === undefined ? (m[2] ?? m[3]) : null;
    }
    const tail = /^[^}\n]*}?/.exec(body.slice(pos))[0];
    const end = start + pos + tail.length;
    if (!ctx.paths || ctx.noLinks || !path || !/^[ \t]*}$/.test(tail)) return { end };
    const p = pathInfo(path.replace(/\\\\/g, '\\'), { literal: true, citation: true });
    if (!p || /^(?:\\|\/[\\/])|[\\/]$/.test(p.path)) return { end };
    const local = p.path.replace(/^(?:[A-Za-z]:)?[\\/]/, '');
    if (/(?:^|[\\/])(?:\.\.|\.artifacts)(?:[\\/]|$)/i.test(local) ||
        (MH.isBrowsableProjectPath && !MH.isBrowsableProjectPath(local))) return { end };
    if (ctx.findPath) return { end, path: p.path };
    const name = p.path.split(/[\\/]/).pop();
    return { end, html: fileLinkHtml(p, path, esc(name), name) };
  }

  const SHIELDS_COLORS = {
    brightgreen: '#3a7d56', green: '#3a6b54', yellowgreen: '#6f8740', yellow: '#a77b2b',
    orange: '#c9784e', red: '#b84a45', blue: '#3b6d9c', lightgrey: '#6b7280', gray: '#525866',
    grey: '#525866', informational: '#3b6d9c', success: '#3a6b54', important: '#c9784e',
    critical: '#b84a45', inactive: '#6b7280', blueviolet: '#625699'
  };
  function parseShieldsBadge(dest) {
    const m = /^https?:\/\/img\.shields\.io\/badge\/([^?#]+)(?:\?([^#]*))?/i.exec(dest);
    if (!m) return null;
    const rawParts = m[1].replace(/--/g, '\u0001').split('-');
    if (rawParts.length < 2) return null;
    const decodePart = (s) => {
      let v = s.replace(/\u0001/g, '-');
      try { v = decodeURIComponent(v); } catch (e) { /* keep raw */ }
      return v.replace(/__/g, '\u0002').replace(/_/g, ' ').replace(/\u0002/g, '_').trim();
    };
    let label = '', message = '', colorRaw = '';
    if (rawParts.length === 2) {
      message = decodePart(rawParts[0]);
      colorRaw = decodePart(rawParts[1]);
    } else {
      label = decodePart(rawParts[0]);
      colorRaw = decodePart(rawParts[rawParts.length - 1]);
      message = rawParts.slice(1, -1).map(decodePart).join('-');
    }
    if (m[2]) {
      try {
        const qs = new URLSearchParams(m[2]);
        if (qs.get('label')) label = qs.get('label').trim();
        if (qs.get('color')) colorRaw = qs.get('color').trim();
      } catch (e) { /* ignore malformed query */ }
    }
    const cClean = colorRaw.replace(/^#/, '').toLowerCase();
    const color = /^[0-9a-f]{3}$|^[0-9a-f]{6}$/.test(cClean) ? '#' + cClean : (SHIELDS_COLORS[cClean] || '');
    if (!label && !message) return null;
    return { label, message, color };
  }
  function shieldsBadgeHtml(dest, alt) {
    const b = parseShieldsBadge(dest);
    if (!b) return '';
    const dot = b.color ? '<span class="md-badge-dot" style="background:' + b.color + '" aria-hidden="true"></span>' : '';
    const title = (b.label && b.message ? b.label + ': ' + b.message : b.message || b.label || alt || '');
    return '<span class="md-badge-pill" data-badge="shields"' + (title ? ' title="' + esc(title) + '"' : '') + '>' +
      (b.label ? '<span class="md-badge-k">' + esc(b.label) + '</span>' : '') +
      '<span class="md-badge-v">' + dot + esc(b.message || alt || b.label) + '</span></span>';
  }
  function linkHtml(L, ctx) {
    const dest = L.dest.trim();
    const childCtx = {
      breaks: ctx.breaks,
      paths: safeUrl(dest) ? ctx.paths : false,
      noLinks: true,
      inLink: true,
      resolveLocalImage: ctx.resolveLocalImage,
    };
    const label = inline(L.label, childCtx);
    const isBadge = label.indexOf('md-badge-pill') >= 0 || label.indexOf('md-inline-badge-img') >= 0;
    if (safeUrl(dest)) {
      const ext = /^https?:/i.test(dest);
      return '<a' + (isBadge ? ' class="md-badge-link"' : '') + ' href="' + hrefAttr(dest) + '"' + (L.title ? ' title="' + esc(L.title) + '"' : '') +
        (ext ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + (label || esc(dest)) + '</a>';
    }
    if (dest.startsWith('#') && dest.length > 1 && typeof ctx.resolveLocalImage === 'function') {
      return '<button type="button" class="md-anchor-link' + (isBadge ? ' is-badge' : '') + '" data-action="pn-md-anchor" data-anchor="' + esc(dest.slice(1)) + '">' + (label || esc(dest)) + '</button>';
    }
    const p = ctx.paths ? pathInfo(dest) : null;
    return p ? fileLinkHtml(p, dest, label, L.label, { badge: isBadge }) : label;
  }

  function imageHtml(L, ctx) {
    const alt = L.label.replace(UNESC, '$1');
    const title = L.title ? L.title.replace(UNESC, '$1') : '';
    const dest = L.dest.trim();
    const isHttp = safeUrl(dest) && /^https?:/i.test(dest);
    const hasUnsafeScheme = /^(?:https?:|\/\/|data:|blob:|javascript:|vbscript:|file:|mailto:)/i.test(dest);
    if (ctx.inLink || ctx.noLinks) {
      if (typeof ctx.resolveLocalImage === 'function' && !hasUnsafeScheme) {
        const res = ctx.resolveLocalImage(dest, alt);
        if (res && res.src) {
          return '<img class="md-inline-badge-img" src="' + esc(res.src) + '" alt="' + esc(alt || res.name || '') + '"' +
            (res.path ? ' data-pn-img-path="' + esc(res.path) + '"' : '') +
            (res.name ? ' data-pn-img-name="' + esc(res.name) + '"' : '') +
            ' decoding="async">';
        }
        if (res && res.loading) {
          return '<span class="md-badge-pill is-loading"><span class="md-badge-v">' + esc(alt || res.name || '图片') + '</span></span>';
        }
      }
      if (isHttp) {
        const badge = shieldsBadgeHtml(dest, alt);
        if (badge) return badge;
      }
      return '<span class="md-badge-pill"><span class="md-badge-v">' + esc(alt || '图片') + '</span></span>';
    }
    if (isHttp) {
      if (typeof ctx.resolveLocalImage === 'function') {
        const badge = shieldsBadgeHtml(dest, alt);
        if (badge) return '<a class="md-badge-link" href="' + hrefAttr(dest) + '" target="_blank" rel="noopener noreferrer">' + badge + '</a>';
      }
      return '<a class="md-img-link" href="' + hrefAttr(dest) + '" target="_blank" rel="noopener noreferrer">' + icon('image', 'ic-xs') + esc(alt || '图片') + '</a>';
    }
    if (typeof ctx.resolveLocalImage === 'function' && !hasUnsafeScheme) {
      const res = ctx.resolveLocalImage(dest, alt);
      if (res && res.src) {
        const cap = title || alt;
        const captionHtml = cap
          ? '<figcaption class="md-inline-figcaption"><span class="md-inline-cap-text">' + esc(cap) + '</span><span class="md-inline-zoom-hint" aria-hidden="true">' + icon('expand', 'ic-xs') + '</span></figcaption>'
          : '';
        return '<figure class="md-inline-figure"' + (res.path ? ' data-md-img-path="' + esc(res.path) + '"' : '') + '>' +
          '<button type="button" class="md-inline-img-btn" data-action="pn-md-img-zoom" aria-label="' + esc('放大查看图片：' + (cap || res.name || res.path || '图片')) + '">' +
          '<img class="md-inline-img pn-img" src="' + esc(res.src) + '" alt="' + esc(alt || res.name || '') + '"' +
          (title ? ' title="' + esc(title) + '"' : '') +
          (res.path ? ' data-pn-img-path="' + esc(res.path) + '"' : '') +
          (res.name ? ' data-pn-img-name="' + esc(res.name) + '"' : '') +
          ' decoding="async"></button>' + captionHtml + '</figure>';
      }
      if (res && res.loading) {
        return '<figure class="md-inline-figure is-loading"' + (res.path ? ' data-md-img-path="' + esc(res.path) + '"' : '') + '>' +
          '<div class="md-inline-img-loading"><span class="spinner spinner-sm"></span><span>正在加载图片 ' + esc(res.name || res.path || alt || '') + '…</span></div></figure>';
      }
      if (res && res.error) {
        return '<figure class="md-inline-figure is-error"' + (res.path ? ' data-md-img-path="' + esc(res.path) + '"' : '') + '>' +
          '<div class="md-inline-img-fallback">' + icon('image', 'ic-sm') + '<span class="md-inline-fb-main"><b>' + esc(alt || res.name || res.path || '图片') + '</b><em>' + esc(res.error) + '</em></span></div></figure>';
      }
      return esc(alt);
    }
    const p = ctx.paths ? pathInfo(dest) : null;
    if (p) return '<span class="md-path is-path" data-path="' + esc(p.path) + '"' + lineAttrs(p) + ' title="' + esc(dest) + '">' + icon('image', 'ic-xs') + esc(alt || p.path) + '</span>';
    return esc(alt);
  }

  function trimUrl(u) {
    const count = (s, ch) => s.split(ch).length - 1;
    for (;;) {
      const c = u[u.length - 1];
      if (/[.,:;!?*_~'"]/.test(c)) { u = u.slice(0, -1); continue; }
      if (c === ')' && count(u, '(') < count(u, ')')) { u = u.slice(0, -1); continue; }
      if (c === ']' && count(u, '[') < count(u, ']')) { u = u.slice(0, -1); continue; }
      return u;
    }
  }

  /** 强调分界规则：* 与 ~~ 放宽（紧贴中文标点也能闭合，如 **说明：**正文），_ 按 CommonMark（词中不生效） */
  function flank(d, b, a) {
    const bws = WS_RE.test(b), aws = WS_RE.test(a);
    if (d.ch === '_') {
      const bp = PUNCT_U.test(b), ap = PUNCT_U.test(a);
      const left = !aws && (!ap || bws || bp);
      const right = !bws && (!bp || aws || ap);
      d.open = left && (!right || bp);
      d.close = right && (!left || ap);
    } else {
      d.open = !aws;
      d.close = !bws;
    }
  }

  function resolveEmphasis(toks) {
    const bottom = { '*': -1, '_': -1, '~': -1 };
    const maxLookback = toks.length > 512 ? 128 : toks.length;
    for (let ci = 0; ci < toks.length; ci++) {
      const cl = toks[ci];
      if (cl.t !== 2 || !cl.close) continue;
      while (cl.n > 0) {
        let oi = -1;
        const stop = Math.max(bottom[cl.ch], ci - maxLookback - 1);
        for (let k = ci - 1; k > stop; k--) {
          const op = toks[k];
          if (op.t === 2 && op.ch === cl.ch && op.open && op.n > 0) { oi = k; break; }
        }
        if (oi < 0) { if (stop === bottom[cl.ch]) bottom[cl.ch] = ci - 1; break; }
        const op = toks[oi];
        const use = cl.ch === '~' ? 2 : op.n >= 2 && cl.n >= 2 ? 2 : 1;
        const tag = cl.ch === '~' ? 'del' : use === 2 ? 'strong' : 'em';
        op.n -= use; cl.n -= use;
        op.post = '<' + tag + '>' + op.post;
        cl.pre += '</' + tag + '>';
        for (let k = oi + 1; k < ci; k++) { const d = toks[k]; if (d.t === 2) { d.open = false; d.close = false; } }
      }
    }
  }

  /** 行内渲染。服务端指定 findPath 时只检查是否包含对应文件，返回布尔值。 */
  function inline(src, ctx) {
    const toks = [];
    const n = src.length;
    let i = 0, buf = '';
    let failedTicks = null;
    const flush = () => { if (buf) { toks.push({ t: 0, v: buf }); buf = ''; } };
    const html = ctx.findPath ? () => { buf = ''; } : (h) => { flush(); toks.push({ t: 1, v: h }); };
    while (i < n) {
      SPECIAL.lastIndex = i;
      const sm = SPECIAL.exec(src);
      const j = sm ? sm.index : n;
      if (j > i) { if (!ctx.findPath) buf += src.slice(i, j); i = j; }
      if (i >= n) break;
      const c = src[i];
      if (c === ':') {
        const cite = fileCitation(src, i + sm[0].length, ctx);
        if (ctx.findPath) {
          if (cite.path === ctx.findPath) return true;
        } else html(cite.html || esc(src.slice(i, cite.end)));
        i = cite.end;
        continue;
      }
      if (c === '\\') {
        const nx = src[i + 1];
        if (nx === '\n') {
          buf = buf.replace(/[ \t]+$/, '');
          html('<br>');
          i += 2;
          while (src[i] === ' ' || src[i] === '\t') i++;
        } else if (nx && PUNCT_ASCII.test(nx)) { buf += nx; i += 2; }
        else { buf += '\\'; i++; }
        continue;
      }
      if (c === '\n') {
        const hard = ctx.breaks || / {2,}$/.test(buf);
        buf = buf.replace(/[ \t]+$/, '');
        if (hard) html('<br>'); else buf += '\n';
        i++;
        while (src[i] === ' ' || src[i] === '\t') i++;
        continue;
      }
      if (c === '`') {
        let k = 1;
        while (src[i + k] === '`') k++;
        const close = failedTicks && failedTicks.has(k) ? -1 : findTicks(src, i + k, k);
        if (close < 0) {
          if (!failedTicks) failedTicks = new Set();
          failedTicks.add(k);
          buf += src.slice(i, i + k); i += k; continue;
        }
        let code = src.slice(i + k, close).replace(/\n/g, ' ');
        if (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && /[^ ]/.test(code)) code = code.slice(1, -1);
        if (ctx.findPath) {
          if (pathInfo(code, { literal: true })?.path === ctx.findPath) return true;
        } else html((ctx.mentionSpace && MH.spaces?.mentionHtml?.(code, ctx.mentionSpace, 'exact')) || codeSpan(code, ctx));
        i = close + k;
        continue;
      }
      if (c === '*' || c === '_' || c === '~') {
        let k = 1;
        while (src[i + k] === c) k++;
        if (ctx.findPath) { i += k; continue; }
        if (c === '~' && k !== 2) { buf += src.slice(i, i + k); i += k; continue; }
        flush();
        const d = { t: 2, ch: c, n: k, open: false, close: false, pre: '', post: '' };
        flank(d, i > 0 ? src[i - 1] : '\n', i + k < n ? src[i + k] : '\n');
        toks.push(d);
        i += k;
        continue;
      }
      if (c === '!' || c === '[') {
        const L = (c === '[' && ctx.noLinks) ? null : parseLink(src, c === '!' ? i + 1 : i);
        if (L) {
          if (ctx.findPath) {
            if (pathInfo(L.dest)?.path === ctx.findPath) return true;
          } else html(c === '!' ? imageHtml(L, ctx) : linkHtml(L, ctx));
          i = L.end; continue;
        }
        buf += c; i++;
        continue;
      }
      if (c === '<') {
        if (!ctx.noLinks) {
          const head = src.slice(i, i + 2048);
          let m = AUTO_URL.exec(head);
          if (m && safeUrl(m[1])) {
            const ext = /^https?:/i.test(m[1]);
            html('<a href="' + hrefAttr(m[1]) + '"' + (ext ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + esc(m[1]) + '</a>');
            i += m[0].length;
            continue;
          }
          m = AUTO_MAIL.exec(head);
          if (m) { html('<a href="mailto:' + hrefAttr(m[1]) + '">' + esc(m[1]) + '</a>'); i += m[0].length; continue; }
        }
        buf += '<'; i++;
        continue;
      }
      /* 裸网址 http(s):// */
      if (!ctx.noLinks && !(i > 0 && /[A-Za-z0-9]/.test(src[i - 1])) && src.slice(i - 2, i) !== '](') {
        URL_RE.lastIndex = i;
        const m = URL_RE.exec(src);
        if (m) {
          const u = trimUrl(m[0]);
          if (/^https?:\/\/[^\/?#\s]/i.test(u)) {
            html('<a href="' + hrefAttr(u) + '" target="_blank" rel="noopener noreferrer">' + esc(u) + '</a>');
            i += u.length;
            continue;
          }
        }
      }
      buf += c; i++;
    }
    if (ctx.findPath) return false;
    flush();
    resolveEmphasis(toks);
    let out = '';
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.t === 0) out += (ctx.mentionSpace && MH.spaces?.mentionHtml?.(t.v, ctx.mentionSpace)) || esc(t.v);
      else if (t.t === 1) out += t.v;
      else out += t.pre + (t.n ? t.ch.repeat(t.n) : '') + t.post;
    }
    return out;
  }
  /* =====================================================================
     块级解析：行 → 节点 → HTML
     不支持缩进代码块（Agent 回复里的深层缩进多半是列表内容）；--- 一律是分隔线。
     ===================================================================== */
  const RE_FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
  const RE_FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
  const RE_ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
  const RE_HR = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const RE_QUOTE = /^ {0,3}>/;
  const RE_ITEM = /^( *)([-+*]|(\d{1,9})([.)]))(?:([ \t]+)(.*))?$/;
  const RE_DELIM = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
  const RE_TASK = /^\[([ xX])\](?=[ \t]|$)[ \t]*/;
  const MAX_DEPTH = 16;
  const MAX_INPUT = 1000000;

  const isBlank = (l) => /^[ \t]*$/.test(l);
  function expandLead(l) {
    if (l.indexOf('\t') < 0) return l;
    let col = 0, i = 0, out = '';
    for (; i < l.length; i++) {
      const c = l[i];
      if (c === ' ') { out += ' '; col++; }
      else if (c === '\t') { const w = 4 - (col % 4); out += ' '.repeat(w); col += w; }
      else break;
    }
    return out + l.slice(i);
  }
  const indentOf = (l) => { let i = 0; while (l.charCodeAt(i) === 32) i++; return i; };
  /** 去掉行首 cols 列空白（制表符按 4 列，切开的制表符补空格） */
  function dedent(l, cols) {
    let col = 0, i = 0;
    while (i < l.length && col < cols) {
      const c = l[i];
      if (c === ' ') { col++; i++; }
      else if (c === '\t') {
        const w = 4 - (col % 4);
        if (col + w > cols) return ' '.repeat(col + w - cols) + l.slice(i + 1);
        col += w; i++;
      } else break;
    }
    return l.slice(i);
  }
  const fenceOpen = (l) => { const m = RE_FENCE.exec(l); return m && !(m[2][0] === '`' && m[3].indexOf('`') >= 0) ? m : null; };
  const startsBlock = (l) => indentOf(l) < 4 && (!!fenceOpen(l) || RE_ATX.test(l) || RE_HR.test(l) || RE_QUOTE.test(l));

  function itemMatch(l) {
    const m = RE_ITEM.exec(l);
    if (!m) return null;
    const indent = m[1].length, marker = m[2];
    let sp = 1, rest = '';
    if (m[5] != null) {
      let col = indent + marker.length;
      for (const ch of m[5]) col += ch === '\t' ? 4 - (col % 4) : 1;
      sp = col - indent - marker.length;
      rest = m[6] || '';
      if (sp > 4) { rest = ' '.repeat(sp - 1) + rest; sp = 1; }
    }
    return {
      indent: indent, ordered: !!m[3], ch: m[3] ? m[4] : marker, start: m[3] ? parseInt(m[3], 10) : 1,
      offset: indent + marker.length + sp, rest: isBlank(rest) ? '' : rest
    };
  }
  const canInterrupt = (im) => !!im.rest && (!im.ordered || im.start === 1);

  function splitRow(l) {
    let s = l.trim();
    if (s[0] === '|') s = s.slice(1);
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
    const cells = [];
    let cur = '', i = 0;
    while (i < s.length) {
      const c = s[i];
      if (c === '\\' && s[i + 1] === '|') { cur += '|'; i += 2; continue; }
      if (c === '`') {
        let k = 1;
        while (s[i + k] === '`') k++;
        const cl = findTicks(s, i + k, k);
        const e = cl >= 0 ? cl + k : i + k;
        cur += s.slice(i, e); i = e;
        continue;
      }
      if (c === '|') { cells.push(cur.trim()); cur = ''; i++; continue; }
      cur += c; i++;
    }
    cells.push(cur.trim());
    return cells;
  }
  function tableStart(l, next) {
    if (next == null) return null;
    const d = expandLead(next);
    if (!RE_DELIM.test(d) || (d.indexOf('|') < 0 && l.indexOf('|') < 0)) return null;
    const head = splitRow(l), dc = splitRow(d);
    if (head.length !== dc.length) return null;
    return { head: head, align: dc.map((c) => { const L = c[0] === ':', R = c[c.length - 1] === ':'; return L && R ? 'c' : R ? 'r' : L ? 'l' : ''; }) };
  }

  function parseBlocks(lines, depth, trackLines) {
    const out = [];
    const n = lines.length;
    let i = 0, para = null, paraStart = 0;
    const pushNode = (node, s, e) => { if (trackLines) { node._s = s; node._e = e; } out.push(node); };
    const endPara = (e) => { if (para) { pushNode({ t: 'p', text: para.join('\n') }, paraStart, e); para = null; } };
    while (i < n) {
      const raw = lines[i];
      const l = expandLead(raw);
      if (isBlank(l)) { endPara(i); i++; continue; }
      const ind = indentOf(l);
      let m;
      if (ind < 4 && (m = fenceOpen(l))) {
        endPara(i);
        const fch = m[2][0], flen = m[2].length, find = m[1].length;
        const body = [];
        let j = i + 1, closed = false;
        for (; j < n; j++) {
          const cm = RE_FENCE_CLOSE.exec(expandLead(lines[j]));
          if (cm && cm[1][0] === fch && cm[1].length >= flen) { closed = true; break; }
          body.push(dedent(lines[j], find));
        }
        /* 流式：最后一行是正在输入的半截闭合符（` 或 ``），先不显示 */
        if (!closed) while (body.length && isBlank(body[body.length - 1])) body.pop();
        if (!closed && body.length && new RegExp('^ {0,3}\\' + fch + '{1,' + (flen - 1) + '}$').test(body[body.length - 1])) body.pop();
        const nextI = closed ? j + 1 : j;
        pushNode({ t: 'code', info: m[3].trim(), text: body.join('\n'), open: !closed }, i, nextI);
        i = nextI;
        continue;
      }
      if (ind < 4 && (m = RE_ATX.exec(l))) {
        endPara(i);
        const text = (m[2] || '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
        if (text) pushNode({ t: 'h', level: m[1].length, text: text }, i, i + 1);
        i++;
        continue;
      }
      if (ind < 4 && RE_HR.test(l)) { endPara(i); pushNode({ t: 'hr' }, i, i + 1); i++; continue; }
      if (ind < 4 && RE_QUOTE.test(l)) {
        endPara(i);
        const inner = [];
        let j = i;
        for (; j < n; j++) {
          const ql = expandLead(lines[j]);
          if (RE_QUOTE.test(ql)) { inner.push(ql.replace(/^ {0,3}> ?/, '')); continue; }
          if (isBlank(ql)) break;
          const prev = inner[inner.length - 1];
          if (prev != null && !isBlank(prev) && !startsBlock(ql) && !itemMatch(ql) && !fenceOpen(expandLead(prev))) { inner.push(ql.replace(/^[ \t]+/, '')); continue; }
          break;
        }
        pushNode({ t: 'quote', children: depth >= MAX_DEPTH ? [{ t: 'p', text: inner.join('\n') }] : parseBlocks(inner, depth + 1, false) }, i, j);
        i = j;
        continue;
      }
      const im = ind < 4 ? itemMatch(l) : null;
      if (im && (!para || canInterrupt(im))) {
        endPara(i);
        const r = parseList(lines, i, depth);
        pushNode(r.node, i, r.next);
        i = r.next;
        continue;
      }
      if (ind < 4 && l.indexOf('|') >= 0) {
        const tm = tableStart(l, lines[i + 1]);
        if (tm) {
          endPara(i);
          const rows = [];
          let j = i + 2;
          for (; j < n; j++) {
            const rl = expandLead(lines[j]);
            if (isBlank(rl) || rl.indexOf('|') < 0 || startsBlock(rl)) break;
            rows.push(splitRow(rl));
          }
          pushNode({ t: 'table', head: tm.head, align: tm.align, rows: rows }, i, j);
          i = j;
          continue;
        }
      }
      if (!para) { para = []; paraStart = i; }
      para.push(raw.replace(/^[ \t]+/, ''));
      i++;
    }
    endPara(n);
    return out;
  }

  /** 列表：同级判定按“比父标记多缩进 2 列即为子级”放宽，兼容 Agent 常见的 2/3/4 空格缩进 */
  function parseList(lines, i, depth) {
    const n = lines.length;
    const first = itemMatch(expandLead(lines[i]));
    const list = { t: 'list', ordered: first.ordered, start: first.start, tight: true, items: [] };
    let j = i;
    while (j < n) {
      const im = itemMatch(expandLead(lines[j]));
      if (!im || im.ordered !== first.ordered || im.ch !== first.ch) break;
      const item = { task: null, lines: [] };
      let rest = im.rest;
      const tm = RE_TASK.exec(rest);
      if (tm) { item.task = tm[1] !== ' '; rest = rest.slice(tm[0].length); }
      item.lines.push(rest);
      const threshold = Math.min(im.offset, im.indent + 2);
      let dd = -1, blanks = 0, fence = null, lastText = !!rest, child = false, loose = false;
      let k = j + 1;
      for (; k < n; k++) {
        const rl = lines[k];
        const cl = expandLead(rl);
        if (isBlank(cl)) { blanks++; item.lines.push(''); continue; }
        const ci = indentOf(cl);
        if (ci >= threshold) {
          if (dd < 0) dd = Math.min(ci, im.offset);
          const dl = dedent(rl, Math.min(ci, dd));
          const dle = expandLead(dl);
          const sub = indentOf(dle) < 4 ? itemMatch(dle) : null;
          if (blanks && !fence && !(child && (sub || indentOf(dle) >= 2))) loose = true;
          if (sub && indentOf(dle) < 2) child = true;
          const fm = fenceOpen(dle);
          if (fence) { const c2 = RE_FENCE_CLOSE.exec(dle); if (c2 && c2[1][0] === fence.ch && c2[1].length >= fence.len) fence = null; }
          else if (fm && indentOf(dle) < 4) fence = { ch: fm[2][0], len: fm[2].length };
          item.lines.push(dl);
          blanks = 0;
          lastText = !fence && !fm;
          continue;
        }
        if (!blanks && lastText && !startsBlock(cl) && !itemMatch(cl)) { item.lines.push(cl.replace(/^[ \t]+/, '')); continue; }
        break;
      }
      while (item.lines.length > 1 && item.lines[item.lines.length - 1] === '') item.lines.pop();
      const nx = k < n ? itemMatch(expandLead(lines[k])) : null;
      if (blanks && nx && nx.ordered === first.ordered && nx.ch === first.ch) loose = true;
      if (loose) list.tight = false;
      item.children = depth >= MAX_DEPTH ? [{ t: 'p', text: item.lines.join('\n') }] : parseBlocks(item.lines, depth + 1);
      list.items.push(item);
      j = k;
    }
    return { node: list, next: j };
  }

  const LANG_FT = { js: 'js', ts: 'ts', jsx: 'jsx', tsx: 'jsx', css: 'css', html: 'html', xml: 'html', py: 'py', sh: 'sh', ps: 'sh', json: 'cfg', yaml: 'cfg', toml: 'cfg', ini: 'cfg', md: 'doc', go: 'sys', rs: 'sys', java: 'sys', c: 'sys', cpp: 'sys', cs: 'sys', sql: 'sys' };
  const LANG_TITLE = new Map(Object.entries({
    js: 'JavaScript', javascript: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
    ts: 'TypeScript', typescript: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
    jsx: 'JSX', tsx: 'TSX', py: 'Python', python: 'Python',
    ps: 'PowerShell', ps1: 'PowerShell', pwsh: 'PowerShell', powershell: 'PowerShell',
    json: 'JSON', jsonc: 'JSONC', json5: 'JSON5', html: 'HTML', css: 'CSS', scss: 'SCSS', less: 'Less',
    xml: 'XML', svg: 'SVG', yaml: 'YAML', yml: 'YAML', sql: 'SQL', go: 'Go', rs: 'Rust', rust: 'Rust',
    java: 'Java', kt: 'Kotlin', swift: 'Swift', rb: 'Ruby', php: 'PHP', lua: 'Lua',
    c: 'C', cpp: 'C++', cxx: 'C++', cs: 'C#', csharp: 'C#', sh: 'Shell', shell: 'Shell',
    bash: 'Bash', zsh: 'Zsh', bat: 'Batch', cmd: 'CMD', dockerfile: 'Dockerfile',
    text: '纯文本', txt: '纯文本', plaintext: '纯文本', plain: '纯文本', log: '日志',
    md: 'Markdown', markdown: 'Markdown', diff: 'Diff', patch: 'Diff', toml: 'TOML', ini: 'INI',
    vue: 'Vue', svelte: 'Svelte', graphql: 'GraphQL', proto: 'Protobuf',
  }));
  function countCodeLines(text) {
    if (!text) return 0;
    let end = text.length;
    if (text.charCodeAt(end - 1) === 10) end--;
    let count = 1, pos = 0;
    while ((pos = text.indexOf('\n', pos)) >= 0 && pos < end) { count++; pos++; }
    return count;
  }
  function codeBlockHtml(b, ctx, metaOut) {
    const codeBlockIndex = ctx.codeBlockSeq++;
    const tag = (b.info.split(/\s+/)[0] || '').replace(/^[{.]+|[}]+$/g, '').slice(0, 24);
    // 智能体提议的团队：```mh-team JSON → 可编辑的团队卡片（解析失败时按普通代码显示）
    if (tag.toLowerCase() === 'mh-team' && ctx.proposals !== false && !b.open && MH.teamRun) { const p = MH.teamRun.parse(b.text); if (p) return MH.teamRun.proposalHtml(p, { cardKey: ctx.proposalScope ? ctx.proposalScope + ':' + codeBlockIndex : '' }); }
    // 对话内嵌交互视觉组件：```mh-chart / ```mh-widget / ```svg / ```mermaid
    if (ctx.proposals !== false && MH.inlineVisuals && typeof MH.inlineVisuals.renderBlock === 'function') {
      const visualHtml = MH.inlineVisuals.renderBlock(b, ctx, metaOut);
      if (visualHtml) return visualHtml;
    }
    const key = normLang(tag);
    const body = key ? highlight(b.text, key) : escText(b.text);
    const language = LANG_TITLE.get(tag.toLowerCase()) || LANG_TITLE.get(key) || tag || '纯文本';
    const ft = key && LANG_FT[key] ? ' data-ft="' + LANG_FT[key] + '"' : '';
    const lineCount = countCodeLines(b.text);
    if (metaOut && b.open) {
      metaOut.openCode = true;
      metaOut.codeLang = key;
      metaOut.codeTag = tag.toLowerCase();
      metaOut.codeLines = lineCount;
      metaOut.codeBody = body;
    }
    const previewBtn = !b.open && (key === 'html') && MH.inlineVisuals
      ? '<button class="code-preview" type="button" data-action="preview-code" aria-pressed="false" aria-label="实时预览" data-tip="在沙箱中实时预览 HTML">' +
        icon('eye', 'ic-sm') + '<span class="code-preview-label">预览</span></button>'
      : '';
    const foldBtn = lineCount > 1
      ? '<button class="code-fold" type="button" data-action="fold-code" aria-expanded="true" aria-label="收起代码" data-lines="' + lineCount + '">' +
        icon('chevron-down', 'ic-sm code-fold-chev') + '<span class="code-fold-label"></span></button>'
      : '';
    return '<div class="code-block' + (b.open ? ' is-open' : '') + '"' + (key ? ' data-lang="' + key + '"' : '') + '>' +
      '<div class="code-head"><span class="code-lang"' + ft + '>' + icon('code', 'ic-sm code-lang-ic') + esc(language) + '</span>' +
      '<span class="code-acts">' + previewBtn + foldBtn +
      '<button class="code-wrap icon-btn icon-btn-sm" type="button" data-action="wrap-code" aria-label="自动换行" aria-pressed="false" data-tip="自动换行">' +
      icon('corner-down-left', 'ic-sm') + '</button>' +
      '<button class="code-copy" type="button" data-action="copy-code" aria-label="复制代码" data-tip="复制代码">' +
      icon('copy', 'ic-sm code-copy-ic') + icon('check', 'ic-sm code-done-ic') + '<span class="code-copy-label">复制</span></button></span></div>' +
      '<pre><code>' + body + '</code></pre></div>';
  }

  function isBadgeOnlyParagraph(src) {
    let i = 0, count = 0;
    const n = src.length;
    while (i < n) {
      while (i < n && (src[i] === ' ' || src[i] === '\t' || src[i] === '\n')) i++;
      if (i >= n) break;
      if (src[i] === '[' && src[i + 1] === '!') {
        const L = parseLink(src, i);
        if (!L) return false;
        const inner = L.label.trim();
        if (!inner.startsWith('![')) return false;
        const innerL = parseLink(inner, 1);
        if (!innerL || innerL.end !== inner.length) return false;
        count++;
        i = L.end;
        continue;
      }
      if (src[i] === '!' && src[i + 1] === '[') {
        const L = parseLink(src, i + 1);
        if (!L || !parseShieldsBadge(L.dest.trim())) return false;
        count++;
        i = L.end;
        continue;
      }
      return false;
    }
    return count > 0;
  }

  function renderSingleBlock(b, ctx, tight, metaOut) {
    if (b.t === 'p') {
      if (!tight && isBadgeOnlyParagraph(b.text)) {
        const h = inline(b.text, { ...ctx, breaks: false });
        if (h.indexOf('md-badge-pill') >= 0 || h.indexOf('md-inline-badge-img') >= 0) {
          return '<div class="md-badge-row">' + h + '</div>';
        }
      }
      const h = inline(b.text, ctx);
      if (tight) return h;
      if (/^\s*<figure class="md-inline-figure[\s\S]*<\/figure>\s*$/.test(h) && h.indexOf('</figure>') === h.lastIndexOf('</figure>')) return h;
      return '<p>' + h + '</p>';
    }
    if (b.t === 'h') return '<h' + b.level + '>' + inline(b.text, ctx) + '</h' + b.level + '>';
    if (b.t === 'hr') return '<hr>';
    if (b.t === 'code') return codeBlockHtml(b, ctx, metaOut);
    if (b.t === 'quote') return '<blockquote>' + renderBlocks(b.children, ctx, false) + '</blockquote>';
    if (b.t === 'list') {
      const tagName = b.ordered ? 'ol' : 'ul';
      const task = b.items.some((it) => it.task !== null);
      let h = '<' + tagName + (b.ordered && b.start !== 1 ? ' start="' + b.start + '"' : '') + (task ? ' class="contains-task-list"' : '') + '>';
      for (const it of b.items) {
        const box = it.task === null ? '' : '<input class="md-check" type="checkbox" disabled' + (it.task ? ' checked' : '') + ' aria-label="' + (it.task ? '已完成' : '未完成') + '">';
        h += '<li' + (it.task !== null ? ' class="task-item' + (it.task ? ' is-done' : '') + '"' : '') + '>' + box + renderBlocks(it.children, ctx, b.tight) + '</li>';
      }
      return h + '</' + tagName + '>';
    }
    if (b.t === 'table') {
      const al = (k) => (b.align[k] ? ' class="md-al-' + b.align[k] + '"' : '');
      let h = '<div class="md-table"><div class="md-table-acts">' +
        '<button type="button" class="icon-btn icon-btn-sm md-table-copy" data-action="copy-table" aria-label="复制表格" data-tip="复制表格"><span class="am-copy-ic">' + icon('copy', 'ic-sm') + icon('check', 'ic-sm am-copy-ok') + '</span></button>' +
        '<button type="button" class="icon-btn icon-btn-sm" data-action="expand-table" aria-label="放大表格" data-tip="放大表格">' + icon('expand', 'ic-sm') + '</button>' +
        '</div><div class="md-table-scroll"><table><thead><tr>' + b.head.map((c, k) => '<th' + al(k) + '>' + inline(c, ctx) + '</th>').join('') + '</tr></thead>';
      if (b.rows.length) {
        h += '<tbody>' + b.rows.map((r) => '<tr>' + b.head.map((_, k) => '<td' + al(k) + '>' + (r[k] ? inline(r[k], ctx) : '') + '</td>').join('') + '</tr>').join('') + '</tbody>';
      }
      return h + '</table></div></div>';
    }
    return '';
  }

  function renderBlocks(nodes, ctx, tight) {
    let h = '';
    for (let x = 0; x < nodes.length; x++) h += renderSingleBlock(nodes[x], ctx, tight);
    return h;
  }

  const ctxOf = (opts) => ({ mentionSpace: opts?.mentionSpace, breaks: !opts || opts.breaks !== false, paths: !opts || opts.paths !== false, fileTargets: fileScopeTargets(opts && opts.fileScope), proposals: !opts || opts.proposals !== false, noLinks: false, inLink: false, resolveLocalImage: typeof opts?.resolveLocalImage === 'function' ? opts.resolveLocalImage : null, proposalScope: opts && opts.proposalScope || '', codeBlockSeq: 0 });
  const clean = (text) => {
    let s = text == null ? '' : String(text);
    if (s.length > MAX_INPUT) s = s.slice(0, MAX_INPUT);
    if (s.indexOf('\r') < 0 && s.indexOf('\u0000') < 0) return s;
    return s.replace(/\r\n?/g, '\n').replace(/\u0000/g, '�');
  };

  // Reuse the message parser for local file confirmation. Skip code fences,
  // syntax highlighting, HTML rendering, the render cache and all DOM actions.
  if (server) {
    function referencesFile(text, file) {
      if (typeof text !== 'string' || !text || !file) return false;
      const ctx = { paths: true, findPath: file };
      const check = src => /(?:\]\(|\x60|:codex-file-citation\{)/i.test(src) && inline(src, ctx);
      const visit = b => {
        if (b.t === 'p' || b.t === 'h') return check(b.text);
        if (b.t === 'quote') return b.children.some(visit);
        if (b.t === 'list') return b.items.some(it => it.children.some(visit));
        if (b.t === 'table') return b.head.some(check) || b.rows.some(row => row.some((cell, k) => k < b.head.length && check(cell)));
        return false;
      };
      return parseBlocks(clean(text).split('\n'), 0, false).some(visit);
    }
    module.exports = { referencesFile, canOpenExternalDocument: md.canOpenExternalDocument };
    return;
  }

  function optsSig(opts) {
    const o = opts || {};
    const space = o.mentionSpace;
    const memberSig = space ? JSON.stringify([space.id, space.color, space.members?.map(m => [m.id, m.name, m.color])]) : '';
    const imgSig = typeof o.resolveLocalImage === 'function' ? (o.imageCacheKey ? 'img:' + o.imageCacheKey : 'img:fn') : '';
    const uiMode = (MH.model && MH.model.settings && MH.model.settings.intelligentUiMode) || 'auto';
    const fsSig = (o.fileScope ? fileScopeEntry(o.fileScope).sig : '') + '\u0001' + memberSig + '\u0001' + imgSig + '\u0001' + uiMode;
    return (o.cls || '') + '\u0001' + (o.breaks === false ? '0' : '1') + '\u0001' + (o.paths === false ? '0' : '1') + '\u0001' + (o.proposals === false ? '0' : '1') + '\u0001' + (o.proposalScope || '') + '\u0001' + fsSig;
  }
  const renderCache = new Map();
  const RENDER_CACHE_MAX = 160;
  const RENDER_CACHE_MAX_CHARS = 2400000;
  let renderCacheChars = 0;
  function buildBlockEntries(cleaned, baseOffset, ctx) {
    const lines = cleaned.split('\n');
    const offsets = new Int32Array(lines.length + 1);
    for (let i = 0; i < lines.length; i++) offsets[i + 1] = offsets[i] + lines[i].length + 1;
    const nodes = parseBlocks(lines, 0, true);
    const entries = new Array(nodes.length);
    for (let i = 0; i < nodes.length; i++) {
      const b = nodes[i];
      const seqBefore = ctx.codeBlockSeq;
      const meta = b.t === 'code' && b.open ? {} : null;
      const html = renderSingleBlock(b, ctx, false, meta);
      const startLine = b._s;
      const startChar = baseOffset + offsets[startLine];
      const firstLineEnd = baseOffset + offsets[startLine] + lines[startLine].length + (startLine + 1 < lines.length ? 1 : 0);
      const hasNewlineAfterFirst = startLine + 1 < lines.length;
      const entry = { html, startChar, firstLineEnd, hasNewlineAfterFirst, codeSeqAfter: ctx.codeBlockSeq, codeDelta: ctx.codeBlockSeq - seqBefore };
      if (meta && meta.openCode) {
        entry.openCode = true;
        entry.codeLang = meta.codeLang;
        entry.codeTag = meta.codeTag;
        entry.codeLines = meta.codeLines;
        entry.codeBody = meta.codeBody;
      }
      entries[i] = entry;
    }
    return entries;
  }

  /** opts: cls, breaks, paths, proposalScope；fileScope={project,paths,complete?} 只由同消息已验证执行定位提供，供裸文件名唯一匹配。显式 Markdown destination 始终保持原路径语义。 */
  md.render = function (text, opts) {
    opts = opts || {};
    const cleaned = clean(text);
    const hasDynamicResolver = typeof opts.resolveLocalImage === 'function' && !opts.imageCacheKey;
    const cacheable = !hasDynamicResolver && cleaned.length <= 80000 && !(opts.proposals !== false && cleaned.indexOf('mh-team') >= 0);
    const ck = cacheable ? optsSig(opts) + '\u0000' + cleaned : '';
    if (cacheable) {
      const hit = renderCache.get(ck);
      if (hit !== undefined) { renderCache.delete(ck); renderCache.set(ck, hit); return hit; }
    }
    const html = renderBlocks(parseBlocks(cleaned.split('\n'), 0, false), ctxOf(opts), false);
    const out = '<div class="md' + (opts.cls ? ' ' + esc(opts.cls) : '') + '">' + html + '</div>';
    if (cacheable) {
      renderCache.set(ck, out);
      renderCacheChars += ck.length + out.length;
      while (renderCache.size > RENDER_CACHE_MAX || (renderCacheChars > RENDER_CACHE_MAX_CHARS && renderCache.size > 1)) {
        const oldestKey = renderCache.keys().next().value;
        const oldestVal = renderCache.get(oldestKey);
        renderCache.delete(oldestKey);
        renderCacheChars -= oldestKey.length + (oldestVal ? oldestVal.length : 0);
      }
    }
    return out;
  };

  /* 流式块级增量 DOM 补丁：前导已完成块 O(1) 跳过解析、高亮与 DOM 重建，保留用户划词与代码折叠状态 */
  const streamDomStates = typeof WeakMap === 'function' ? new WeakMap() : null;
  const docTemplates = typeof WeakMap === 'function' ? new WeakMap() : null;
  function htmlToSingleNode(doc, html) {
    if (!doc || typeof doc.createElement !== 'function') return null;
    let tpl = docTemplates ? docTemplates.get(doc) : null;
    if (!tpl) {
      tpl = doc.createElement('template');
      if (docTemplates && tpl && tpl.content) docTemplates.set(doc, tpl);
    }
    if (!tpl || !tpl.content) return null;
    tpl.innerHTML = html;
    return tpl.content.childNodes.length === 1 ? tpl.content.firstChild : null;
  }
  function patchOpenCodeInPlace(node, prevEntry, nextEntry) {
    if (!node || typeof node.querySelector !== 'function') return false;
    if (!prevEntry || !prevEntry.openCode || !nextEntry || !nextEntry.openCode) return false;
    if (prevEntry.codeLang !== nextEntry.codeLang || prevEntry.codeTag !== nextEntry.codeTag) return false;
    if ((prevEntry.codeLines > 1) !== (nextEntry.codeLines > 1)) return false;
    const codeEl = node.querySelector('pre > code');
    if (!codeEl) return false;
    if (prevEntry.codeBody !== nextEntry.codeBody) codeEl.innerHTML = nextEntry.codeBody;
    if (prevEntry.codeLines !== nextEntry.codeLines && nextEntry.codeLines > 1) {
      const foldBtn = node.querySelector('.code-fold');
      if (foldBtn) {
        foldBtn.dataset.lines = String(nextEntry.codeLines);
        if (node.classList && node.classList.contains('is-collapsed')) {
          const label = foldBtn.querySelector('.code-fold-label');
          if (label) label.textContent = '展开 ' + nextEntry.codeLines + ' 行';
        }
      }
    }
    return true;
  }
  md.patchDom = function (container, text, opts) {
    opts = opts || {};
    const cleaned = clean(text);
    const oKey = optsSig(opts);
    const doc = container && container.ownerDocument;
    const mdCls = 'md' + (opts.cls ? ' ' + opts.cls : '');
    const prev = streamDomStates && container ? streamDomStates.get(container) : null;
    const canDomPatch = !!(doc && typeof doc.createElement === 'function' && container && container.firstElementChild);
    let mdEl = canDomPatch && container.firstElementChild.className === mdCls ? container.firstElementChild : null;

    if (prev && mdEl && prev.mdEl === mdEl && prev.optsKey === oKey && prev.oneToOne && mdEl.childNodes.length === prev.blocks.length) {
      if (prev.cleanText === cleaned) return { incremental: true, updatedNodes: [], prefixLen: prev.blocks.length };
      let frozen = 0;
      const k = prev.blocks.length;
      const prefixMatches = (endPos) => {
        if (cleaned.length < endPos || prev.cleanText.length < endPos) return false;
        if (prev.cachedPrefixEnd === endPos && prev.cachedPrefixStr != null) return cleaned.startsWith(prev.cachedPrefixStr);
        const pfx = prev.cleanText.slice(0, endPos);
        prev.cachedPrefixEnd = endPos;
        prev.cachedPrefixStr = pfx;
        return cleaned.startsWith(pfx);
      };
      if (k >= 2) {
        const last = prev.blocks[k - 1];
        if (last.hasNewlineAfterFirst && prefixMatches(last.firstLineEnd)) {
          frozen = k - 1;
        } else if (k >= 3) {
          const prevLast = prev.blocks[k - 2];
          if (prevLast.hasNewlineAfterFirst && prefixMatches(prevLast.firstLineEnd)) {
            frozen = k - 2;
          }
        }
      }
      if (frozen > 0 || (k === 1 && prev.blocks[0])) {
        const cutChar = frozen > 0 ? prev.blocks[frozen].startChar : 0;
        const ctx = ctxOf(opts);
        ctx.codeBlockSeq = frozen > 0 ? prev.blocks[frozen - 1].codeSeqAfter : 0;
        const tailEntries = buildBlockEntries(cutChar > 0 ? cleaned.slice(cutChar) : cleaned, cutChar, ctx);
        const nextBlocks = frozen > 0 ? prev.blocks.slice(0, frozen).concat(tailEntries) : tailEntries;
        const updatedNodes = [];
        let ok = true;
        const tailOps = new Array(tailEntries.length);
        for (let t = 0; t < tailEntries.length; t++) {
          const idx = frozen + t;
          const prevEntry = idx < prev.blocks.length ? prev.blocks[idx] : null;
          const nextEntry = tailEntries[t];
          if (prevEntry && prevEntry.html === nextEntry.html) {
            tailOps[t] = null;
            continue;
          }
          if (prevEntry && prevEntry.openCode && nextEntry.openCode && idx < mdEl.childNodes.length) {
            const curNode = mdEl.childNodes[idx];
            if (curNode && typeof curNode.querySelector === 'function' && prevEntry.codeLang === nextEntry.codeLang && prevEntry.codeTag === nextEntry.codeTag && (prevEntry.codeLines > 1) === (nextEntry.codeLines > 1)) {
              tailOps[t] = { inPlace: true, prevEntry, nextEntry };
              continue;
            }
          }
          const node = htmlToSingleNode(doc, nextEntry.html);
          if (!node) { ok = false; break; }
          tailOps[t] = node;
        }
        if (ok) {
          let prevTailPlain = '';
          if (opts.trackTailPlain) {
            for (let i = frozen; i < mdEl.childNodes.length; i++) prevTailPlain += mdEl.childNodes[i].textContent || '';
          }
          while (mdEl.childNodes.length > nextBlocks.length) mdEl.removeChild(mdEl.lastChild);
          for (let t = 0; t < tailEntries.length; t++) {
            const op = tailOps[t];
            if (!op) continue;
            const idx = frozen + t;
            if (op.inPlace) {
              const curNode = mdEl.childNodes[idx];
              if (patchOpenCodeInPlace(curNode, op.prevEntry, op.nextEntry)) {
                updatedNodes.push(curNode);
                continue;
              }
              const fallback = htmlToSingleNode(doc, op.nextEntry.html);
              if (fallback) {
                mdEl.replaceChild(fallback, curNode);
                updatedNodes.push(fallback);
              }
              continue;
            }
            if (idx < mdEl.childNodes.length) mdEl.replaceChild(op, mdEl.childNodes[idx]);
            else mdEl.appendChild(op);
            updatedNodes.push(op);
          }
          let nextTailNodes = null;
          if (opts.trackTailPlain) {
            nextTailNodes = [];
            for (let i = frozen; i < mdEl.childNodes.length; i++) nextTailNodes.push(mdEl.childNodes[i]);
          }
          prev.cleanText = cleaned;
          prev.blocks = nextBlocks;
          prev.cachedPrefixEnd = -1;
          prev.cachedPrefixStr = null;
          if (MH.inlineVisuals && typeof MH.inlineVisuals.hydrate === 'function') MH.inlineVisuals.hydrate(mdEl);
          return { incremental: true, updatedNodes, tailNodes: nextTailNodes, prevTailPlain, prefixLen: frozen };
        }
      }
    }

    const prevFullPlain = opts.trackTailPlain && mdEl ? (mdEl.textContent || '') : '';
    const ctx = ctxOf(opts);
    const entries = buildBlockEntries(cleaned, 0, ctx);
    let bodyHtml = '';
    for (let i = 0; i < entries.length; i++) bodyHtml += entries[i].html;
    container.innerHTML = '<div class="md' + (opts.cls ? ' ' + esc(opts.cls) : '') + '">' + bodyHtml + '</div>';
    mdEl = container.firstElementChild;
    const oneToOne = !!(mdEl && mdEl.childNodes && mdEl.childNodes.length === entries.length);
    if (streamDomStates && container && mdEl) {
      streamDomStates.set(container, { mdEl, optsKey: oKey, cleanText: cleaned, blocks: entries, oneToOne, cachedPrefixEnd: -1, cachedPrefixStr: null });
    }
    if (MH.inlineVisuals && typeof MH.inlineVisuals.hydrate === 'function') MH.inlineVisuals.hydrate(mdEl);
    return { incremental: false, prevFullPlain, updatedNodes: mdEl ? Array.from(mdEl.childNodes) : [], prefixLen: 0 };
  };
  /** 只渲染行内语法（标题、单行摘要等） */
  md.inline = function (text, opts) { return inline(clean(text), ctxOf(opts)); };
  /** 文字是否像文件路径：{ path, line, col } 或 null */
  md.pathInfo = pathInfo;

  /* ---------- 复制代码 ---------- */
  function legacyCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
    const prev = document.activeElement;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (prev && prev.focus) prev.focus({ preventScroll: true });
    return ok;
  }
  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext !== false) {
      return navigator.clipboard.writeText(text).then(() => true, () => legacyCopy(text));
    }
    return Promise.resolve(legacyCopy(text));
  }
  md.copyText = copyText;
  const copyTimers = new WeakMap();
  const isReducedMotion = () => !!(
    (MH.motion && typeof MH.motion.reduced === 'function' && MH.motion.reduced())
    || (typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset && document.documentElement.dataset.motion === 'reduced')
    || (typeof window !== 'undefined' && window.matchMedia && (!document.documentElement || document.documentElement.dataset.motion !== 'full') && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  );
  MH.actions['fold-code'] = function (btn) {
    const block = btn && btn.closest ? btn.closest('.code-block') : null;
    const pre = block && block.querySelector(':scope > pre');
    if (!block || !pre) return;
    if (pre._mhFoldAnim) { try { pre._mhFoldAnim.cancel(); } catch (_) {} pre._mhFoldAnim = null; }
    const collapsing = !block.classList.contains('is-collapsed') && !block.classList.contains('is-collapsing');
    const lines = Number(btn.dataset.lines) || 0;
    const label = btn.querySelector('.code-fold-label');
    const syncMeta = (closed) => {
      btn.setAttribute('aria-expanded', closed ? 'false' : 'true');
      btn.setAttribute('aria-label', closed ? '展开代码' : '收起代码');
      if (label) label.textContent = closed ? ('展开' + (lines ? ' ' + lines + ' 行' : '')) : '';
    };
    if (isReducedMotion() || typeof pre.animate !== 'function' || typeof pre.getBoundingClientRect !== 'function') {
      block.classList.remove('is-collapsing');
      block.classList.toggle('is-collapsed', collapsing);
      syncMeta(collapsing);
      return;
    }
    if (collapsing) {
      const startH = pre.getBoundingClientRect().height;
      const cs = getComputedStyle(pre);
      syncMeta(true);
      if (startH < 2) { block.classList.add('is-collapsed'); return; }
      block.classList.add('is-collapsing');
      pre.style.overflow = 'hidden';
      const anim = pre.animate(
        [
          { height: startH + 'px', opacity: 1, transform: 'none', paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom },
          { height: '0px', opacity: 0, transform: 'translateY(-4px)', paddingTop: '0px', paddingBottom: '0px' }
        ],
        { duration: 200, easing: 'cubic-bezier(0.32, 0, 0.2, 1)' }
      );
      pre._mhFoldAnim = anim;
      anim.onfinish = () => {
        if (pre._mhFoldAnim !== anim) return;
        pre._mhFoldAnim = null;
        pre.style.overflow = '';
        block.classList.remove('is-collapsing');
        block.classList.add('is-collapsed');
      };
      anim.oncancel = () => {
        if (pre._mhFoldAnim !== anim) return;
        pre._mhFoldAnim = null;
        pre.style.overflow = '';
        block.classList.remove('is-collapsing');
      };
    } else {
      block.classList.remove('is-collapsed', 'is-collapsing');
      syncMeta(false);
      const endH = pre.getBoundingClientRect().height;
      const cs = getComputedStyle(pre);
      if (endH < 2) return;
      pre.style.overflow = 'hidden';
      const anim = pre.animate(
        [
          { height: '0px', opacity: 0, transform: 'translateY(-4px)', paddingTop: '0px', paddingBottom: '0px' },
          { height: endH + 'px', opacity: 1, transform: 'none', paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom }
        ],
        { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      );
      pre._mhFoldAnim = anim;
      const done = () => {
        if (pre._mhFoldAnim !== anim) return;
        pre._mhFoldAnim = null;
        pre.style.overflow = '';
      };
      anim.onfinish = done;
      anim.oncancel = done;
    }
  };
  MH.actions['wrap-code'] = function (btn) {
    const block = btn.closest('.code-block');
    if (!block) return;
    const wrap = block.classList.toggle('is-wrapped');
    btn.setAttribute('aria-pressed', String(wrap));
    btn.dataset.tip = wrap ? '取消自动换行' : '自动换行';
  };
  MH.actions['copy-table'] = function (btn) {
    const table = btn.closest('.md-table, .md-table-dialog')?.querySelector('table');
    if (!table) return;
    const tsv = Array.from(table.rows, row => Array.from(row.cells, cell =>
      cell.textContent.replace(/[\t\r\n]+/g, ' ').trim()).join('\t')).join('\n');
    copyText(tsv).then((ok) => {
      if (typeof MH.flashCopied === 'function') MH.flashCopied(btn, { ok, doneLabel: '已复制表格' });
      if (MH.toast) MH.toast(ok ? '已复制表格，可粘贴到电子表格' : '复制失败，请手动选择表格内容', { icon: ok ? 'check-circle' : 'alert-circle', tone: ok ? 'ok' : 'err' });
    });
  };
  MH.actions['expand-table'] = function (btn) {
    const table = btn.closest('.md-table')?.querySelector('table');
    if (!table) return;
    MH.modal({
      className: 'md-table-dialog', width: 1180, title: '表格预览',
      body: '<div class="md"></div>',
      foot: '<button type="button" class="btn btn-secondary" data-action="copy-table">' + icon('copy', 'ic-sm') + '复制表格</button>',
      onMount(dlg, close) {
        const copy = table.cloneNode(true);
        // Open files through the original message to preserve its project and scope.
        const links = table.querySelectorAll('[data-action="th-open-file"]');
        copy.querySelectorAll('[data-action="th-open-file"]').forEach((link, i) => {
          link.addEventListener('click', event => {
            event.stopPropagation();
            close();
            if (links[i].isConnected) links[i].click();
          });
        });
        dlg.querySelector('.md').appendChild(copy);
      },
    });
  };
  MH.actions['copy-code'] = function (btn) {
    const block = btn.closest('.code-block');
    const code = block && block.querySelector('pre code');
    if (!code) return;
    copyText(code.textContent).then((ok) => {
      if (typeof MH.flashCopied === 'function') {
        MH.flashCopied(btn, { ok, duration: 1600, labelSelector: '.code-copy-label' });
        return;
      }
      const label = btn.querySelector('.code-copy-label');
      clearTimeout(copyTimers.get(btn));
      btn.classList.toggle('is-done', ok);
      btn.classList.toggle('is-copied', ok);
      btn.classList.toggle('is-failed', !ok);
      if (label) label.textContent = ok ? '已复制' : '复制失败';
      btn.setAttribute('aria-label', ok ? '已复制' : '复制失败');
      copyTimers.set(btn, setTimeout(() => {
        btn.classList.remove('is-done', 'is-copied', 'is-failed');
        if (label) label.textContent = '复制';
        btn.setAttribute('aria-label', '复制代码');
      }, 1600));
    });
  };
})();
