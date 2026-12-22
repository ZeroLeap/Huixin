/* 彗心（Huixin）v05 · 三层可扩展智能交互界面引擎（Intelligent UI）
   跨所有 AI 引擎（Antigravity / Codex / Claude / Grok / Kimi / Gemini / Pi SDK）的声明式交互运行时：
   Layer 1 — 10+ 零 eval 原生交互组件：calculator / compare / form(decision) / steps(explorer) /
             checklist / metrics(kv) / table / timeline / quiz(flashcards) / board / callout
   Layer 2 — 递归自由组合容器：compose（stack / grid-2 / tabs，深度上限 4、节点上限 24，跨块状态聚合）
   Layer 3 — 开放插件注册 API（registerType / unregisterType / listTypes）+ 沙箱微应用桥接（window.HuixinUI）
   安全铁律：零 eval / new Function、原型属性隔离、所有回填动作严格要求 e.isTrusted === true */
(function () {
  const MH = (window.MH = window.MH || {});
  const esc = MH.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const icon = (name, cls) => (MH.icon ? MH.icon(name, cls) : '');

  const MAX_COMPOSE_DEPTH = 4;
  const MAX_COMPOSE_CHILDREN = 24;

  const BUILTIN_TYPES = {
    calculator: 'calculator',
    compare: 'compare',
    form: 'form',
    decision: 'form',
    steps: 'steps',
    explorer: 'steps',
    checklist: 'checklist',
    metrics: 'metrics',
    kv: 'metrics',
    table: 'table',
    datatable: 'table',
    grid: 'table',
    timeline: 'timeline',
    roadmap: 'timeline',
    itinerary: 'timeline',
    quiz: 'quiz',
    flashcard: 'quiz',
    flashcards: 'quiz',
    study: 'quiz',
    board: 'board',
    kanban: 'board',
    matrix: 'board',
    callout: 'callout',
    note: 'callout',
    summary: 'callout',
    compose: 'compose',
    dashboard: 'compose',
    layout: 'compose',
  };

  const TYPE_META = {
    calculator: { label: '交互计算器', icon: 'sliders' },
    compare: { label: '方案对比', icon: 'columns' },
    form: { label: '交互表单', icon: 'list' },
    steps: { label: '分步导览', icon: 'flow' },
    checklist: { label: '交互清单', icon: 'check-circle' },
    metrics: { label: '关键指标', icon: 'chart' },
    table: { label: '交互数据表', icon: 'database' },
    timeline: { label: '时间线', icon: 'calendar' },
    quiz: { label: '交互测验', icon: 'help-circle' },
    board: { label: '交互看板', icon: 'workbench' },
    callout: { label: '重点说明', icon: 'info' },
    compose: { label: '组合交互面板', icon: 'layers' },
  };

  // Layer 3: 插件自定义类型注册表
  const customTypes = new Map();
  const customAliases = new Map();

  // 克制低饱和暖色与中性编辑色板（无霓虹、无蓝紫渐变）
  const BREAKDOWN_PALETTE = ['#c9784e', '#648096', '#5f8570', '#b68f4c', '#8a8680', '#9e6d68'];

  const FORBIDDEN_IDENT = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

  /* ==================== 1. 零 eval 递归下降安全表达式求值器 ==================== */
  const MATH_FUNCS = Object.assign(Object.create(null), {
    min: (...a) => (a.length ? Math.min(...a) : NaN),
    max: (...a) => (a.length ? Math.max(...a) : NaN),
    round: (x, d) => {
      if (!Number.isFinite(x)) return NaN;
      if (d == null) return Math.round(x);
      const p = Math.pow(10, Math.max(0, Math.min(8, Math.trunc(d))));
      return Math.round(x * p) / p;
    },
    floor: (x) => Math.floor(x),
    ceil: (x) => Math.ceil(x),
    abs: (x) => Math.abs(x),
    pow: (a, b) => Math.pow(a, b),
    sqrt: (x) => (x < 0 ? NaN : Math.sqrt(x)),
    clamp: (x, lo, hi) => Math.min(hi, Math.max(lo, x)),
    if: (cond, a, b) => (cond ? a : b),
  });

  function tokenizeFormula(expr) {
    const s = String(expr == null ? '' : expr).trim();
    if (!s || s.length > 512) return null;
    const toks = [];
    let i = 0;
    const n = s.length;
    while (i < n) {
      const ch = s[i];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') { i++; continue; }
      if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < n && s[i + 1] >= '0' && s[i + 1] <= '9')) {
        const start = i;
        while (i < n && s[i] >= '0' && s[i] <= '9') i++;
        if (i < n && s[i] === '.') { i++; while (i < n && s[i] >= '0' && s[i] <= '9') i++; }
        if (i < n && (s[i] === 'e' || s[i] === 'E')) {
          i++;
          if (i < n && (s[i] === '+' || s[i] === '-')) i++;
          const expStart = i;
          while (i < n && s[i] >= '0' && s[i] <= '9') i++;
          if (i === expStart) return null;
        }
        const val = Number(s.slice(start, i));
        if (!Number.isFinite(val)) return null;
        toks.push({ t: 'num', v: val });
      } else if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_') {
        const start = i;
        while (i < n && ((s[i] >= 'A' && s[i] <= 'Z') || (s[i] >= 'a' && s[i] <= 'z') || (s[i] >= '0' && s[i] <= '9') || s[i] === '_')) i++;
        const id = s.slice(start, i);
        if (FORBIDDEN_IDENT.has(id)) return null;
        toks.push({ t: 'id', v: id });
      } else if (i + 1 < n && (s.slice(i, i + 2) === '>=' || s.slice(i, i + 2) === '<=' || s.slice(i, i + 2) === '==' || s.slice(i, i + 2) === '!=')) {
        toks.push({ t: 'op', v: s.slice(i, i + 2) });
        i += 2;
      } else if ('+-*/%^()?,:<>'.indexOf(ch) >= 0) {
        toks.push({ t: 'op', v: ch });
        i++;
      } else {
        return null;
      }
      if (toks.length > 200) return null;
    }
    return toks;
  }

  function evalFormula(expr, vars) {
    const toks = tokenizeFormula(expr);
    if (!toks || !toks.length) return NaN;
    const scope = vars && typeof vars === 'object' ? vars : Object.create(null);
    let pos = 0;
    let depth = 0;
    const MAX_DEPTH = 32;

    const peek = () => (pos < toks.length ? toks[pos] : null);
    const eat = () => toks[pos++];

    function parseTernary() {
      if (++depth > MAX_DEPTH) return NaN;
      let val = parseCompare();
      const tk = peek();
      if (tk && tk.t === 'op' && tk.v === '?') {
        eat();
        const yes = parseTernary();
        const col = peek();
        if (!col || col.t !== 'op' || col.v !== ':') { depth--; return NaN; }
        eat();
        const no = parseTernary();
        val = val ? yes : no;
      }
      depth--;
      return val;
    }

    function parseCompare() {
      let left = parseAddSub();
      while (peek() && peek().t === 'op' && (peek().v === '>' || peek().v === '<' || peek().v === '>=' || peek().v === '<=' || peek().v === '==' || peek().v === '!=')) {
        const op = eat().v;
        const right = parseAddSub();
        if (Number.isNaN(left) || Number.isNaN(right)) return NaN;
        if (op === '>') left = left > right ? 1 : 0;
        else if (op === '<') left = left < right ? 1 : 0;
        else if (op === '>=') left = left >= right ? 1 : 0;
        else if (op === '<=') left = left <= right ? 1 : 0;
        else if (op === '==') left = Math.abs(left - right) < 1e-12 ? 1 : 0;
        else left = Math.abs(left - right) >= 1e-12 ? 1 : 0;
      }
      return left;
    }

    function parseAddSub() {
      let left = parseMulDiv();
      while (peek() && peek().t === 'op' && (peek().v === '+' || peek().v === '-')) {
        const op = eat().v;
        const right = parseMulDiv();
        left = op === '+' ? left + right : left - right;
      }
      return left;
    }

    function parseMulDiv() {
      let left = parsePower();
      while (peek() && peek().t === 'op' && (peek().v === '*' || peek().v === '/' || peek().v === '%')) {
        const op = eat().v;
        const right = parsePower();
        if (op === '*') left = left * right;
        else if (op === '/') left = right === 0 ? NaN : left / right;
        else left = right === 0 ? NaN : left % right;
      }
      return left;
    }

    function parsePower() {
      const base = parseUnary();
      if (peek() && peek().t === 'op' && peek().v === '^') {
        eat();
        const exp = parsePower();
        return Math.pow(base, exp);
      }
      return base;
    }

    function parseUnary() {
      const tk = peek();
      if (tk && tk.t === 'op' && (tk.v === '+' || tk.v === '-')) {
        eat();
        const v = parseUnary();
        return tk.v === '-' ? -v : v;
      }
      return parsePrimary();
    }

    function parsePrimary() {
      const tk = peek();
      if (!tk) return NaN;
      if (tk.t === 'num') { eat(); return tk.v; }
      if (tk.t === 'op' && tk.v === '(') {
        eat();
        const v = parseTernary();
        const cl = peek();
        if (!cl || cl.t !== 'op' || cl.v !== ')') return NaN;
        eat();
        return v;
      }
      if (tk.t === 'id') {
        eat();
        const name = tk.v;
        if (peek() && peek().t === 'op' && peek().v === '(') {
          const fn = Object.prototype.hasOwnProperty.call(MATH_FUNCS, name) ? MATH_FUNCS[name] : null;
          if (!fn) return NaN;
          eat();
          const args = [];
          if (!(peek() && peek().t === 'op' && peek().v === ')')) {
            for (;;) {
              args.push(parseTernary());
              if (args.length > 16) return NaN;
              if (peek() && peek().t === 'op' && peek().v === ',') { eat(); continue; }
              break;
            }
          }
          const cl = peek();
          if (!cl || cl.t !== 'op' || cl.v !== ')') return NaN;
          eat();
          return fn(...args);
        }
        if (name === 'true') return 1;
        if (name === 'false') return 0;
        if (name === 'PI') return Math.PI;
        if (!Object.prototype.hasOwnProperty.call(scope, name)) return NaN;
        const raw = scope[name];
        if (typeof raw === 'boolean') return raw ? 1 : 0;
        const numVal = Number(raw);
        return Number.isFinite(numVal) ? numVal : NaN;
      }
      return NaN;
    }

    const result = parseTernary();
    if (pos !== toks.length) return NaN;
    return Number.isFinite(result) ? result : NaN;
  }

  /* ==================== 2. 模板插值与安全动作桥接 ==================== */
  function interpolateTemplate(template, stateMap) {
    const raw = String(template == null ? '' : template);
    const map = stateMap && typeof stateMap === 'object' ? stateMap : Object.create(null);
    return raw.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_, key) => {
      if (FORBIDDEN_IDENT.has(key) || !Object.prototype.hasOwnProperty.call(map, key)) return '';
      const val = map[key];
      if (val == null) return '';
      if (Array.isArray(val)) return val.join('、');
      return String(val);
    }).slice(0, 4000);
  }

  function findActiveComposer() {
    if (typeof document === 'undefined') return null;
    const sels = [
      '#view textarea.cmp-input',
      'textarea.cmp-input',
      '#view .th-composer textarea',
      '#view .cmp textarea',
      '.th-foot textarea',
    ];
    for (const sel of sels) {
      const ta = document.querySelector(sel);
      if (ta && ta.isConnected && !ta.disabled) return ta;
    }
    return null;
  }

  function fillComposer(text, opts) {
    const clean = String(text == null ? '' : text).trim().slice(0, 4000);
    if (!clean) return false;
    const o = opts || {};
    const ta = findActiveComposer();
    if (!ta) {
      if (typeof MH.toast === 'function') MH.toast('未找到当前输入框，请先打开一个对话', { icon: 'alert-circle' });
      return false;
    }
    ta.value = clean;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    if (typeof ta.focus === 'function') ta.focus({ preventScroll: false });
    if (typeof ta.setSelectionRange === 'function') {
      try { ta.setSelectionRange(clean.length, clean.length); } catch (_) {}
    }

    if (o.intent === 'send') {
      const root = ta.closest('.cmp, .th-composer, .th-foot, #view') || document;
      const sendBtn = root.querySelector('.cmp-send[data-cmp="send"]');
      if (sendBtn && !sendBtn.disabled) {
        sendBtn.click();
        return true;
      }
      if (typeof MH.toast === 'function') MH.toast('已填入输入框，确认后即可发送', { icon: 'check-circle' });
      return true;
    }
    if (typeof MH.toast === 'function') {
      const lbl = o.label ? '「' + str(o.label, 36) + '」' : '';
      const msg = o.source === 'widget'
        ? (lbl ? '已从微应用填入' + lbl : '已从微应用填入输入框')
        : '已将交互配置填入输入框';
      MH.toast(msg, { icon: 'check-circle' });
    }
    return true;
  }

  /* ==================== 3. 基础工具与 JSON 规范解析 ==================== */
  function str(v, maxLen) {
    return String(v == null ? '' : v).trim().slice(0, maxLen || 160);
  }
  function num(v, fb) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fb;
  }
  function safeColor(v, fallback) {
    const s = String(v == null ? '' : v).trim();
    return /^#[0-9a-f]{3,6}$/i.test(s) ? s : fallback;
  }
  function cssEsc(v) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(v));
    return String(v).replace(/[^A-Za-z0-9_-]/g, '\\$&');
  }

  function resolveKind(rawType) {
    const t = String(rawType || '').trim().toLowerCase();
    if (!t) return null;
    if (Object.prototype.hasOwnProperty.call(BUILTIN_TYPES, t)) return BUILTIN_TYPES[t];
    if (customTypes.has(t)) return t;
    if (customAliases.has(t)) return customAliases.get(t);
    return null;
  }

  function getTypeMeta(kind) {
    if (Object.prototype.hasOwnProperty.call(TYPE_META, kind)) return TYPE_META[kind];
    const custom = customTypes.get(kind);
    if (custom) return { label: custom.label, icon: custom.icon };
    return { label: '智能交互界面', icon: 'sliders' };
  }

  function parseActions(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (let i = 0; i < raw.length && out.length < 6; i++) {
      const a = raw[i];
      if (!a || typeof a !== 'object') continue;
      const label = str(a.label, 48);
      const template = String(a.template == null ? '' : a.template).trim().slice(0, 2000);
      if (!label || !template) continue;
      const style = a.style === 'secondary' || a.style === 'ghost'
        ? a.style
        : (a.primary === false ? 'secondary' : (out.length === 0 || a.primary === true ? 'primary' : 'secondary'));
      out.push({
        label,
        style,
        intent: a.intent === 'send' ? 'send' : 'fill',
        template,
      });
    }
    return out;
  }

  function parseSpecObject(obj, depth, budget) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (depth > MAX_COMPOSE_DEPTH) return null;
    if (budget && budget.used >= MAX_COMPOSE_CHILDREN) return null;

    const rawType = String(obj.type || '').trim().toLowerCase();
    const kind = resolveKind(rawType);
    if (!kind) return null;
    if (budget) budget.used += 1;

    const meta = getTypeMeta(kind);
    const id = obj.id ? str(obj.id, 40).replace(/[^A-Za-z0-9_-]/g, '_') : '';
    const base = {
      id: id && !FORBIDDEN_IDENT.has(id) ? id : '',
      kind,
      type: kind,
      rawType,
      title: str(obj.title, 100) || meta.label,
      tabLabel: str(obj.tabLabel || obj.title, 36) || meta.label,
      subtitle: str(obj.subtitle || obj.description, 220),
      badge: str(obj.badge || obj.tag, 32),
      actions: parseActions(obj.actions),
    };

    // Layer 3: 插件自定义类型解析
    if (customTypes.has(kind)) {
      const entry = customTypes.get(kind);
      try {
        const parsed = entry.parse(obj, getPluginHelpers());
        if (!parsed || typeof parsed !== 'object') return null;
        return { ...base, ...parsed, kind, type: kind };
      } catch (_) {
        return null;
      }
    }

    if (kind === 'calculator') {
      const rawInputs = Array.isArray(obj.inputs) ? obj.inputs : (Array.isArray(obj.controls) ? obj.controls : (Array.isArray(obj.sliders) ? obj.sliders : []));
      const rawOutputs = Array.isArray(obj.outputs) ? obj.outputs : (Array.isArray(obj.results) ? obj.results : []);
      const inputs = [];
      for (let i = 0; i < rawInputs.length && inputs.length < 16; i++) {
        const it = rawInputs[i];
        if (!it || typeof it !== 'object') continue;
        const cid = str(it.id || ('in_' + i), 40).replace(/[^A-Za-z0-9_]/g, '_');
        if (!cid || FORBIDDEN_IDENT.has(cid)) continue;
        const ctypeRaw = String(it.type || it.kind || 'slider').toLowerCase();
        const ctrlType = ctypeRaw === 'toggle' || ctypeRaw === 'switch' ? 'toggle'
          : (ctypeRaw === 'select' || ctypeRaw === 'segmented') && Array.isArray(it.options) ? 'select' : 'slider';
        const rawDef = it.default !== undefined ? it.default : it.value;
        if (ctrlType === 'toggle') {
          inputs.push({ id: cid, type: 'toggle', label: str(it.label, 64) || cid, default: Boolean(rawDef), note: str(it.note, 100) });
        } else if (ctrlType === 'select') {
          const opts = it.options.slice(0, 8).map((o, idx) => {
            if (typeof o === 'object' && o) {
              const keyVal = o.value != null ? String(o.value) : String(idx);
              const nVal = o.numValue != null ? num(o.numValue, idx) : num(o.value, idx);
              return { label: str(o.label, 36), value: keyVal, numValue: nVal };
            }
            return { label: String(o), value: String(o), numValue: num(o, idx) };
          }).filter((o) => o.label);
          if (!opts.length) continue;
          const matched = rawDef != null ? opts.find((o) => o.value === String(rawDef) || o.numValue === Number(rawDef)) : null;
          const defOpt = matched || opts[0];
          inputs.push({ id: cid, type: 'select', label: str(it.label, 64) || cid, options: opts, default: defOpt.value, defaultNum: defOpt.numValue });
        } else {
          const min = num(it.min, 0);
          const max = Math.max(min + 1e-6, num(it.max, min + 100));
          const step = Math.max(1e-6, num(it.step, (max - min) >= 100 ? 1 : (max - min) / 20));
          const defVal = Math.min(max, Math.max(min, num(rawDef, min)));
          inputs.push({ id: cid, type: 'slider', label: str(it.label, 64) || cid, min, max, step, default: defVal, unit: str(it.unit, 20), prefix: str(it.prefix, 12) });
        }
      }
      const outputs = [];
      for (let i = 0; i < rawOutputs.length && outputs.length < 12; i++) {
        const o = rawOutputs[i];
        if (!o || typeof o !== 'object' || typeof o.formula !== 'string' || !o.formula.trim()) continue;
        outputs.push({
          id: str(o.id || ('out_' + i), 40).replace(/[^A-Za-z0-9_]/g, '_'),
          label: str(o.label, 64) || ('结果 ' + (i + 1)),
          formula: o.formula.trim().slice(0, 512),
          format: ['currency', 'percent', 'number'].includes(String(o.format || '').toLowerCase()) ? String(o.format).toLowerCase() : 'number',
          unit: str(o.unit || o.suffix, 24),
          prefix: str(o.prefix, 12),
          decimals: Number.isInteger(o.decimals) ? Math.max(0, Math.min(6, o.decimals)) : null,
          highlight: Boolean(o.highlight),
          note: str(o.note, 120),
        });
      }
      if (!inputs.length || !outputs.length) return null;
      const presets = Array.isArray(obj.presets)
        ? obj.presets.slice(0, 6).filter((p) => p && typeof p === 'object' && p.label && p.values && typeof p.values === 'object')
          .map((p) => ({ label: str(p.label, 36), values: p.values }))
        : [];
      const breakdown = Array.isArray(obj.breakdown)
        ? obj.breakdown.slice(0, 6).filter((b) => b && typeof b === 'object' && b.label && typeof b.formula === 'string')
          .map((b, idx) => ({ label: str(b.label, 48), formula: b.formula.trim().slice(0, 512), color: safeColor(b.color, BREAKDOWN_PALETTE[idx % BREAKDOWN_PALETTE.length]) }))
        : [];
      return { ...base, inputs, outputs, presets, breakdown };
    }

    if (kind === 'compare') {
      const rawOpts = Array.isArray(obj.options) ? obj.options : [];
      const options = [];
      for (let i = 0; i < rawOpts.length && options.length < 6; i++) {
        const o = rawOpts[i];
        if (!o || typeof o !== 'object') continue;
        const name = str(o.name || o.title, 64);
        if (!name) continue;
        const specs = Array.isArray(o.specs)
          ? o.specs.slice(0, 10).filter((sp) => sp && typeof sp === 'object' && sp.label).map((sp) => ({ label: str(sp.label, 48), value: str(sp.value, 96) }))
          : [];
        const pros = Array.isArray(o.pros) ? o.pros.slice(0, 6).map((x) => str(x, 120)).filter(Boolean) : [];
        const cons = Array.isArray(o.cons) ? o.cons.slice(0, 6).map((x) => str(x, 120)).filter(Boolean) : [];
        options.push({
          id: str(o.id || ('opt_' + (i + 1)), 48),
          name,
          badge: str(o.badge || o.tag, 28),
          recommended: Boolean(o.recommended),
          price: str(o.price, 40),
          summary: str(o.summary, 180),
          specs,
          pros,
          cons,
        });
      }
      if (options.length < 2) return null;
      return { ...base, selected: str(obj.selected, 48), options };
    }

    if (kind === 'form') {
      const rawFields = Array.isArray(obj.fields) ? obj.fields : [];
      const fields = [];
      for (let i = 0; i < rawFields.length && fields.length < 16; i++) {
        const f = rawFields[i];
        if (!f || typeof f !== 'object') continue;
        const fid = str(f.id || ('f_' + i), 40).replace(/[^A-Za-z0-9_]/g, '_');
        if (!fid || FORBIDDEN_IDENT.has(fid)) continue;
        const ftypeRaw = String(f.type || f.kind || 'radio').toLowerCase();
        const ft = ['radio', 'chips', 'multiselect', 'toggle', 'slider', 'select', 'text'].includes(ftypeRaw) ? ftypeRaw : 'radio';
        const label = str(f.label, 72) || fid;
        const opts = Array.isArray(f.options)
          ? f.options.slice(0, 12).map((o) => (typeof o === 'object' && o ? { value: str(o.value ?? o.label, 64), label: str(o.label ?? o.value, 64), desc: str(o.desc, 120) } : { value: str(o, 64), label: str(o, 64), desc: '' })).filter((o) => o.label)
          : [];
        fields.push({
          id: fid,
          type: ft === 'multiselect' ? 'chips' : ft,
          label,
          desc: str(f.desc, 140),
          options: opts,
          default: f.default !== undefined ? f.default : f.value,
          min: num(f.min, 0),
          max: num(f.max, 100),
          step: Math.max(1e-6, num(f.step, 1)),
          unit: str(f.unit, 20),
          placeholder: str(f.placeholder, 80),
        });
      }
      if (!fields.length) return null;
      return { ...base, fields };
    }

    if (kind === 'steps') {
      const rawItems = Array.isArray(obj.items) ? obj.items : (Array.isArray(obj.steps) ? obj.steps : []);
      const items = [];
      for (let i = 0; i < rawItems.length && items.length < 12; i++) {
        const it = rawItems[i];
        if (!it || typeof it !== 'object') continue;
        const title = str(it.title, 80);
        if (!title) continue;
        const metrics = Array.isArray(it.metrics)
          ? it.metrics.slice(0, 6).filter((m) => m && typeof m === 'object' && m.label).map((m) => ({ label: str(m.label, 40), value: str(m.value, 60) }))
          : [];
        items.push({
          id: str(it.id || ('step_' + (i + 1)), 48),
          title,
          tag: str(it.tag, 28),
          summary: str(it.summary, 180),
          detail: str(it.detail, 800),
          metrics,
          code: typeof it.code === 'string' ? it.code.slice(0, 2000) : '',
          lang: str(it.lang, 20),
        });
      }
      if (!items.length) return null;
      const startIdx = Math.max(0, Math.min(items.length - 1, Math.trunc(num(obj.current, 0))));
      return { ...base, current: startIdx, items };
    }

    if (kind === 'checklist') {
      const rawItems = Array.isArray(obj.items) ? obj.items : [];
      const items = [];
      for (let i = 0; i < rawItems.length && items.length < 24; i++) {
        const it = rawItems[i];
        if (!it || typeof it !== 'object') continue;
        const label = str(it.label || it.title, 120);
        if (!label) continue;
        const pRaw = String(it.priority || '').trim().toLowerCase();
        const prio = pRaw === 'high' || pRaw === 'p0' ? 'high'
          : pRaw === 'medium' || pRaw === 'p1' ? 'medium'
          : pRaw === 'low' || pRaw === 'p2' ? 'low' : '';
        items.push({
          id: str(it.id || ('chk_' + (i + 1)), 48),
          label,
          detail: str(it.detail, 200),
          checked: Boolean(it.checked),
          priority: prio,
          priorityText: str(it.priority, 16),
        });
      }
      if (!items.length) return null;
      return { ...base, items };
    }

    if (kind === 'metrics') {
      const normItems = (arr) => (Array.isArray(arr) ? arr.slice(0, 12).filter((m) => m && typeof m === 'object' && m.label).map((m) => ({
        label: str(m.label, 56),
        value: str(m.value, 64) + (m.unit ? ' ' + str(m.unit, 20) : ''),
        delta: str(m.delta, 36),
        tone: ['ok', 'up', 'err', 'down', 'warn'].includes(String(m.tone || '').toLowerCase()) ? String(m.tone).toLowerCase() : '',
        note: str(m.note, 100),
      })) : []);
      const rawTabs = Array.isArray(obj.tabs) ? obj.tabs : [];
      const tabs = [];
      for (let i = 0; i < rawTabs.length && tabs.length < 6; i++) {
        const tb = rawTabs[i];
        if (!tb || typeof tb !== 'object' || !tb.label) continue;
        const its = normItems(tb.items);
        if (!its.length) continue;
        tabs.push({ id: str(tb.id || ('tab_' + (i + 1)), 40), label: str(tb.label, 36), items: its, note: str(tb.note, 180) });
      }
      const flat = normItems(obj.items);
      if (!tabs.length && !flat.length) return null;
      return { ...base, tabs, items: flat, note: str(obj.note, 180) };
    }

    if (kind === 'table') {
      const rawCols = Array.isArray(obj.columns) ? obj.columns : [];
      const rawRows = Array.isArray(obj.rows) ? obj.rows : [];
      if (!rawCols.length || !rawRows.length) return null;
      const columns = [];
      for (let i = 0; i < rawCols.length && columns.length < 10; i++) {
        const c = rawCols[i];
        if (typeof c === 'string') {
          const lbl = str(c, 48);
          if (!lbl) continue;
          columns.push({ id: 'c_' + i, label: lbl, align: 'left', numeric: false, badge: false });
        } else if (c && typeof c === 'object') {
          const cid = str(c.id || c.key || ('c_' + i), 40);
          const lbl = str(c.label || c.title || cid, 48);
          if (!lbl) continue;
          columns.push({
            id: cid,
            label: lbl,
            align: c.align === 'right' || c.align === 'center' ? c.align : (c.numeric ? 'right' : 'left'),
            numeric: Boolean(c.numeric),
            badge: Boolean(c.badge),
          });
        }
      }
      if (!columns.length) return null;
      const rows = [];
      for (let i = 0; i < rawRows.length && rows.length < 120; i++) {
        const r = rawRows[i];
        if (!r || typeof r !== 'object') continue;
        const cells = Object.create(null);
        if (Array.isArray(r)) {
          columns.forEach((col, ci) => { cells[col.id] = str(r[ci], 140); });
          rows.push({ id: 'row_' + (i + 1), cells, category: '' });
        } else {
          columns.forEach((col) => {
            const v = Object.prototype.hasOwnProperty.call(r, col.id) ? r[col.id] : '';
            cells[col.id] = str(v, 140);
          });
          const catCol = str(obj.filterColumn, 40);
          const catVal = catCol && Object.prototype.hasOwnProperty.call(r, catCol) ? str(r[catCol], 36) : str(r._category || r.category, 36);
          rows.push({
            id: str(r.id || ('row_' + (i + 1)), 48),
            cells,
            category: catVal,
            selected: Boolean(r.selected),
          });
        }
      }
      if (!rows.length) return null;
      let filters = [];
      if (Array.isArray(obj.filters) && obj.filters.length) {
        filters = obj.filters.slice(0, 8).map((f) => str(f, 32)).filter(Boolean);
      } else {
        const uniq = [];
        rows.forEach((r) => { if (r.category && !uniq.includes(r.category)) uniq.push(r.category); });
        if (uniq.length >= 2 && uniq.length <= 8) filters = uniq;
      }
      return {
        ...base,
        columns,
        rows,
        filters,
        filterColumn: str(obj.filterColumn, 40),
        searchable: obj.searchable !== false && (obj.searchable === true || rows.length >= 3),
        searchPlaceholder: str(obj.searchPlaceholder, 48) || '筛选表格内容…',
        selectable: obj.selectable !== undefined ? Boolean(obj.selectable) : base.actions.length > 0,
      };
    }

    if (kind === 'timeline') {
      const rawItems = Array.isArray(obj.items) ? obj.items : (Array.isArray(obj.nodes) ? obj.nodes : (Array.isArray(obj.milestones) ? obj.milestones : []));
      const items = [];
      for (let i = 0; i < rawItems.length && items.length < 24; i++) {
        const it = rawItems[i];
        if (!it || typeof it !== 'object') continue;
        const title = str(it.title || it.label, 96);
        if (!title) continue;
        const stRaw = String(it.status || 'pending').trim().toLowerCase();
        const status = stRaw === 'done' || stRaw === 'completed' ? 'done'
          : stRaw === 'active' || stRaw === 'running' || stRaw === 'in_progress' || stRaw === 'current' ? 'active'
          : stRaw === 'blocked' || stRaw === 'risk' ? 'blocked' : 'pending';
        const tags = Array.isArray(it.tags) ? it.tags.slice(0, 5).map((t) => str(t, 28)).filter(Boolean) : [];
        items.push({
          id: str(it.id || ('tl_' + (i + 1)), 48),
          time: str(it.time || it.date || it.phase, 40),
          title,
          status,
          badge: str(it.badge, 28),
          summary: str(it.summary, 200),
          detail: str(it.detail, 800),
          tags,
          expanded: Boolean(it.expanded),
        });
      }
      if (!items.length) return null;
      return { ...base, filterable: obj.filterable !== false, items };
    }

    if (kind === 'quiz') {
      const rawQ = Array.isArray(obj.questions) ? obj.questions : [];
      const rawC = Array.isArray(obj.cards) ? obj.cards : [];
      const questions = [];
      for (let i = 0; i < rawQ.length && questions.length < 15; i++) {
        const q = rawQ[i];
        if (!q || typeof q !== 'object') continue;
        const prompt = str(q.prompt || q.question || q.title, 240);
        if (!prompt || !Array.isArray(q.options) || q.options.length < 2) continue;
        const options = q.options.slice(0, 6).map((o, oi) => (typeof o === 'object' && o
          ? { id: str(o.id || String(oi), 24), label: str(o.label || o.text, 140) }
          : { id: String(oi), label: str(o, 140) })).filter((o) => o.label);
        if (options.length < 2) continue;
        let answerIdx = 0;
        if (typeof q.answer === 'number' && Number.isInteger(q.answer) && q.answer >= 0 && q.answer < options.length) {
          answerIdx = q.answer;
        } else if (typeof q.answer === 'string') {
          const byId = options.findIndex((o) => o.id === q.answer || o.label === q.answer);
          answerIdx = byId >= 0 ? byId : Math.max(0, Math.min(options.length - 1, Math.trunc(num(q.answer, 0))));
        }
        questions.push({
          id: str(q.id || ('q_' + (i + 1)), 40),
          prompt,
          options,
          answerIdx,
          explanation: str(q.explanation || q.detail, 400),
          tag: str(q.tag, 28),
        });
      }
      const cards = [];
      for (let i = 0; i < rawC.length && cards.length < 24; i++) {
        const c = rawC[i];
        if (!c || typeof c !== 'object') continue;
        const front = str(c.front || c.question || c.prompt, 240);
        const back = str(c.back || c.answer || c.explanation, 500);
        if (!front || !back) continue;
        cards.push({
          id: str(c.id || ('fc_' + (i + 1)), 40),
          front,
          back,
          hint: str(c.hint, 140),
          tag: str(c.tag, 28),
        });
      }
      if (!questions.length && !cards.length) return null;
      const mode = obj.mode === 'flashcard' || obj.mode === 'flashcards' || rawType === 'flashcard' || rawType === 'flashcards'
        ? (cards.length ? 'flashcard' : 'quiz')
        : (questions.length ? 'quiz' : 'flashcard');
      return { ...base, mode, questions, cards };
    }

    if (kind === 'board') {
      const rawCols = Array.isArray(obj.columns) ? obj.columns : [];
      const columns = [];
      let totalItems = 0;
      for (let i = 0; i < rawCols.length && columns.length < 5; i++) {
        const c = rawCols[i];
        if (!c || typeof c !== 'object') continue;
        const cid = str(c.id || ('col_' + (i + 1)), 40).replace(/[^A-Za-z0-9_-]/g, '_');
        const title = str(c.title || c.label || cid, 48);
        if (!title) continue;
        const rawIts = Array.isArray(c.items) ? c.items : [];
        const items = [];
        for (let j = 0; j < rawIts.length && totalItems < 40; j++) {
          const it = rawIts[j];
          if (!it || typeof it !== 'object') continue;
          const itTitle = str(it.title || it.label, 96);
          if (!itTitle) continue;
          totalItems += 1;
          items.push({
            id: str(it.id || ('card_' + i + '_' + j), 48),
            title: itTitle,
            tag: str(it.tag || it.priority, 28),
            detail: str(it.detail || it.summary, 180),
          });
        }
        columns.push({
          id: cid,
          title,
          limit: Number.isInteger(c.limit) && c.limit > 0 ? c.limit : 0,
          items,
        });
      }
      if (columns.length < 2) return null;
      return { ...base, columns };
    }

    if (kind === 'callout') {
      const text = str(obj.text || obj.body || obj.content, 800);
      if (!text) return null;
      const tone = ['ok', 'warn', 'info'].includes(String(obj.tone || '').toLowerCase()) ? String(obj.tone).toLowerCase() : 'info';
      return { ...base, text, tone };
    }

    if (kind === 'compose') {
      if (depth >= MAX_COMPOSE_DEPTH) return null;
      const rawChildren = Array.isArray(obj.children) ? obj.children : (Array.isArray(obj.blocks) ? obj.blocks : []);
      if (!rawChildren.length) return null;
      const layout = ['stack', 'grid-2', 'tabs'].includes(String(obj.layout || '').toLowerCase()) ? String(obj.layout).toLowerCase() : 'stack';
      const children = [];
      for (let i = 0; i < rawChildren.length && children.length < MAX_COMPOSE_CHILDREN; i++) {
        if (budget && budget.used >= MAX_COMPOSE_CHILDREN) break;
        const child = parseSpecObject(rawChildren[i], depth + 1, budget);
        if (child) children.push(child);
      }
      if (!children.length) return null;
      const initState = Object.create(null);
      if (obj.state && typeof obj.state === 'object' && !Array.isArray(obj.state)) {
        Object.keys(obj.state).slice(0, 32).forEach((k) => {
          if (!FORBIDDEN_IDENT.has(k)) initState[k] = obj.state[k];
        });
      }
      return { ...base, layout, children, state: initState, depth };
    }

    return null;
  }

  function parseSpec(raw) {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return parseSpecObject(raw, 0, { used: 0 });
    }
    const s = String(raw == null ? '' : raw).trim();
    if (!s || s[0] !== '{' || s.length > 96000) return null;
    let obj;
    try { obj = JSON.parse(s); } catch (_) { return null; }
    return parseSpecObject(obj, 0, { used: 0 });
  }

  /* ==================== 4. 数值格式化与通用动作栏 ==================== */
  function fmtNumber(val, decimals) {
    if (!Number.isFinite(val)) return '—';
    const d = decimals != null ? decimals : (Math.abs(val) >= 1000 ? 0 : (Math.abs(val % 1) < 1e-6 ? 0 : 2));
    try {
      return val.toLocaleString('zh-CN', { minimumFractionDigits: d, maximumFractionDigits: d });
    } catch (_) {
      return val.toFixed(d);
    }
  }

  function formatOutputValue(val, opts) {
    if (!Number.isFinite(val)) return '—';
    const o = opts || {};
    const dec = o.decimals != null ? o.decimals : (o.format === 'currency' && Math.abs(val % 1) >= 1e-6 ? 1 : null);
    const body = fmtNumber(val, dec);
    const prefix = o.prefix || (o.format === 'currency' ? '¥' : '');
    const unit = o.unit || o.suffix || (o.format === 'percent' ? '%' : '');
    const sep = unit && !unit.startsWith(' ') && unit !== '%' ? ' ' : '';
    return (prefix + body + sep + unit).trim();
  }

  function fmtSliderVal(val, step) {
    if (!Number.isFinite(val)) return '0';
    const s = String(step || 1);
    const dec = s.indexOf('.') >= 0 ? Math.min(4, s.length - s.indexOf('.') - 1) : 0;
    return fmtNumber(val, dec);
  }

  function buildActionsBar(actions) {
    if (!actions || !actions.length) return '';
    return '<div class="hui-actions">' + actions.map((a, idx) =>
      '<button type="button" class="btn btn-' + esc(a.style) + ' btn-sm hui-act-btn" data-hui-act="' + idx + '">' +
        icon(a.intent === 'send' ? 'send' : 'arrow-right', 'ic-xs') +
        '<span>' + esc(a.label) + '</span></button>'
    ).join('') + '</div>';
  }

  function bindActionButtons(root, actions, getStateMap) {
    if (!actions || !actions.length) return;
    // 只绑定直属于当前块底部的动作栏（避免 compose 容器误绑子块按钮）
    const bar = root.querySelector(':scope > .hui-body > .hui-actions') || root.querySelector('.hui-actions');
    if (!bar) return;
    bar.querySelectorAll('[data-hui-act]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        if (!e.isTrusted) return;
        const idx = Number(btn.getAttribute('data-hui-act'));
        const act = actions[idx];
        if (!act) return;
        const text = interpolateTemplate(act.template, getStateMap());
        fillComposer(text, { intent: act.intent, source: 'declarative' });
      });
    });
  }

  /* ==================== 5. Layer 1 原生交互组件挂载器（均返回 { getState }） ==================== */
  function mountCalculator(host, spec) {
    const vars = Object.create(null);
    const selectStr = Object.create(null);
    spec.inputs.forEach((inp) => {
      if (inp.type === 'toggle') vars[inp.id] = inp.default ? 1 : 0;
      else if (inp.type === 'select') {
        selectStr[inp.id] = inp.default;
        vars[inp.id] = inp.defaultNum;
      } else {
        vars[inp.id] = inp.default;
      }
    });

    const uid = 'h' + Math.random().toString(36).slice(2, 7);
    const presetsHtml = spec.presets.length
      ? '<div class="hui-presets">' + spec.presets.map((p, idx) =>
          '<button type="button" class="hui-preset-btn" data-hui-preset="' + idx + '">' + esc(p.label) + '</button>'
        ).join('') + '</div>'
      : '';

    const controlsHtml = spec.inputs.map((inp) => {
      if (inp.type === 'toggle') {
        const checked = !!vars[inp.id];
        return '<div class="hui-ctrl is-toggle">' +
          '<div class="hui-ctrl-main"><span class="hui-ctrl-lbl">' + esc(inp.label) + '</span>' +
          (inp.note ? '<span class="hui-ctrl-note">' + esc(inp.note) + '</span>' : '') + '</div>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + checked + '" data-hui-toggle="' + esc(inp.id) + '" aria-label="' + esc(inp.label) + '"></button>' +
        '</div>';
      }
      if (inp.type === 'select') {
        return '<div class="hui-ctrl is-select">' +
          '<span class="hui-ctrl-lbl">' + esc(inp.label) + '</span>' +
          '<div class="hui-seg-group" role="group" aria-label="' + esc(inp.label) + '">' +
          inp.options.map((opt) =>
            '<button type="button" class="hui-seg-btn' + (selectStr[inp.id] === opt.value ? ' is-on' : '') + '" data-hui-select="' + esc(inp.id) + '" data-hui-val="' + esc(opt.value) + '" data-hui-num="' + opt.numValue + '">' + esc(opt.label) + '</button>'
          ).join('') + '</div></div>';
      }
      const pct = ((vars[inp.id] - inp.min) / (inp.max - inp.min)) * 100;
      const inputId = 'hui-sl-' + uid + '-' + inp.id;
      return '<div class="hui-ctrl is-slider">' +
        '<div class="hui-ctrl-head"><label class="hui-ctrl-lbl" for="' + esc(inputId) + '">' + esc(inp.label) + '</label>' +
        '<span class="hui-ctrl-val tnum" data-hui-val-for="' + esc(inp.id) + '">' + esc(inp.prefix + fmtSliderVal(vars[inp.id], inp.step) + (inp.unit ? ' ' + inp.unit : '')) + '</span></div>' +
        '<input id="' + esc(inputId) + '" class="hui-range" type="range" min="' + inp.min + '" max="' + inp.max + '" step="' + inp.step + '" value="' + vars[inp.id] + '" data-hui-slider="' + esc(inp.id) + '" style="--hui-pct:' + pct.toFixed(1) + '%">' +
      '</div>';
    }).join('');

    const outputsHtml = '<div class="hui-outputs">' + spec.outputs.map((o) =>
      '<div class="hui-out-card' + (o.highlight ? ' is-highlight' : '') + '" data-hui-out="' + esc(o.id) + '">' +
        '<div class="hui-out-lbl">' + esc(o.label) + '</div>' +
        '<div class="hui-out-val tnum" data-hui-out-val>—</div>' +
        (o.note ? '<div class="hui-out-note">' + esc(o.note) + '</div>' : '') +
      '</div>'
    ).join('') + '</div>';

    const breakdownHtml = spec.breakdown.length
      ? '<div class="hui-breakdown"><div class="hui-bd-bar" data-hui-bd-bar></div><div class="hui-bd-legend" data-hui-bd-legend></div></div>'
      : '';

    host.innerHTML =
      '<div class="hui-body hui-calc">' +
        presetsHtml +
        '<div class="hui-calc-grid">' +
          '<div class="hui-calc-inputs">' + controlsHtml + '</div>' +
          '<div class="hui-calc-results">' + outputsHtml + breakdownHtml + '</div>' +
        '</div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const computedMap = Object.create(null);

    function recompute() {
      const env = Object.assign(Object.create(null), vars);
      spec.outputs.forEach((o) => {
        const val = evalFormula(o.formula, env);
        env[o.id] = val;
        const formatted = formatOutputValue(val, o);
        computedMap[o.id] = formatted;
        const el = host.querySelector('[data-hui-out="' + cssEsc(o.id) + '"] [data-hui-out-val]');
        if (el) el.textContent = formatted;
      });
      if (spec.breakdown.length) {
        const vals = spec.breakdown.map((b) => Math.max(0, evalFormula(b.formula, env) || 0));
        const sum = vals.reduce((a, b) => a + b, 0);
        const barEl = host.querySelector('[data-hui-bd-bar]');
        const legEl = host.querySelector('[data-hui-bd-legend]');
        if (barEl && legEl) {
          barEl.innerHTML = spec.breakdown.map((b, i) => {
            const pct = sum > 0 ? Math.max(2, (vals[i] / sum) * 100) : (100 / spec.breakdown.length);
            return '<span class="hui-bd-seg" style="flex-grow:' + pct.toFixed(2) + ';background:' + b.color + '" title="' + esc(b.label + ': ' + fmtNumber(vals[i])) + '"></span>';
          }).join('');
          legEl.innerHTML = spec.breakdown.map((b, i) => {
            const pctStr = sum > 0 ? Math.round((vals[i] / sum) * 100) + '%' : '0%';
            return '<span class="hui-bd-item"><i class="hui-bd-dot" style="background:' + b.color + '"></i><span>' + esc(b.label) + '</span><b class="tnum">' + esc(pctStr) + '</b></span>';
          }).join('');
        }
      }
    }

    function syncInputDom() {
      spec.inputs.forEach((inp) => {
        if (inp.type === 'slider') {
          const sl = host.querySelector('[data-hui-slider="' + cssEsc(inp.id) + '"]');
          const lb = host.querySelector('[data-hui-val-for="' + cssEsc(inp.id) + '"]');
          const v = vars[inp.id];
          const pct = ((v - inp.min) / (inp.max - inp.min)) * 100;
          if (sl) { sl.value = String(v); sl.style.setProperty('--hui-pct', pct.toFixed(1) + '%'); }
          if (lb) lb.textContent = inp.prefix + fmtSliderVal(v, inp.step) + (inp.unit ? ' ' + inp.unit : '');
        } else if (inp.type === 'toggle') {
          const sw = host.querySelector('[data-hui-toggle="' + cssEsc(inp.id) + '"]');
          if (sw) sw.setAttribute('aria-checked', String(!!vars[inp.id]));
        } else if (inp.type === 'select') {
          host.querySelectorAll('[data-hui-select="' + cssEsc(inp.id) + '"]').forEach((b) => {
            b.classList.toggle('is-on', b.dataset.huiVal === selectStr[inp.id]);
          });
        }
      });
      recompute();
    }

    host.querySelectorAll('[data-hui-slider]').forEach((sl) => {
      sl.addEventListener('input', () => {
        vars[sl.dataset.huiSlider] = Number(sl.value);
        syncInputDom();
      });
    });
    host.querySelectorAll('[data-hui-toggle]').forEach((sw) => {
      sw.addEventListener('click', () => {
        const id = sw.dataset.huiToggle;
        vars[id] = vars[id] ? 0 : 1;
        syncInputDom();
      });
    });
    host.querySelectorAll('[data-hui-select]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.huiSelect;
        selectStr[id] = btn.dataset.huiVal;
        vars[id] = Number(btn.dataset.huiNum);
        syncInputDom();
      });
    });
    host.querySelectorAll('[data-hui-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = spec.presets[Number(btn.dataset.huiPreset)];
        if (!p || !p.values) return;
        spec.inputs.forEach((inp) => {
          if (!Object.prototype.hasOwnProperty.call(p.values, inp.id)) return;
          const pv = p.values[inp.id];
          if (inp.type === 'toggle') vars[inp.id] = pv ? 1 : 0;
          else if (inp.type === 'slider') vars[inp.id] = Math.min(inp.max, Math.max(inp.min, num(pv, vars[inp.id])));
          else if (inp.type === 'select') {
            const matched = inp.options.find((o) => o.value === String(pv) || o.numValue === Number(pv));
            if (matched) { selectStr[inp.id] = matched.value; vars[inp.id] = matched.numValue; }
          }
        });
        host.querySelectorAll('[data-hui-preset]').forEach((x) => x.classList.toggle('is-active', x === btn));
        syncInputDom();
      });
    });

    recompute();
    const getState = () => {
      const out = Object.assign(Object.create(null), computedMap);
      spec.inputs.forEach((inp) => {
        if (inp.type === 'toggle') out[inp.id] = vars[inp.id] ? '是' : '否';
        else if (inp.type === 'select') out[inp.id] = selectStr[inp.id];
        else out[inp.id] = String(vars[inp.id]);
      });
      return out;
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  function mountCompare(host, spec) {
    let activeIdx = spec.selected ? spec.options.findIndex((o) => o.id === spec.selected) : -1;
    if (activeIdx < 0) activeIdx = spec.options.findIndex((o) => o.recommended);
    if (activeIdx < 0) activeIdx = 0;

    host.innerHTML =
      '<div class="hui-body hui-compare">' +
        '<div class="hui-cmp-grid" role="radiogroup" aria-label="' + esc(spec.title) + '">' +
        spec.options.map((o, idx) =>
          '<button type="button" class="hui-cmp-card' + (idx === activeIdx ? ' is-selected' : '') + '" data-hui-cmp="' + idx + '" data-hui-opt="' + esc(o.id) + '" role="radio" aria-checked="' + (idx === activeIdx) + '">' +
            '<div class="hui-cmp-top">' +
              '<div class="hui-cmp-title-wrap">' +
                '<span class="hui-cmp-name">' + esc(o.name) + '</span>' +
                (o.badge ? '<span class="hui-chip' + (o.recommended ? ' is-accent' : '') + '">' + esc(o.badge) + '</span>' : (o.recommended ? '<span class="hui-chip is-accent">推荐</span>' : '')) +
              '</div>' +
              '<span class="hui-cmp-check" aria-hidden="true">' + icon('check', 'ic-xs') + '</span>' +
            '</div>' +
            (o.price ? '<div class="hui-cmp-price tnum">' + esc(o.price) + '</div>' : '') +
            (o.summary ? '<div class="hui-cmp-sum">' + esc(o.summary) + '</div>' : '') +
            (o.specs.length ? '<dl class="hui-cmp-specs">' + o.specs.map((sp) => '<div class="hui-cmp-spec"><dt>' + esc(sp.label) + '</dt><dd class="tnum">' + esc(sp.value) + '</dd></div>').join('') + '</dl>' : '') +
            (o.pros.length ? '<ul class="hui-cmp-list is-pro">' + o.pros.map((p) => '<li>' + icon('check', 'ic-xs') + '<span>' + esc(p) + '</span></li>').join('') + '</ul>' : '') +
            (o.cons.length ? '<ul class="hui-cmp-list is-con">' + o.cons.map((c) => '<li>' + icon('x', 'ic-xs') + '<span>' + esc(c) + '</span></li>').join('') + '</ul>' : '') +
          '</button>'
        ).join('') +
        '</div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    host.querySelectorAll('[data-hui-cmp]').forEach((card) => {
      card.addEventListener('click', () => {
        activeIdx = Number(card.dataset.huiCmp);
        host.querySelectorAll('[data-hui-cmp]').forEach((el, i) => {
          const on = i === activeIdx;
          el.classList.toggle('is-selected', on);
          el.setAttribute('aria-checked', String(on));
        });
      });
    });

    const getState = () => {
      const sel = spec.options[activeIdx] || spec.options[0];
      return {
        selected: sel.id,
        selectedId: sel.id,
        selectedName: sel.name,
        selectedPrice: sel.price || '',
      };
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  function mountForm(host, spec) {
    const state = Object.create(null);
    spec.fields.forEach((f) => {
      if (f.type === 'chips') state[f.id] = Array.isArray(f.default) ? f.default.map(String) : [];
      else if (f.type === 'toggle') state[f.id] = Boolean(f.default);
      else if (f.type === 'slider') state[f.id] = Math.min(f.max, Math.max(f.min, num(f.default, f.min)));
      else if (f.type === 'radio' || f.type === 'select') state[f.id] = f.default != null ? String(f.default) : (f.options[0] ? f.options[0].value : '');
      else state[f.id] = f.default != null ? String(f.default) : '';
    });

    const fieldsHtml = spec.fields.map((f) => {
      if (f.type === 'radio') {
        return '<div class="hui-field"><div class="hui-field-lbl">' + esc(f.label) + '</div>' +
          (f.desc ? '<div class="hui-field-desc">' + esc(f.desc) + '</div>' : '') +
          '<div class="hui-radio-grid" role="radiogroup">' +
          f.options.map((o) => {
            const on = state[f.id] === o.value;
            return '<button type="button" class="hui-radio-card' + (on ? ' is-on' : '') + '" data-hui-radio="' + esc(f.id) + '" data-hui-val="' + esc(o.value) + '" role="radio" aria-checked="' + on + '">' +
              '<span class="hui-radio-name">' + esc(o.label) + '</span>' +
              (o.desc ? '<span class="hui-radio-desc">' + esc(o.desc) + '</span>' : '') +
            '</button>';
          }).join('') + '</div></div>';
      }
      if (f.type === 'chips') {
        return '<div class="hui-field"><div class="hui-field-lbl">' + esc(f.label) + '</div>' +
          '<div class="hui-chips-wrap">' +
          f.options.map((o) => {
            const on = state[f.id].includes(o.value);
            return '<button type="button" class="hui-chip-btn' + (on ? ' is-on' : '') + '" data-hui-chip="' + esc(f.id) + '" data-hui-val="' + esc(o.value) + '" aria-pressed="' + on + '">' + esc(o.label) + '</button>';
          }).join('') + '</div></div>';
      }
      if (f.type === 'toggle') {
        return '<div class="hui-field is-row"><div class="hui-ctrl-main"><span class="hui-field-lbl">' + esc(f.label) + '</span>' +
          (f.desc ? '<span class="hui-field-desc">' + esc(f.desc) + '</span>' : '') + '</div>' +
          '<button type="button" class="switch" role="switch" aria-checked="' + state[f.id] + '" data-hui-ftoggle="' + esc(f.id) + '" aria-label="' + esc(f.label) + '"></button></div>';
      }
      if (f.type === 'slider') {
        const pct = ((state[f.id] - f.min) / Math.max(1e-6, f.max - f.min)) * 100;
        return '<div class="hui-field"><div class="hui-ctrl-head"><span class="hui-field-lbl">' + esc(f.label) + '</span>' +
          '<span class="hui-ctrl-val tnum" data-hui-fval="' + esc(f.id) + '">' + esc(fmtSliderVal(state[f.id], f.step) + (f.unit ? ' ' + f.unit : '')) + '</span></div>' +
          '<input class="hui-range" type="range" min="' + f.min + '" max="' + f.max + '" step="' + f.step + '" value="' + state[f.id] + '" data-hui-fslider="' + esc(f.id) + '" style="--hui-pct:' + pct.toFixed(1) + '%"></div>';
      }
      if (f.type === 'select') {
        return '<div class="hui-field"><label class="hui-field-lbl">' + esc(f.label) + '</label>' +
          '<select class="select" data-hui-fselect="' + esc(f.id) + '">' +
          f.options.map((o) => '<option value="' + esc(o.value) + '"' + (state[f.id] === o.value ? ' selected' : '') + '>' + esc(o.label) + '</option>').join('') +
          '</select></div>';
      }
      return '<div class="hui-field"><label class="hui-field-lbl">' + esc(f.label) + '</label>' +
        '<input class="input" type="text" data-hui-ftext="' + esc(f.id) + '" value="' + esc(state[f.id]) + '" placeholder="' + esc(f.placeholder || '') + '"></div>';
    }).join('');

    host.innerHTML = '<div class="hui-body hui-form">' + fieldsHtml + buildActionsBar(spec.actions) + '</div>';

    host.querySelectorAll('[data-hui-radio]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.huiRadio;
        state[id] = btn.dataset.huiVal;
        host.querySelectorAll('[data-hui-radio="' + cssEsc(id) + '"]').forEach((el) => {
          const on = el === btn;
          el.classList.toggle('is-on', on);
          el.setAttribute('aria-checked', String(on));
        });
      });
    });
    host.querySelectorAll('[data-hui-chip]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.huiChip;
        const v = btn.dataset.huiVal;
        const arr = state[id];
        const i = arr.indexOf(v);
        if (i >= 0) arr.splice(i, 1); else arr.push(v);
        const on = i < 0;
        btn.classList.toggle('is-on', on);
        btn.setAttribute('aria-pressed', String(on));
      });
    });
    host.querySelectorAll('[data-hui-ftoggle]').forEach((sw) => {
      sw.addEventListener('click', () => {
        const id = sw.dataset.huiFtoggle;
        state[id] = !state[id];
        sw.setAttribute('aria-checked', String(state[id]));
      });
    });
    host.querySelectorAll('[data-hui-fslider]').forEach((sl) => {
      sl.addEventListener('input', () => {
        const id = sl.dataset.huiFslider;
        const f = spec.fields.find((x) => x.id === id);
        state[id] = Number(sl.value);
        const pct = ((state[id] - f.min) / Math.max(1e-6, f.max - f.min)) * 100;
        sl.style.setProperty('--hui-pct', pct.toFixed(1) + '%');
        const lb = host.querySelector('[data-hui-fval="' + cssEsc(id) + '"]');
        if (lb) lb.textContent = fmtSliderVal(state[id], f.step) + (f.unit ? ' ' + f.unit : '');
      });
    });
    host.querySelectorAll('[data-hui-fselect]').forEach((sel) => {
      sel.addEventListener('change', () => { state[sel.dataset.huiFselect] = sel.value; });
    });
    host.querySelectorAll('[data-hui-ftext]').forEach((inp) => {
      inp.addEventListener('input', () => { state[inp.dataset.huiFtext] = inp.value; });
    });

    const getState = () => {
      const out = Object.create(null);
      spec.fields.forEach((f) => {
        if (f.type === 'toggle') out[f.id] = state[f.id] ? '是' : '否';
        else if (f.type === 'chips') {
          const labels = state[f.id].map((v) => { const found = f.options.find((o) => o.value === v); return found ? found.label : v; });
          out[f.id] = labels.join('、') || '未选择';
          out[f.id + '_values'] = state[f.id].join(', ');
        } else if (f.type === 'radio' || f.type === 'select') {
          const found = f.options.find((o) => o.value === state[f.id]);
          out[f.id] = found ? found.label : state[f.id];
          out[f.id + '_value'] = state[f.id];
        } else {
          out[f.id] = String(state[f.id]);
        }
      });
      return out;
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  function mountSteps(host, spec) {
    let idx = spec.current || 0;

    function renderDetail(item) {
      const metricsHtml = item.metrics.length
        ? '<div class="hui-step-metrics">' + item.metrics.map((m) =>
            '<div class="hui-step-metric"><span>' + esc(m.label) + '</span><b class="tnum">' + esc(m.value) + '</b></div>'
          ).join('') + '</div>'
        : '';
      const codeHtml = item.code
        ? '<pre class="hui-step-code"><code>' + (MH.md && typeof MH.md.highlight === 'function' && item.lang ? MH.md.highlight(item.code, item.lang) : esc(item.code)) + '</code></pre>'
        : '';
      return '<div class="hui-step-panel-head">' +
          '<span class="hui-step-k tnum">步骤 ' + String(idx + 1).padStart(2, '0') + ' / ' + String(spec.items.length).padStart(2, '0') + '</span>' +
          (item.tag ? '<span class="hui-chip">' + esc(item.tag) + '</span>' : '') +
        '</div>' +
        '<h4 class="hui-step-title" data-hui-step-title>' + esc(item.title) + '</h4>' +
        (item.summary ? '<p class="hui-step-summary">' + esc(item.summary) + '</p>' : '') +
        (item.detail ? '<div class="hui-step-detail">' + esc(item.detail) + '</div>' : '') +
        metricsHtml +
        codeHtml +
        '<div class="hui-step-nav">' +
          '<button type="button" class="btn btn-ghost btn-sm" data-hui-step-dir="-1"' + (idx === 0 ? ' disabled' : '') + '>' + icon('chevron-left', 'ic-xs') + '<span>上一步</span></button>' +
          '<button type="button" class="btn btn-secondary btn-sm" data-hui-step-dir="1"' + (idx >= spec.items.length - 1 ? ' disabled' : '') + '><span>下一步</span>' + icon('chevron-right', 'ic-xs') + '</button>' +
        '</div>';
    }

    host.innerHTML =
      '<div class="hui-body hui-steps">' +
        '<div class="hui-steps-layout">' +
          '<div class="hui-step-rail" role="tablist">' +
          spec.items.map((it, i) =>
            '<button type="button" class="hui-step-tab' + (i === idx ? ' is-active' : '') + '" role="tab" aria-selected="' + (i === idx) + '" data-hui-step="' + i + '">' +
              '<span class="hui-step-num tnum">' + String(i + 1).padStart(2, '0') + '</span>' +
              '<span class="hui-step-tab-txt">' + esc(it.title) + '</span>' +
            '</button>'
          ).join('') +
          '</div>' +
          '<div class="hui-step-panel" role="tabpanel" data-hui-step-panel></div>' +
        '</div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const panel = host.querySelector('[data-hui-step-panel]');

    function selectStep(next) {
      idx = Math.max(0, Math.min(spec.items.length - 1, next));
      host.querySelectorAll('[data-hui-step]').forEach((b, i) => {
        const on = i === idx;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-selected', String(on));
      });
      if (panel) {
        panel.innerHTML = renderDetail(spec.items[idx]);
        panel.querySelectorAll('[data-hui-step-dir]').forEach((b) => {
          b.addEventListener('click', () => selectStep(idx + Number(b.dataset.huiStepDir)));
        });
      }
    }

    host.querySelectorAll('[data-hui-step]').forEach((b) => {
      b.addEventListener('click', () => selectStep(Number(b.dataset.huiStep)));
    });
    selectStep(idx);

    const getState = () => ({
      step: String(idx + 1),
      stepId: spec.items[idx].id,
      stepIndex: String(idx + 1),
      stepTitle: spec.items[idx].title,
    });
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  function mountChecklist(host, spec) {
    const checked = spec.items.map((it) => Boolean(it.checked));
    const prioLabel = { high: '高优先', medium: '中优先', low: '低优先' };

    host.innerHTML =
      '<div class="hui-body hui-checklist">' +
        '<div class="hui-chk-head">' +
          '<span class="hui-chk-stat tnum" data-hui-chk-stat></span>' +
          '<div class="hui-chk-track"><div class="hui-chk-fill" data-hui-chk-fill></div></div>' +
        '</div>' +
        '<ul class="hui-chk-list">' +
        spec.items.map((it, i) =>
          '<li class="hui-chk-item' + (checked[i] ? ' is-done' : '') + '" data-hui-chk-row="' + i + '">' +
            '<button type="button" class="hui-chk-btn" role="checkbox" aria-checked="' + checked[i] + '" data-hui-chk="' + i + '" data-hui-chk-id="' + esc(it.id) + '">' +
              '<span class="hui-chk-box" aria-hidden="true">' + icon('check', 'ic-xs') + '</span>' +
              '<span class="hui-chk-main">' +
                '<span class="hui-chk-lbl">' + esc(it.label) + (it.priority ? '<em class="hui-prio is-' + esc(it.priority) + '">' + esc(it.priorityText || prioLabel[it.priority]) + '</em>' : '') + '</span>' +
                (it.detail ? '<span class="hui-chk-detail">' + esc(it.detail) + '</span>' : '') +
              '</span>' +
            '</button>' +
          '</li>'
        ).join('') +
        '</ul>' +
        buildActionsBar(spec.actions) +
      '</div>';

    function updateProgress() {
      const done = checked.filter(Boolean).length;
      const total = checked.length;
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      const stat = host.querySelector('[data-hui-chk-stat]');
      const fill = host.querySelector('[data-hui-chk-fill]');
      if (stat) stat.textContent = done + ' / ' + total + ' 已确认（' + pct + '%）';
      if (fill) fill.style.width = pct + '%';
    }

    host.querySelectorAll('[data-hui-chk]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.dataset.huiChk);
        checked[i] = !checked[i];
        btn.setAttribute('aria-checked', String(checked[i]));
        const row = host.querySelector('[data-hui-chk-row="' + i + '"]');
        if (row) row.classList.toggle('is-done', checked[i]);
        updateProgress();
      });
    });

    updateProgress();

    const getState = () => {
      const doneList = spec.items.filter((_, i) => checked[i]).map((it) => it.label);
      const todoList = spec.items.filter((_, i) => !checked[i]).map((it) => it.label);
      return {
        checked: doneList.join('、') || '无',
        unchecked: todoList.join('、') || '无',
        checkedCount: String(doneList.length),
        totalCount: String(spec.items.length),
      };
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  function mountMetrics(host, spec) {
    let tabIdx = 0;

    function panelHtml(items, note) {
      return '<div class="hui-metrics-grid">' + items.map((m) =>
        '<div class="hui-metric-card">' +
          '<div class="hui-metric-lbl">' + esc(m.label) + '</div>' +
          '<div class="hui-metric-val-row">' +
            '<span class="hui-metric-val tnum">' + esc(m.value) + '</span>' +
            (m.delta ? '<span class="hui-metric-delta' + (m.tone ? ' is-' + esc(m.tone) : '') + '">' + esc(m.delta) + '</span>' : '') +
          '</div>' +
          (m.note ? '<div class="hui-metric-note">' + esc(m.note) + '</div>' : '') +
        '</div>'
      ).join('') + '</div>' +
      (note ? '<div class="hui-metrics-foot">' + esc(note) + '</div>' : '');
    }

    const tabsHtml = spec.tabs.length
      ? '<div class="hui-tabs" role="tablist">' + spec.tabs.map((tb, i) =>
          '<button type="button" class="hui-tab-btn' + (i === 0 ? ' is-active' : '') + '" role="tab" aria-selected="' + (i === 0) + '" data-hui-mtab="' + i + '">' + esc(tb.label) + '</button>'
        ).join('') + '</div>'
      : '';

    const firstItems = spec.tabs.length ? spec.tabs[0].items : spec.items;
    const firstNote = spec.tabs.length ? (spec.tabs[0].note || spec.note) : spec.note;

    host.innerHTML =
      '<div class="hui-body hui-metrics">' +
        tabsHtml +
        '<div data-hui-metrics-panel>' + panelHtml(firstItems, firstNote) + '</div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const panel = host.querySelector('[data-hui-metrics-panel]');
    host.querySelectorAll('[data-hui-mtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tabIdx = Number(btn.dataset.huiMtab);
        host.querySelectorAll('[data-hui-mtab]').forEach((el, i) => {
          const on = i === tabIdx;
          el.classList.toggle('is-active', on);
          el.setAttribute('aria-selected', String(on));
        });
        if (panel && spec.tabs[tabIdx]) {
          panel.innerHTML = panelHtml(spec.tabs[tabIdx].items, spec.tabs[tabIdx].note || spec.note);
        }
      });
    });

    const getState = () => ({
      tab: spec.tabs[tabIdx] ? spec.tabs[tabIdx].id : '',
      tabLabel: spec.tabs[tabIdx] ? spec.tabs[tabIdx].label : '',
    });
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ---------- 7. Table（可搜索 / 可排序 / 分类过滤 / 可勾选行） ---------- */
  function extractSortableNumber(val) {
    const cleaned = String(val == null ? '' : val).replace(/[,¥$€£%]/g, '').trim();
    const m = cleaned.match(/^-?\d+(?:\.\d+)?/);
    if (!m) return NaN;
    // 确保大部分是数字而非类似 "2026-Q1" 或 "v2"
    if (cleaned.length - m[0].length > 5) return NaN;
    const n = Number(m[0]);
    return Number.isFinite(n) ? n : NaN;
  }

  function mountTable(host, spec) {
    let query = '';
    let activeFilter = '';
    let sortCol = '';
    let sortDir = 1; // 1 = asc, -1 = desc
    const selectedIds = new Set(spec.rows.filter((r) => r.selected).map((r) => r.id));

    const filtersHtml = spec.filters.length
      ? '<div class="hui-tbl-filters" role="group" aria-label="分类筛选">' +
          '<button type="button" class="hui-pill-btn is-active" data-hui-tbl-filter="">全部</button>' +
          spec.filters.map((f) => '<button type="button" class="hui-pill-btn" data-hui-tbl-filter="' + esc(f) + '">' + esc(f) + '</button>').join('') +
        '</div>'
      : '';

    const searchHtml = spec.searchable
      ? '<label class="hui-tbl-search">' + icon('search', 'ic-xs') +
          '<input type="search" class="hui-tbl-search-inp" data-hui-tbl-search placeholder="' + esc(spec.searchPlaceholder) + '" aria-label="搜索表格">' +
        '</label>'
      : '';

    host.innerHTML =
      '<div class="hui-body hui-table">' +
        (searchHtml || filtersHtml
          ? '<div class="hui-tbl-toolbar">' + searchHtml + filtersHtml + '<span class="hui-tbl-stat tnum" data-hui-tbl-stat></span></div>'
          : '') +
        '<div class="hui-tbl-scroll">' +
          '<table class="hui-tbl">' +
            '<thead><tr>' +
              (spec.selectable ? '<th class="hui-tbl-chk-col" aria-label="选择"></th>' : '') +
              spec.columns.map((c) =>
                '<th class="is-' + esc(c.align) + '">' +
                  '<button type="button" class="hui-tbl-sort" data-hui-tbl-sort="' + esc(c.id) + '" aria-sort="none">' +
                    '<span>' + esc(c.label) + '</span>' +
                    '<span class="hui-tbl-sort-ic" data-hui-sort-ic>' + icon('chevrons-ud', 'ic-xs') + '</span>' +
                  '</button>' +
                '</th>'
              ).join('') +
            '</tr></thead>' +
            '<tbody data-hui-tbl-body></tbody>' +
          '</table>' +
        '</div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const tbody = host.querySelector('[data-hui-tbl-body]');
    const statEl = host.querySelector('[data-hui-tbl-stat]');

    function getFilteredRows() {
      const q = query.trim().toLowerCase();
      let list = spec.rows.filter((r) => {
        if (activeFilter && r.category !== activeFilter) return false;
        if (!q) return true;
        return spec.columns.some((c) => String(r.cells[c.id] || '').toLowerCase().includes(q));
      });
      if (sortCol) {
        const col = spec.columns.find((c) => c.id === sortCol);
        list = list.slice().sort((a, b) => {
          const av = String(a.cells[sortCol] || '');
          const bv = String(b.cells[sortCol] || '');
          const an = extractSortableNumber(av);
          const bn = extractSortableNumber(bv);
          if ((col && col.numeric) || (!Number.isNaN(an) && !Number.isNaN(bn))) {
            if (!Number.isNaN(an) && !Number.isNaN(bn) && an !== bn) return (an - bn) * sortDir;
          }
          return av.localeCompare(bv, 'zh-CN') * sortDir;
        });
      }
      return list;
    }

    function renderRows() {
      const visible = getFilteredRows();
      if (statEl) {
        const selPart = spec.selectable && selectedIds.size ? ' · 已选 ' + selectedIds.size : '';
        statEl.textContent = '显示 ' + visible.length + ' / ' + spec.rows.length + ' 项' + selPart;
      }
      if (!tbody) return;
      if (!visible.length) {
        const span = spec.columns.length + (spec.selectable ? 1 : 0);
        tbody.innerHTML = '<tr><td class="hui-tbl-empty" colspan="' + span + '">没有匹配的数据行</td></tr>';
        return;
      }
      tbody.innerHTML = visible.map((r) => {
        const isSel = selectedIds.has(r.id);
        return '<tr class="' + (spec.selectable ? 'is-selectable' : '') + (isSel ? ' is-selected' : '') + '" data-hui-tbl-row="' + esc(r.id) + '">' +
          (spec.selectable
            ? '<td class="hui-tbl-chk-col"><button type="button" class="hui-tbl-chk" role="checkbox" aria-checked="' + isSel + '" data-hui-tbl-pick="' + esc(r.id) + '" aria-label="选择此行"><span class="hui-chk-box">' + icon('check', 'ic-xs') + '</span></button></td>'
            : '') +
          spec.columns.map((c) => {
            const val = r.cells[c.id] || '';
            return '<td class="is-' + esc(c.align) + (c.numeric ? ' tnum' : '') + '">' +
              (c.badge && val ? '<span class="hui-chip">' + esc(val) + '</span>' : esc(val)) +
            '</td>';
          }).join('') +
        '</tr>';
      }).join('');

      if (spec.selectable) {
        tbody.querySelectorAll('[data-hui-tbl-row]').forEach((tr) => {
          tr.addEventListener('click', () => {
            const id = tr.dataset.huiTblRow;
            if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
            renderRows();
          });
        });
      }
    }

    const searchInput = host.querySelector('[data-hui-tbl-search]');
    if (searchInput) {
      searchInput.addEventListener('input', () => {
        query = searchInput.value;
        renderRows();
      });
    }

    host.querySelectorAll('[data-hui-tbl-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.dataset.huiTblFilter;
        host.querySelectorAll('[data-hui-tbl-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderRows();
      });
    });

    host.querySelectorAll('[data-hui-tbl-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = btn.dataset.huiTblSort;
        if (sortCol === cid) sortDir = -sortDir;
        else { sortCol = cid; sortDir = 1; }
        host.querySelectorAll('[data-hui-tbl-sort]').forEach((b) => {
          const active = b.dataset.huiTblSort === sortCol;
          b.classList.toggle('is-sorted', active);
          b.setAttribute('aria-sort', active ? (sortDir === 1 ? 'ascending' : 'descending') : 'none');
          const ic = b.querySelector('[data-hui-sort-ic]');
          if (ic) ic.innerHTML = icon(active ? (sortDir === 1 ? 'chevron-up' : 'chevron-down') : 'chevrons-ud', 'ic-xs');
        });
        renderRows();
      });
    });

    renderRows();

    const getState = () => {
      const firstColId = spec.columns[0].id;
      const selRows = spec.rows.filter((r) => selectedIds.has(r.id));
      const visible = getFilteredRows();
      return {
        selectedRows: selRows.map((r) => r.cells[firstColId] || r.id).join('、') || '未选择',
        selectedIds: selRows.map((r) => r.id).join(', '),
        selectedCount: String(selRows.length),
        visibleCount: String(visible.length),
        totalCount: String(spec.rows.length),
        query: query.trim(),
        sortBy: sortCol,
        sortDir: sortCol ? (sortDir === 1 ? 'asc' : 'desc') : '',
      };
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ---------- 8. Timeline（路线图 / 时间线 / 行程，可状态筛选与折叠详情） ---------- */
  function mountTimeline(host, spec) {
    const statusLabel = { done: '已完成', active: '进行中', pending: '待定', blocked: '受阻' };
    const presentStatuses = [];
    ['active', 'done', 'pending', 'blocked'].forEach((st) => {
      if (spec.items.some((it) => it.status === st)) presentStatuses.push(st);
    });
    const showFilters = spec.filterable && presentStatuses.length >= 2;
    let activeStatus = 'all';
    const expanded = spec.items.map((it) => Boolean(it.expanded));
    let lastSelectedTitle = (spec.items.find((it) => it.status === 'active') || spec.items[0]).title;

    const filterHtml = showFilters
      ? '<div class="hui-tl-filters" role="group" aria-label="状态筛选">' +
          '<button type="button" class="hui-pill-btn is-active" data-hui-tl-filter="all">全部 <span class="tnum">' + spec.items.length + '</span></button>' +
          presentStatuses.map((st) => {
            const cnt = spec.items.filter((x) => x.status === st).length;
            return '<button type="button" class="hui-pill-btn" data-hui-tl-filter="' + st + '">' + esc(statusLabel[st]) + ' <span class="tnum">' + cnt + '</span></button>';
          }).join('') +
        '</div>'
      : '';

    host.innerHTML =
      '<div class="hui-body hui-timeline">' +
        filterHtml +
        '<ol class="hui-tl-list" data-hui-tl-list></ol>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const listEl = host.querySelector('[data-hui-tl-list]');

    function renderList() {
      if (!listEl) return;
      const rows = spec.items.map((it, idx) => ({ it, idx })).filter(({ it }) => activeStatus === 'all' || it.status === activeStatus);
      listEl.innerHTML = rows.map(({ it, idx }) => {
        const hasDrawer = Boolean(it.detail || it.tags.length);
        const isOpen = expanded[idx];
        return '<li class="hui-tl-item is-' + esc(it.status) + (isOpen ? ' is-open' : '') + '" data-hui-tl-idx="' + idx + '">' +
          '<span class="hui-tl-rail" aria-hidden="true"><i class="hui-tl-dot"></i></span>' +
          '<div class="hui-tl-card">' +
            '<button type="button" class="hui-tl-head" data-hui-tl-toggle="' + idx + '" aria-expanded="' + Boolean(hasDrawer && isOpen) + '">' +
              '<div class="hui-tl-head-main">' +
                '<div class="hui-tl-meta">' +
                  (it.time ? '<span class="hui-tl-time tnum">' + esc(it.time) + '</span>' : '') +
                  '<span class="hui-tl-status is-' + esc(it.status) + '">' + esc(it.badge || statusLabel[it.status]) + '</span>' +
                '</div>' +
                '<div class="hui-tl-title">' + esc(it.title) + '</div>' +
                (it.summary ? '<div class="hui-tl-sum">' + esc(it.summary) + '</div>' : '') +
              '</div>' +
              (hasDrawer ? '<span class="hui-tl-chev">' + icon(isOpen ? 'chevron-up' : 'chevron-down', 'ic-xs') + '</span>' : '') +
            '</button>' +
            (hasDrawer && isOpen
              ? '<div class="hui-tl-drawer" data-hui-tl-drawer="' + idx + '">' +
                  (it.detail ? '<div class="hui-tl-detail">' + esc(it.detail) + '</div>' : '') +
                  (it.tags.length ? '<div class="hui-tl-tags">' + it.tags.map((t) => '<span class="hui-chip">' + esc(t) + '</span>').join('') + '</div>' : '') +
                '</div>'
              : '') +
          '</div>' +
        '</li>';
      }).join('');

      listEl.querySelectorAll('[data-hui-tl-toggle]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const i = Number(btn.dataset.huiTlToggle);
          lastSelectedTitle = spec.items[i].title;
          expanded[i] = !expanded[i];
          renderList();
        });
      });
    }

    host.querySelectorAll('[data-hui-tl-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeStatus = btn.dataset.huiTlFilter;
        host.querySelectorAll('[data-hui-tl-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
        renderList();
      });
    });

    renderList();

    const getState = () => ({
      activeNodes: spec.items.filter((x) => x.status === 'active').map((x) => x.title).join('、') || '无',
      doneNodes: spec.items.filter((x) => x.status === 'done').map((x) => x.title).join('、') || '无',
      pendingNodes: spec.items.filter((x) => x.status === 'pending' || x.status === 'blocked').map((x) => x.title).join('、') || '无',
      selectedNode: lastSelectedTitle,
      filter: activeStatus,
      totalCount: String(spec.items.length),
    });
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ---------- 9. Quiz & Flashcards（互动测验 / 错题解析 / 翻转闪卡） ---------- */
  function mountQuiz(host, spec) {
    let mode = spec.mode;
    const answers = new Array(spec.questions.length).fill(-1);
    let fcIdx = 0;
    let fcFlipped = false;
    const fcRatings = new Array(spec.cards.length).fill(''); // 'known' | 'review' | ''

    const hasBoth = spec.questions.length > 0 && spec.cards.length > 0;

    function renderQuizView() {
      const answered = answers.filter((a) => a >= 0).length;
      const correct = spec.questions.filter((q, i) => answers[i] === q.answerIdx).length;
      const total = spec.questions.length;
      const pct = total > 0 ? Math.round((answered / total) * 100) : 0;

      return '<div class="hui-quiz-bar">' +
          '<div class="hui-quiz-score tnum" data-hui-quiz-score>' + correct + ' / ' + total + ' 正确 · 已答 ' + answered + ' / ' + total + '</div>' +
          (answered > 0 ? '<button type="button" class="btn btn-ghost btn-sm hui-mini-btn" data-hui-quiz-reset>' + icon('rotate-cw', 'ic-xs') + '<span>重新作答</span></button>' : '') +
        '</div>' +
        '<div class="hui-chk-track"><div class="hui-chk-fill" style="width:' + pct + '%"></div></div>' +
        '<div class="hui-quiz-list">' +
        spec.questions.map((q, qi) => {
          const picked = answers[qi];
          const locked = picked >= 0;
          const isOk = picked === q.answerIdx;
          return '<div class="hui-quiz-q' + (locked ? (isOk ? ' is-right' : ' is-wrong') : '') + '" data-hui-q="' + qi + '">' +
            '<div class="hui-quiz-qhead">' +
              '<span class="hui-quiz-num tnum">Q' + (qi + 1) + '</span>' +
              '<span class="hui-quiz-prompt">' + esc(q.prompt) + '</span>' +
              (q.tag ? '<span class="hui-chip">' + esc(q.tag) + '</span>' : '') +
            '</div>' +
            '<div class="hui-quiz-opts">' +
            q.options.map((opt, oi) => {
              let cls = 'hui-quiz-opt';
              let mark = '';
              if (locked) {
                if (oi === q.answerIdx) { cls += ' is-correct'; mark = icon('check-circle', 'ic-xs'); }
                else if (oi === picked) { cls += ' is-picked-wrong'; mark = icon('x-circle', 'ic-xs'); }
              }
              return '<button type="button" class="' + cls + '" data-hui-quiz-opt="' + qi + ':' + oi + '"' + (locked ? ' disabled' : '') + '>' +
                '<span class="hui-quiz-letter tnum">' + String.fromCharCode(65 + oi) + '</span>' +
                '<span class="hui-quiz-opt-txt">' + esc(opt.label) + '</span>' +
                (mark ? '<span class="hui-quiz-mark">' + mark + '</span>' : '') +
              '</button>';
            }).join('') +
            '</div>' +
            (locked && q.explanation
              ? '<div class="hui-quiz-exp" data-hui-quiz-exp="' + qi + '">' + icon('bulb', 'ic-xs') + '<div><strong>解析：</strong>' + esc(q.explanation) + '</div></div>'
              : '') +
          '</div>';
        }).join('') +
        '</div>';
    }

    function renderFlashcardView() {
      const card = spec.cards[fcIdx];
      const known = fcRatings.filter((r) => r === 'known').length;
      const review = fcRatings.filter((r) => r === 'review').length;
      const rate = fcRatings[fcIdx];
      return '<div class="hui-quiz-bar">' +
          '<div class="hui-quiz-score tnum" data-hui-fc-stat>卡片 ' + (fcIdx + 1) + ' / ' + spec.cards.length + ' · 已掌握 ' + known + ' · 待复习 ' + review + '</div>' +
          (card.tag ? '<span class="hui-chip">' + esc(card.tag) + '</span>' : '') +
        '</div>' +
        '<button type="button" class="hui-fc-stage' + (fcFlipped ? ' is-flipped' : '') + '" data-hui-fc-flip aria-pressed="' + fcFlipped + '">' +
          '<span class="hui-fc-side">' + (fcFlipped ? '答案与要点' : '问题（点击翻转）') + '</span>' +
          '<div class="hui-fc-text">' + esc(fcFlipped ? card.back : card.front) + '</div>' +
          (!fcFlipped && card.hint ? '<div class="hui-fc-hint">提示：' + esc(card.hint) + '</div>' : '') +
        '</button>' +
        '<div class="hui-fc-controls">' +
          '<div class="hui-fc-nav">' +
            '<button type="button" class="btn btn-ghost btn-sm" data-hui-fc-dir="-1"' + (fcIdx === 0 ? ' disabled' : '') + '>' + icon('chevron-left', 'ic-xs') + '<span>上一张</span></button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-hui-fc-dir="1"' + (fcIdx >= spec.cards.length - 1 ? ' disabled' : '') + '><span>下一张</span>' + icon('chevron-right', 'ic-xs') + '</button>' +
          '</div>' +
          '<div class="hui-fc-rates">' +
            '<button type="button" class="hui-pill-btn' + (rate === 'review' ? ' is-active' : '') + '" data-hui-fc-rate="review">待复习</button>' +
            '<button type="button" class="hui-pill-btn' + (rate === 'known' ? ' is-active' : '') + '" data-hui-fc-rate="known">已掌握</button>' +
          '</div>' +
        '</div>';
    }

    host.innerHTML =
      '<div class="hui-body hui-quiz">' +
        (hasBoth
          ? '<div class="hui-tabs" role="tablist">' +
              '<button type="button" class="hui-tab-btn' + (mode === 'quiz' ? ' is-active' : '') + '" data-hui-qmode="quiz">互动测验</button>' +
              '<button type="button" class="hui-tab-btn' + (mode === 'flashcard' ? ' is-active' : '') + '" data-hui-qmode="flashcard">记忆闪卡</button>' +
            '</div>'
          : '') +
        '<div data-hui-quiz-stage></div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const stageEl = host.querySelector('[data-hui-quiz-stage]');

    function render() {
      if (!stageEl) return;
      stageEl.innerHTML = mode === 'flashcard' ? renderFlashcardView() : renderQuizView();
      if (mode === 'quiz') {
        stageEl.querySelectorAll('[data-hui-quiz-opt]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const parts = btn.dataset.huiQuizOpt.split(':');
            const qi = Number(parts[0]);
            const oi = Number(parts[1]);
            if (answers[qi] >= 0) return;
            answers[qi] = oi;
            render();
          });
        });
        const resetBtn = stageEl.querySelector('[data-hui-quiz-reset]');
        if (resetBtn) {
          resetBtn.addEventListener('click', () => {
            answers.fill(-1);
            render();
          });
        }
      } else {
        const flipBtn = stageEl.querySelector('[data-hui-fc-flip]');
        if (flipBtn) flipBtn.addEventListener('click', () => { fcFlipped = !fcFlipped; render(); });
        stageEl.querySelectorAll('[data-hui-fc-dir]').forEach((b) => {
          b.addEventListener('click', () => {
            fcIdx = Math.max(0, Math.min(spec.cards.length - 1, fcIdx + Number(b.dataset.huiFcDir)));
            fcFlipped = false;
            render();
          });
        });
        stageEl.querySelectorAll('[data-hui-fc-rate]').forEach((b) => {
          b.addEventListener('click', () => {
            fcRatings[fcIdx] = b.dataset.huiFcRate;
            render();
          });
        });
      }
    }

    host.querySelectorAll('[data-hui-qmode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        mode = btn.dataset.huiQmode;
        host.querySelectorAll('[data-hui-qmode]').forEach((b) => b.classList.toggle('is-active', b === btn));
        render();
      });
    });

    render();

    const getState = () => {
      const answered = answers.filter((a) => a >= 0).length;
      const correct = spec.questions.filter((q, i) => answers[i] === q.answerIdx).length;
      const wrongList = spec.questions.filter((q, i) => answers[i] >= 0 && answers[i] !== q.answerIdx).map((q) => q.prompt);
      const knownList = spec.cards.filter((_, i) => fcRatings[i] === 'known').map((c) => c.front);
      const reviewList = spec.cards.filter((_, i) => fcRatings[i] === 'review').map((c) => c.front);
      return {
        score: correct + ' / ' + spec.questions.length,
        correctCount: String(correct),
        wrongCount: String(wrongList.length),
        answeredCount: String(answered),
        totalCount: String(mode === 'flashcard' ? spec.cards.length : spec.questions.length),
        wrongQuestions: wrongList.join('；') || '无',
        knownCards: knownList.join('、') || '无',
        reviewCards: reviewList.join('、') || '无',
        knownCount: String(knownList.length),
        reviewCount: String(reviewList.length),
      };
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ---------- 10. Board（轻量交互看板 / 优先级矩阵） ---------- */
  function mountBoard(host, spec) {
    function cloneCols() {
      return spec.columns.map((c) => ({ ...c, items: c.items.map((it) => ({ ...it })) }));
    }
    let cols = cloneCols();
    let movedCount = 0;

    host.innerHTML =
      '<div class="hui-body hui-board">' +
        '<div class="hui-board-bar" data-hui-board-bar></div>' +
        '<div class="hui-board-cols" data-hui-board-cols style="--hui-board-n:' + spec.columns.length + '"></div>' +
        buildActionsBar(spec.actions) +
      '</div>';

    const barEl = host.querySelector('[data-hui-board-bar]');
    const colsEl = host.querySelector('[data-hui-board-cols]');

    function moveCard(cardId, fromColIdx, toColIdx) {
      if (fromColIdx === toColIdx || toColIdx < 0 || toColIdx >= cols.length) return;
      const src = cols[fromColIdx];
      const idx = src.items.findIndex((x) => x.id === cardId);
      if (idx < 0) return;
      const [card] = src.items.splice(idx, 1);
      cols[toColIdx].items.push(card);
      movedCount += 1;
      render();
    }

    function render() {
      if (barEl) {
        const total = cols.reduce((acc, c) => acc + c.items.length, 0);
        barEl.innerHTML =
          '<span class="hui-board-stat tnum">共 ' + total + ' 张卡片' + (movedCount > 0 ? ' · 已调整 ' + movedCount + ' 次' : '') + '</span>' +
          (movedCount > 0 ? '<button type="button" class="btn btn-ghost btn-sm hui-mini-btn" data-hui-board-reset>' + icon('rotate-cw', 'ic-xs') + '<span>重置看板</span></button>' : '');
        const resetBtn = barEl.querySelector('[data-hui-board-reset]');
        if (resetBtn) {
          resetBtn.addEventListener('click', () => {
            cols = cloneCols();
            movedCount = 0;
            render();
          });
        }
      }
      if (!colsEl) return;
      colsEl.innerHTML = cols.map((col, ci) => {
        const overLimit = col.limit > 0 && col.items.length > col.limit;
        return '<div class="hui-board-col" data-hui-bcol="' + esc(col.id) + '">' +
          '<div class="hui-board-col-head">' +
            '<span class="hui-board-col-title">' + esc(col.title) + '</span>' +
            '<span class="hui-board-col-cnt tnum' + (overLimit ? ' is-warn' : '') + '">' + col.items.length + (col.limit ? ' / ' + col.limit : '') + '</span>' +
          '</div>' +
          '<div class="hui-board-list">' +
          (col.items.length
            ? col.items.map((it) =>
                '<div class="hui-board-card" data-hui-bcard="' + esc(it.id) + '">' +
                  '<div class="hui-board-card-top">' +
                    '<span class="hui-board-card-title">' + esc(it.title) + '</span>' +
                    (it.tag ? '<span class="hui-chip">' + esc(it.tag) + '</span>' : '') +
                  '</div>' +
                  (it.detail ? '<div class="hui-board-card-detail">' + esc(it.detail) + '</div>' : '') +
                  '<div class="hui-board-card-acts">' +
                    (ci > 0 ? '<button type="button" class="hui-bmove-btn" data-hui-bmove="' + esc(it.id) + '" data-from="' + ci + '" data-to="' + (ci - 1) + '" title="移至 ' + esc(cols[ci - 1].title) + '">' + icon('arrow-left', 'ic-xs') + '<span>' + esc(cols[ci - 1].title) + '</span></button>' : '') +
                    (ci < cols.length - 1 ? '<button type="button" class="hui-bmove-btn" data-hui-bmove="' + esc(it.id) + '" data-from="' + ci + '" data-to="' + (ci + 1) + '" title="移至 ' + esc(cols[ci + 1].title) + '"><span>' + esc(cols[ci + 1].title) + '</span>' + icon('arrow-right', 'ic-xs') + '</button>' : '') +
                  '</div>' +
                '</div>'
              ).join('')
            : '<div class="hui-board-empty">暂无卡片</div>') +
          '</div>' +
        '</div>';
      }).join('');

      colsEl.querySelectorAll('[data-hui-bmove]').forEach((btn) => {
        btn.addEventListener('click', () => {
          moveCard(btn.dataset.huiBmove, Number(btn.dataset.from), Number(btn.dataset.to));
        });
      });
    }

    render();

    const getState = () => {
      const out = Object.create(null);
      out.boardSummary = cols.map((c) => c.title + '(' + c.items.length + '): ' + (c.items.map((x) => x.title).join('、') || '空')).join('；');
      out.movedCount = String(movedCount);
      out.totalItems = String(cols.reduce((acc, c) => acc + c.items.length, 0));
      cols.forEach((c) => {
        out['col_' + c.id] = c.items.map((x) => x.title).join('、') || '空';
      });
      return out;
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ---------- 11. Callout（轻量说明子块） ---------- */
  function mountCallout(host, spec) {
    const icName = spec.tone === 'ok' ? 'check-circle' : (spec.tone === 'warn' ? 'alert-triangle' : 'info');
    host.innerHTML =
      '<div class="hui-body hui-callout-wrap">' +
        '<div class="hui-callout is-' + esc(spec.tone) + '">' +
          icon(icName, 'ic-sm hui-callout-ic') +
          '<div class="hui-callout-txt">' + esc(spec.text) + '</div>' +
        '</div>' +
        buildActionsBar(spec.actions) +
      '</div>';
    const getState = () => ({ text: spec.text });
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ==================== 6. Layer 2 递归自由组合容器（compose） ==================== */
  function mountCompose(host, spec) {
    const childControllers = [];

    if (spec.layout === 'tabs') {
      const tabsHtml = '<div class="hui-tabs" role="tablist">' + spec.children.map((ch, i) =>
        '<button type="button" class="hui-tab-btn' + (i === 0 ? ' is-active' : '') + '" role="tab" aria-selected="' + (i === 0) + '" data-hui-ctab="' + i + '">' +
          icon(getTypeMeta(ch.kind).icon, 'ic-xs') +
          '<span>' + esc(ch.tabLabel || ch.title) + '</span>' +
        '</button>'
      ).join('') + '</div>';
      const panelsHtml = '<div class="hui-compose-panels">' + spec.children.map((ch, i) =>
        '<div class="hui-compose-panel" role="tabpanel" data-hui-cpanel="' + i + '"' + (i === 0 ? '' : ' hidden') + '></div>'
      ).join('') + '</div>';

      host.innerHTML = '<div class="hui-body hui-compose is-tabs">' + tabsHtml + panelsHtml + buildActionsBar(spec.actions) + '</div>';

      spec.children.forEach((ch, i) => {
        const slot = host.querySelector(':scope > .hui-body > .hui-compose-panels > [data-hui-cpanel="' + i + '"]');
        if (slot) {
          const ctrl = mountSpec(slot, ch, { nested: true });
          if (ctrl) childControllers.push({ spec: ch, ctrl });
        }
      });

      const tabButtons = host.querySelectorAll(':scope > .hui-body > .hui-tabs > [data-hui-ctab]');
      const panels = host.querySelectorAll(':scope > .hui-body > .hui-compose-panels > [data-hui-cpanel]');
      tabButtons.forEach((btn) => {
        btn.addEventListener('click', () => {
          const active = Number(btn.dataset.huiCtab);
          tabButtons.forEach((b, i) => {
            const on = i === active;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-selected', String(on));
          });
          panels.forEach((p, i) => { p.hidden = i !== active; });
        });
      });
    } else {
      const gridCls = spec.layout === 'grid-2' ? 'is-grid-2' : 'is-stack';
      const slotsHtml = '<div class="hui-compose-grid ' + gridCls + '">' + spec.children.map((_, i) =>
        '<div class="hui-compose-cell" data-hui-ccell="' + i + '"></div>'
      ).join('') + '</div>';
      host.innerHTML = '<div class="hui-body hui-compose ' + gridCls + '">' + slotsHtml + buildActionsBar(spec.actions) + '</div>';

      spec.children.forEach((ch, i) => {
        const slot = host.querySelector(':scope > .hui-body > .hui-compose-grid > [data-hui-ccell="' + i + '"]');
        if (slot) {
          const ctrl = mountSpec(slot, ch, { nested: true });
          if (ctrl) childControllers.push({ spec: ch, ctrl });
        }
      });
    }

    const getState = () => {
      const merged = Object.assign(Object.create(null), spec.state);
      childControllers.forEach(({ spec: ch, ctrl }) => {
        if (!ctrl || typeof ctrl.getState !== 'function') return;
        const st = ctrl.getState() || {};
        Object.keys(st).forEach((k) => {
          if (FORBIDDEN_IDENT.has(k)) return;
          merged[k] = st[k];
          if (ch.id) merged[ch.id + '.' + k] = st[k];
        });
      });
      return merged;
    };
    bindActionButtons(host, spec.actions, getState);
    return { getState };
  }

  /* ==================== 7. 统一调度器与 Layer 3 插件注册 API ==================== */
  function getPluginHelpers() {
    return {
      esc,
      icon,
      str,
      num,
      evalFormula,
      interpolateTemplate,
      formatOutputValue,
      buildActionsBar,
      bindActionButtons,
      fillComposer,
    };
  }

  function mountSpec(stage, spec, opts) {
    if (!stage || !spec) return null;
    const nested = Boolean(opts && opts.nested);
    const meta = getTypeMeta(spec.kind);
    const headHtml =
      '<div class="hui-card-intro' + (nested ? ' is-nested' : '') + '">' +
        '<div class="hui-intro-title">' +
          (nested ? icon(meta.icon, 'ic-xs hui-nested-ic') : '') +
          '<span>' + esc(spec.title) + '</span>' +
          (spec.badge ? '<span class="hui-chip is-accent">' + esc(spec.badge) + '</span>' : '') +
        '</div>' +
        (spec.subtitle ? '<div class="hui-intro-sub">' + esc(spec.subtitle) + '</div>' : '') +
      '</div>';

    stage.innerHTML =
      '<div class="hui-wrap' + (nested ? ' is-nested' : '') + '" data-hui-type="' + esc(spec.kind) + '">' +
        headHtml +
        '<div data-hui-content></div>' +
      '</div>';
    const content = stage.querySelector(':scope > .hui-wrap > [data-hui-content]');
    if (!content) return null;

    if (customTypes.has(spec.kind)) {
      const entry = customTypes.get(spec.kind);
      const res = entry.mount(content, spec, getPluginHelpers());
      return res && typeof res.getState === 'function' ? res : { getState: () => ({}) };
    }
    if (spec.kind === 'calculator') return mountCalculator(content, spec);
    if (spec.kind === 'compare') return mountCompare(content, spec);
    if (spec.kind === 'form') return mountForm(content, spec);
    if (spec.kind === 'steps') return mountSteps(content, spec);
    if (spec.kind === 'checklist') return mountChecklist(content, spec);
    if (spec.kind === 'metrics') return mountMetrics(content, spec);
    if (spec.kind === 'table') return mountTable(content, spec);
    if (spec.kind === 'timeline') return mountTimeline(content, spec);
    if (spec.kind === 'quiz') return mountQuiz(content, spec);
    if (spec.kind === 'board') return mountBoard(content, spec);
    if (spec.kind === 'callout') return mountCallout(content, spec);
    if (spec.kind === 'compose') return mountCompose(content, spec);
    return null;
  }

  function mount(stage, rawText) {
    if (!stage) return false;
    const spec = parseSpec(rawText);
    if (!spec) return false;
    return Boolean(mountSpec(stage, spec, { nested: false }));
  }

  function getHeaderMeta(rawText) {
    const spec = parseSpec(rawText);
    if (!spec) return null;
    const meta = getTypeMeta(spec.kind);
    return { kind: spec.kind, label: meta.label, icon: meta.icon, title: spec.title };
  }

  function registerType(name, handler) {
    const key = String(name || '').trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(key) || FORBIDDEN_IDENT.has(key)) return false;
    if (Object.prototype.hasOwnProperty.call(BUILTIN_TYPES, key)) return false;
    if (!handler || typeof handler.parse !== 'function' || typeof handler.mount !== 'function') return false;
    const aliases = Array.isArray(handler.aliases)
      ? handler.aliases.map((a) => String(a || '').trim().toLowerCase()).filter((a) => /^[a-z][a-z0-9_-]{1,31}$/.test(a) && !Object.prototype.hasOwnProperty.call(BUILTIN_TYPES, a))
      : [];
    customTypes.set(key, {
      label: str(handler.label, 36) || key,
      icon: str(handler.icon, 28) || 'sparkles',
      aliases,
      parse: handler.parse,
      mount: handler.mount,
    });
    aliases.forEach((al) => customAliases.set(al, key));
    return true;
  }

  function unregisterType(name) {
    const key = String(name || '').trim().toLowerCase();
    const existing = customTypes.get(key);
    if (!existing) return false;
    existing.aliases.forEach((al) => {
      if (customAliases.get(al) === key) customAliases.delete(al);
    });
    return customTypes.delete(key);
  }

  function listTypes() {
    const out = [];
    Object.keys(TYPE_META).forEach((k) => {
      const aliases = Object.keys(BUILTIN_TYPES).filter((a) => BUILTIN_TYPES[a] === k && a !== k);
      out.push({ type: k, label: TYPE_META[k].label, icon: TYPE_META[k].icon, builtin: true, aliases });
    });
    customTypes.forEach((entry, k) => {
      out.push({ type: k, label: entry.label, icon: entry.icon, builtin: false, aliases: entry.aliases.slice() });
    });
    return out;
  }

  MH.intelligentUi = {
    evalFormula,
    interpolateTemplate,
    formatOutputValue,
    parseSpec,
    mount,
    fillComposer,
    getHeaderMeta,
    registerType,
    unregisterType,
    listTypes,
    TYPE_META,
    MAX_COMPOSE_DEPTH,
    MAX_COMPOSE_CHILDREN,
  };
})();
