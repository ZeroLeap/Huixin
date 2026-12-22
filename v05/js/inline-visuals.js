/* 彗心（Huixin）v05 · 对话内嵌可交互视觉组件引擎（Inline Interactive Visuals）
   支持在智能体回复中直接内嵌渲染：
   1. ```chart（兼容 huixin-chart / mh-chart）— 声明式 JSON 交互图表（面积图 / 折线图 / 柱状图 / 环形图实时切换、可点图例筛选、悬停标尺与环比提示、底部 KPI 联动重算）
   2. ```widget / 自包含 ```html（含 <!doctype>/<html/<style>/<canvas>/<svg>/<script>）— 交互组件/页面直接预览（严格 sandbox="allow-scripts" 隔离、零外联 CSP、明暗主题令牌实时同步、自动贴合高度）
   3. ```svg（含 <svg> 的 xml）— 严格 DOM 清洗的矢量图内嵌渲染（去除脚本、事件处理器、外联引用、foreignObject）
   4. ```mermaid / ```mmd       — 零外网依赖离线 SVG 渲染（flowchart / graph、sequenceDiagram、stateDiagram、pie）
   5. 轻量 ```html 片段         — 顶栏一键「预览」沙箱切换 */
(function () {
  const MH = window.MH;
  if (!MH) return;
  const esc = MH.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const icon = (name, cls) => (MH.icon ? MH.icon(name, cls) : '');

  const PALETTE_LIGHT = ['#2563eb', '#c2410c', '#15803d', '#7c3aed', '#0891b2', '#d97706', '#db2777', '#4f46e5'];
  const PALETTE_DARK  = ['#60a5fa', '#fb923c', '#4ade80', '#a78bfa', '#22d3ee', '#fbbf24', '#f472b6', '#818cf8'];

  const WIDGET_TAGS = new Set(['widget', 'huixin-widget', 'html-preview', 'interactive', 'mh-widget', 'mh-canvas']);
  const CHART_TAGS  = new Set(['chart', 'huixin-chart', 'mh-chart']);
  const UI_TAGS     = new Set(['ui', 'huixin-ui', 'mh-ui']);

  let uidSeq = 0;
  const nextUid = (p) => (p || 'miv') + '_' + (++uidSeq).toString(36) + '_' + Math.random().toString(36).slice(2, 6);

  // Registry mapping widget frame id -> { iframe, host, src, kind }
  const frameRegistry = new Map();
  // Store raw source text per rendered visual hash so code/preview toggle & expand modal stay fast without duplicating huge escaped attrs
  const sourceStore = new Map();
  const SOURCE_STORE_MAX = 240;

  function hashText(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + '_' + str.length.toString(36);
  }
  function rememberSource(kind, text) {
    const key = kind + ':' + hashText(text);
    if (!sourceStore.has(key)) {
      sourceStore.set(key, text);
      if (sourceStore.size > SOURCE_STORE_MAX) {
        const first = sourceStore.keys().next().value;
        if (first) sourceStore.delete(first);
      }
    }
    return key;
  }
  function readSource(el) {
    if (!el) return '';
    const key = el.dataset && el.dataset.mivKey;
    if (key && sourceStore.has(key)) return sourceStore.get(key);
    const code = el.querySelector('.miv-src pre code');
    return code ? code.textContent || '' : '';
  }

  function isDarkTheme() {
    return typeof document !== 'undefined' && document.documentElement && document.documentElement.dataset.theme === 'dark';
  }
  function currentThemeTokens() {
    const dark = isDarkTheme();
    const cs = (typeof document !== 'undefined' && typeof getComputedStyle === 'function')
      ? getComputedStyle(document.documentElement) : null;
    const read = (name, fb) => (cs && cs.getPropertyValue(name).trim()) || fb;
    return {
      theme: dark ? 'dark' : 'light',
      bg: read('--bg', dark ? '#141417' : '#fcfbf9'),
      bgCard: read('--bg-raised', dark ? '#1c1c21' : '#ffffff'),
      bgInset: read('--bg-inset', dark ? '#18181c' : '#f5f4f0'),
      text: read('--text-1', dark ? '#f0eee9' : '#1b1a18'),
      text2: read('--text-2', dark ? '#b8b5ae' : '#57534e'),
      text3: read('--text-3', dark ? '#84807a' : '#85807a'),
      line: read('--line', dark ? 'rgba(255,255,255,.10)' : 'rgba(24,22,18,.09)'),
      lineStrong: read('--line-strong', dark ? 'rgba(255,255,255,.16)' : 'rgba(24,22,18,.16)'),
      accent: read('--accent', dark ? '#e07a47' : '#c05a2b'),
      accentSoft: read('--accent-soft', dark ? 'rgba(224,122,71,.16)' : 'rgba(192,90,43,.10)'),
      ok: read('--ok', dark ? '#4ade80' : '#15803d'),
      err: read('--err', dark ? '#f87171' : '#dc2626'),
      fontSans: read('--font-sans', 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'),
      fontMono: read('--font-mono', 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'),
    };
  }

  /* ==================== 1. 声明式交互图表（mh-chart / chart） ==================== */
  function parseChartSpec(raw) {
    const s = String(raw || '').trim();
    if (!s || s[0] !== '{') return null;
    let obj;
    try { obj = JSON.parse(s); } catch (_) { return null; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const rawLabels = Array.isArray(obj.labels) ? obj.labels
      : Array.isArray(obj.x) ? obj.x
      : Array.isArray(obj.categories) ? obj.categories : [];
    const rawSeries = Array.isArray(obj.series) ? obj.series
      : Array.isArray(obj.datasets) ? obj.datasets : [];
    if (!rawSeries.length) return null;
    const series = [];
    for (let i = 0; i < rawSeries.length; i++) {
      const it = rawSeries[i];
      if (!it || typeof it !== 'object') continue;
      const arr = Array.isArray(it.data) ? it.data : (Array.isArray(it.values) ? it.values : null);
      if (!arr || !arr.length) continue;
      const nums = arr.map((v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
      });
      series.push({
        name: String(it.name || it.label || ('系列 ' + (i + 1))).slice(0, 40),
        color: typeof it.color === 'string' && /^(?:#[0-9a-f]{3,8}|rgb\([^)]+\)|hsl\([^)]+\))$/i.test(it.color.trim()) ? it.color.trim() : null,
        data: nums,
      });
    }
    if (!series.length) return null;
    const maxLen = Math.max(rawLabels.length, ...series.map((x) => x.data.length));
    if (maxLen < 1 || maxLen > 120) return null;
    const labels = [];
    for (let i = 0; i < maxLen; i++) {
      labels.push(rawLabels[i] != null ? String(rawLabels[i]).slice(0, 32) : String(i + 1));
    }
    series.forEach((sr) => {
      while (sr.data.length < maxLen) sr.data.push(0);
    });
    const rawType = String(obj.type || 'area').toLowerCase();
    const type = ['area', 'line', 'bar', 'pie', 'donut'].includes(rawType) ? rawType : 'area';
    const allowedTypes = Array.isArray(obj.types) && obj.types.length
      ? obj.types.map((t) => String(t).toLowerCase()).filter((t) => ['area', 'line', 'bar', 'pie', 'donut'].includes(t))
      : (type === 'pie' || type === 'donut' ? ['donut', 'bar'] : ['area', 'line', 'bar']);
    if (!allowedTypes.includes(type)) allowedTypes.unshift(type);
    return {
      title: typeof obj.title === 'string' ? obj.title.trim().slice(0, 100) : '',
      subtitle: typeof obj.subtitle === 'string' ? obj.subtitle.trim().slice(0, 140) : '',
      unit: typeof obj.unit === 'string' ? obj.unit.trim().slice(0, 24) : '',
      note: typeof obj.note === 'string' ? obj.note.trim().slice(0, 80) : '',
      type,
      types: allowedTypes,
      labels,
      series,
      summaryLabel: typeof obj.summaryLabel === 'string' ? obj.summaryLabel.trim().slice(0, 24) : '',
      avgLabel: typeof obj.avgLabel === 'string' ? obj.avgLabel.trim().slice(0, 24) : '',
      peakLabel: typeof obj.peakLabel === 'string' ? obj.peakLabel.trim().slice(0, 24) : '',
    };
  }

  function formatNum(v) {
    if (!Number.isFinite(v)) return '0';
    const abs = Math.abs(v);
    if (abs >= 1000000) return (v / 1000000).toFixed(2).replace(/\.?0+$/, '') + 'M';
    if (abs >= 1000) return Math.round(v).toLocaleString('zh-CN');
    if (Math.abs(v - Math.round(v)) < 1e-6) return String(Math.round(v));
    return Number(v.toFixed(1)).toLocaleString('zh-CN');
  }

  function niceCeiling(maxVal) {
    if (!Number.isFinite(maxVal) || maxVal <= 0) return 10;
    const rawStep = maxVal / 4;
    const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
    const norm = rawStep / pow;
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * pow;
    return step * 4;
  }

  // Monotone cubic spline (Fritsch-Carlson) so smooth curves never dip awkwardly below 0
  function monotonePath(pts) {
    if (!pts.length) return '';
    if (pts.length === 1) return 'M ' + pts[0].x.toFixed(1) + ' ' + pts[0].y.toFixed(1);
    if (pts.length === 2) return 'M ' + pts[0].x.toFixed(1) + ' ' + pts[0].y.toFixed(1) + ' L ' + pts[1].x.toFixed(1) + ' ' + pts[1].y.toFixed(1);
    const n = pts.length;
    const d = new Array(n - 1);
    const dx = new Array(n - 1);
    for (let i = 0; i < n - 1; i++) {
      dx[i] = pts[i + 1].x - pts[i].x || 1;
      d[i] = (pts[i + 1].y - pts[i].y) / dx[i];
    }
    const m = new Array(n);
    m[0] = d[0];
    m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * dx[i] + dx[i - 1];
        const w2 = dx[i] + 2 * dx[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    let path = 'M ' + pts[0].x.toFixed(1) + ' ' + pts[0].y.toFixed(1);
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      const c1x = pts[i].x + h;
      const c1y = pts[i].y + m[i] * h;
      const c2x = pts[i + 1].x - h;
      const c2y = pts[i + 1].y - m[i + 1] * h;
      path += ' C ' + c1x.toFixed(1) + ' ' + c1y.toFixed(1) + ', ' + c2x.toFixed(1) + ' ' + c2y.toFixed(1) + ', ' + pts[i + 1].x.toFixed(1) + ' ' + pts[i + 1].y.toFixed(1);
    }
    return path;
  }

  const CHART_TYPE_LABELS = { area: '面积图', line: '折线图', bar: '柱状图', pie: '饼图', donut: '环形图' };

  function mountInteractiveChart(host, spec) {
    const palette = isDarkTheme() ? PALETTE_DARK : PALETTE_LIGHT;
    const state = {
      type: spec.type,
      hidden: new Set(),
      hoverIdx: -1,
    };
    const cid = nextUid('mc');
    const colorOf = (idx) => spec.series[idx].color || palette[idx % palette.length];

    function render() {
      const dark = isDarkTheme();
      const pal = dark ? PALETTE_DARK : PALETTE_LIGHT;
      const col = (idx) => spec.series[idx].color || pal[idx % pal.length];
      const activeIndices = [];
      for (let i = 0; i < spec.series.length; i++) if (!state.hidden.has(i)) activeIndices.push(i);
      if (!activeIndices.length) { state.hidden.clear(); for (let i = 0; i < spec.series.length; i++) activeIndices.push(i); }

      const isDonut = state.type === 'pie' || state.type === 'donut';
      const W = 720, H = isDonut ? 256 : 244;
      const padL = 46, padR = 16, padT = 16, padB = 30;
      const plotW = W - padL - padR;
      const plotH = H - padT - padB;
      const n = spec.labels.length;

      let svgInner = '';
      let hoverGeom = null;

      if (isDonut) {
        // Aggregate each series total (or if single series, each label slice)
        const slices = spec.series.length > 1
          ? activeIndices.map((si) => ({
            label: spec.series[si].name,
            value: spec.series[si].data.reduce((a, b) => a + Math.max(0, b), 0),
            color: col(si),
          }))
          : spec.labels.map((lb, li) => ({
            label: lb,
            value: Math.max(0, spec.series[activeIndices[0]].data[li] || 0),
            color: pal[li % pal.length],
          }));
        const total = slices.reduce((a, b) => a + b.value, 0) || 1;
        const cx = 190, cy = H / 2, rOuter = 94, rInner = state.type === 'pie' ? 0 : 56;
        let angle = -Math.PI / 2;
        slices.forEach((sl, idx) => {
          const frac = sl.value / total;
          const sweep = Math.max(0.002, frac * Math.PI * 2);
          const a1 = angle, a2 = angle + sweep;
          angle = a2;
          const large = sweep > Math.PI ? 1 : 0;
          const x1 = cx + rOuter * Math.cos(a1), y1 = cy + rOuter * Math.sin(a1);
          const x2 = cx + rOuter * Math.cos(a2), y2 = cy + rOuter * Math.sin(a2);
          const x3 = cx + rInner * Math.cos(a2), y3 = cy + rInner * Math.sin(a2);
          const x4 = cx + rInner * Math.cos(a1), y4 = cy + rInner * Math.sin(a1);
          const dPath = rInner > 0
            ? `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rOuter} ${rOuter} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${x3.toFixed(1)} ${y3.toFixed(1)} A ${rInner} ${rInner} 0 ${large} 0 ${x4.toFixed(1)} ${y4.toFixed(1)} Z`
            : `M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rOuter} ${rOuter} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`;
          svgInner += `<path class="miv-slice" data-slice="${idx}" d="${dPath}" fill="${esc(sl.color)}" fill-opacity="0.88" stroke="var(--bg-raised, #fff)" stroke-width="2"><title>${esc(sl.label)}: ${esc(formatNum(sl.value))}${spec.unit ? ' ' + esc(spec.unit) : ''} (${(frac * 100).toFixed(1)}%)</title></path>`;
        });
        if (rInner > 0) {
          svgInner += `<text x="${cx}" y="${cy - 4}" text-anchor="middle" class="miv-donut-total">${esc(formatNum(total))}</text>`;
          svgInner += `<text x="${cx}" y="${cy + 16}" text-anchor="middle" class="miv-donut-sub">${esc(spec.unit || '合计')}</text>`;
        }
        // Right side breakdown legend
        const legX = 336;
        const stepY = Math.min(28, Math.max(20, (H - 36) / Math.max(1, slices.length)));
        const startY = Math.max(24, (H - stepY * slices.length) / 2 + 12);
        slices.slice(0, 9).forEach((sl, idx) => {
          const y = startY + idx * stepY;
          const pct = ((sl.value / total) * 100).toFixed(1) + '%';
          svgInner += `<g transform="translate(${legX}, ${y.toFixed(1)})">` +
            `<circle cx="5" cy="-4" r="4.5" fill="${esc(sl.color)}"/>` +
            `<text x="16" y="0" class="miv-dleg-name">${esc(sl.label)}</text>` +
            `<text x="230" y="0" text-anchor="end" class="miv-dleg-val">${esc(formatNum(sl.value))}</text>` +
            `<text x="300" y="0" text-anchor="end" class="miv-dleg-pct">${pct}</text></g>`;
        });
      } else {
        let maxVal = 0;
        for (const si of activeIndices) {
          for (let j = 0; j < n; j++) {
            const v = spec.series[si].data[j] || 0;
            if (v > maxVal) maxVal = v;
          }
        }
        const yMax = niceCeiling(maxVal * 1.08);
        const ticks = 4;
        const xAt = (i) => {
          if (state.type === 'bar') return padL + ((i + 0.5) / n) * plotW;
          return n <= 1 ? padL + plotW / 2 : padL + (i / (n - 1)) * plotW;
        };
        const yAt = (v) => padT + plotH - (Math.max(0, v) / yMax) * plotH;

        // Defs gradients for area fills
        let defs = '<defs>';
        for (const si of activeIndices) {
          const c = col(si);
          defs += `<linearGradient id="${cid}_g${si}" x1="0" y1="0" x2="0" y2="1">` +
            `<stop offset="0%" stop-color="${esc(c)}" stop-opacity="${dark ? '0.32' : '0.22'}"/>` +
            `<stop offset="100%" stop-color="${esc(c)}" stop-opacity="0.01"/>` +
            `</linearGradient>`;
        }
        defs += '</defs>';
        svgInner += defs;

        // Horizontal gridlines & Y ticks
        for (let t = 0; t <= ticks; t++) {
          const val = (yMax / ticks) * t;
          const y = yAt(val);
          const isBase = t === 0;
          svgInner += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="${isBase ? 'miv-axis-base' : 'miv-grid-line'}"/>`;
          svgInner += `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" class="miv-axis-txt">${esc(formatNum(val))}</text>`;
        }

        // X axis labels (smart skip when many points)
        const maxLabels = 12;
        const labelStep = n > maxLabels ? Math.ceil(n / maxLabels) : 1;
        for (let i = 0; i < n; i++) {
          if (i % labelStep !== 0 && i !== n - 1) continue;
          const x = xAt(i);
          const anchor = i === 0 && state.type !== 'bar' ? 'start' : (i === n - 1 && state.type !== 'bar' ? 'end' : 'middle');
          svgInner += `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" class="miv-axis-txt">${esc(spec.labels[i])}</text>`;
        }

        if (state.type === 'bar') {
          const groupW = (plotW / n) * 0.72;
          const k = activeIndices.length;
          const gap = k > 1 ? Math.min(4, groupW * 0.08) : 0;
          const barW = Math.max(4, Math.min(34, (groupW - gap * (k - 1)) / k));
          const totalW = barW * k + gap * (k - 1);
          for (let i = 0; i < n; i++) {
            const startX = xAt(i) - totalW / 2;
            activeIndices.forEach((si, j) => {
              const v = spec.series[si].data[i] || 0;
              const y = yAt(v);
              const bh = Math.max(0, padT + plotH - y);
              const bx = startX + j * (barW + gap);
              const rx = Math.min(4, barW / 2);
              svgInner += `<rect class="miv-bar" data-idx="${i}" x="${bx.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="${rx.toFixed(1)}" fill="${esc(col(si))}" fill-opacity="0.88"/>`;
            });
          }
        } else {
          // Area fills first (back-to-front so strokes sit cleanly on top)
          if (state.type === 'area') {
            for (const si of activeIndices) {
              const pts = spec.labels.map((_, i) => ({ x: xAt(i), y: yAt(spec.series[si].data[i] || 0) }));
              const lineD = monotonePath(pts);
              const baseY = (padT + plotH).toFixed(1);
              const areaD = `${lineD} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY} L ${pts[0].x.toFixed(1)} ${baseY} Z`;
              svgInner += `<path d="${areaD}" fill="url(#${cid}_g${si})"/>`;
            }
          }
          // Strokes
          for (const si of activeIndices) {
            const pts = spec.labels.map((_, i) => ({ x: xAt(i), y: yAt(spec.series[si].data[i] || 0) }));
            const lineD = monotonePath(pts);
            svgInner += `<path d="${lineD}" fill="none" stroke="${esc(col(si))}" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/>`;
          }
        }

        // Crosshair + hover dots layer (populated dynamically on mousemove)
        svgInner += `<g class="miv-hover-layer" hidden><line class="miv-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}"/></g>`;
        hoverGeom = { W, H, padL, padR, padT, plotW, plotH, n, xAt, yAt, activeIndices, col };
      }

      // Compute dynamic footer KPIs across active series
      const colSums = new Array(n).fill(0);
      let grandTotal = 0;
      for (const si of activeIndices) {
        for (let i = 0; i < n; i++) {
          const v = spec.series[si].data[i] || 0;
          colSums[i] += v;
          grandTotal += v;
        }
      }
      const avg = n > 0 ? grandTotal / n : 0;
      let peakIdx = 0;
      for (let i = 1; i < n; i++) if (colSums[i] > colSums[peakIdx]) peakIdx = i;
      const unitShort = spec.unit ? ' ' + spec.unit.replace(/次$/, '') : '';
      const totalLabel = spec.summaryLabel || (n === 12 ? '年度总量' : '合计总量');
      const avgLabel = spec.avgLabel || (n === 12 ? '月均' : '均值');
      const peakLabel = spec.peakLabel || '峰值';

      const segHtml = spec.types.length > 1
        ? '<div class="miv-seg" role="tablist" aria-label="图表形态">' +
            spec.types.map((tp) =>
              `<button type="button" class="miv-seg-btn${state.type === tp ? ' is-on' : ''}" data-miv-type="${tp}" role="tab" aria-selected="${state.type === tp}">${esc(CHART_TYPE_LABELS[tp] || tp)}</button>`
            ).join('') +
          '</div>'
        : '';

      const legendHtml = spec.series.length > 0
        ? '<div class="miv-legend" role="group" aria-label="系列筛选">' +
            spec.series.map((sr, idx) => {
              const on = !state.hidden.has(idx);
              return `<button type="button" class="miv-pill${on ? ' is-on' : ' is-off'}" data-miv-series="${idx}" aria-pressed="${on}">` +
                `<i class="miv-dot" style="background:${esc(col(idx))}"></i><span>${esc(sr.name)}</span></button>`;
            }).join('') +
          '</div>'
        : '';

      const titleHtml = spec.title ? `<div class="miv-chart-title">${esc(spec.title)}${spec.subtitle ? `<span class="miv-chart-sub">${esc(spec.subtitle)}</span>` : ''}</div>` : '';
      const noteText = [spec.unit ? '单位：' + spec.unit : '', spec.note || (!isDonut ? '悬停查看明细与环比' : '')].filter(Boolean).join(' · ');

      host.innerHTML =
        titleHtml +
        `<div class="miv-chart-bar">${segHtml}${legendHtml}</div>` +
        `<div class="miv-chart-stage">` +
          `<svg class="miv-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(spec.title || '交互图表')}">${svgInner}</svg>` +
          `<div class="miv-tooltip" hidden></div>` +
        `</div>` +
        `<div class="miv-chart-foot">` +
          `<div class="miv-kpis">` +
            `<span><em>${esc(totalLabel)}</em><b>${esc(formatNum(grandTotal) + unitShort)}</b></span>` +
            `<span><em>${esc(avgLabel)}</em><b>${esc(formatNum(avg) + unitShort)}</b></span>` +
            `<span><em>${esc(peakLabel)}</em><b>${esc(spec.labels[peakIdx])}（${esc(formatNum(colSums[peakIdx]) + unitShort)}）</b></span>` +
          `</div>` +
          (noteText ? `<div class="miv-foot-note">${esc(noteText)}</div>` : '') +
        `</div>`;

      // Bind segmented switcher & legend toggles
      host.querySelectorAll('[data-miv-type]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const tp = btn.dataset.mivType;
          if (tp && tp !== state.type) { state.type = tp; render(); }
        });
      });
      host.querySelectorAll('[data-miv-series]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.mivSeries);
          if (!Number.isInteger(idx)) return;
          if (state.hidden.has(idx)) {
            state.hidden.delete(idx);
          } else if (spec.series.length - state.hidden.size > 1) {
            state.hidden.add(idx);
          }
          render();
        });
      });

      // Bind interactive hover crosshair & tooltip for cartesian charts
      if (hoverGeom) {
        const stage = host.querySelector('.miv-chart-stage');
        const svg = host.querySelector('.miv-chart-svg');
        const hoverLayer = svg.querySelector('.miv-hover-layer');
        const crosshair = svg.querySelector('.miv-crosshair');
        const tip = host.querySelector('.miv-tooltip');

        const clearHover = () => {
          hoverLayer.setAttribute('hidden', '');
          tip.hidden = true;
          state.hoverIdx = -1;
        };
        const showHover = (idx, clientX, clientY) => {
          if (idx < 0 || idx >= hoverGeom.n) return clearHover();
          const x = hoverGeom.xAt(idx);
          crosshair.setAttribute('x1', x.toFixed(1));
          crosshair.setAttribute('x2', x.toFixed(1));
          // Remove previous dots
          hoverLayer.querySelectorAll('.miv-hdot').forEach((d) => d.remove());
          const rows = [];
          for (const si of hoverGeom.activeIndices) {
            const v = spec.series[si].data[idx] || 0;
            const prev = idx > 0 ? spec.series[si].data[idx - 1] : null;
            const deltaPct = prev != null && prev !== 0 ? ((v - prev) / Math.abs(prev)) * 100 : null;
            const c = hoverGeom.col(si);
            if (state.type !== 'bar') {
              const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
              dot.setAttribute('class', 'miv-hdot');
              dot.setAttribute('cx', x.toFixed(1));
              dot.setAttribute('cy', hoverGeom.yAt(v).toFixed(1));
              dot.setAttribute('r', '4.2');
              dot.setAttribute('fill', c);
              dot.setAttribute('stroke', 'var(--bg-raised, #fff)');
              dot.setAttribute('stroke-width', '2');
              hoverLayer.appendChild(dot);
            }
            const deltaHtml = deltaPct != null
              ? `<em class="miv-delta ${deltaPct >= 0 ? 'is-up' : 'is-dn'}">${deltaPct >= 0 ? '+' : ''}${deltaPct.toFixed(1)}%</em>`
              : '';
            rows.push(`<div class="miv-tip-row"><i class="miv-dot" style="background:${esc(c)}"></i><span>${esc(spec.series[si].name)}</span><b>${esc(formatNum(v))}</b>${deltaHtml}</div>`);
          }
          hoverLayer.removeAttribute('hidden');
          tip.innerHTML = `<div class="miv-tip-head">${esc(spec.labels[idx])}${spec.unit ? `<span>${esc(spec.unit)}</span>` : ''}</div>${rows.join('')}`;
          tip.hidden = false;
          const sr = stage.getBoundingClientRect();
          const relX = clientX - sr.left;
          const relY = clientY - sr.top;
          const tw = tip.offsetWidth || 168;
          const th = tip.offsetHeight || 80;
          const left = relX + 14 + tw > sr.width ? Math.max(8, relX - tw - 14) : Math.max(8, relX + 14);
          const top = Math.max(6, Math.min(sr.height - th - 6, relY - th / 2));
          tip.style.left = left + 'px';
          tip.style.top = top + 'px';
        };

        svg.addEventListener('pointermove', (e) => {
          const rect = svg.getBoundingClientRect();
          if (!rect.width) return;
          const svgX = ((e.clientX - rect.left) / rect.width) * hoverGeom.W;
          if (svgX < hoverGeom.padL - 10 || svgX > hoverGeom.W - hoverGeom.padR + 10) return clearHover();
          let best = 0, bestDist = Infinity;
          for (let i = 0; i < hoverGeom.n; i++) {
            const dist = Math.abs(hoverGeom.xAt(i) - svgX);
            if (dist < bestDist) { bestDist = dist; best = i; }
          }
          state.hoverIdx = best;
          showHover(best, e.clientX, e.clientY);
        });
        svg.addEventListener('pointerleave', clearHover);
      }
    }

    host._mivRerender = render;
    render();
  }

  /* ==================== 2. 离线零依赖 Mermaid SVG 渲染器 ==================== */
  function parseMermaidPie(lines) {
    let title = '';
    const items = [];
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l || l.startsWith('%%')) continue;
      const tm = /^title\s+(.+)$/i.exec(l);
      if (tm) { title = tm[1].trim(); continue; }
      const pm = /^"([^"]+)"\s*:\s*([0-9.]+)$/.exec(l);
      if (pm) items.push({ label: pm[1], value: Number(pm[2]) || 0 });
    }
    if (!items.length) return null;
    return {
      title,
      type: 'donut',
      types: ['donut', 'bar'],
      labels: items.map((x) => x.label),
      series: [{ name: title || '占比', data: items.map((x) => x.value) }],
    };
  }

  function renderMermaidSequence(lines) {
    const participants = [];
    const pMap = new Map();
    const ensureP = (id, label) => {
      const key = id.trim();
      if (!pMap.has(key)) {
        const entry = { id: key, label: (label || key).trim() };
        pMap.set(key, entry);
        participants.push(entry);
      } else if (label) {
        pMap.get(key).label = label.trim();
      }
      return pMap.get(key);
    };
    const steps = [];
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i].trim();
      if (!l || l.startsWith('%%') || /^(?:autonumber|activate|deactivate|end|loop|alt|else|opt|rect)\b/i.test(l)) continue;
      const pm = /^(?:participant|actor)\s+([^\s]+)(?:\s+as\s+(.+))?$/i.exec(l);
      if (pm) { ensureP(pm[1], pm[2] || pm[1]); continue; }
      const nm = /^Note\s+(?:over|left of|right of)\s+([^:]+):\s*(.+)$/i.exec(l);
      if (nm) {
        const targets = nm[1].split(',').map((s) => ensureP(s.trim()).id);
        steps.push({ kind: 'note', targets, text: nm[2].trim() });
        continue;
      }
      const em = /^([^\s:-]+)\s*(-->>|->>|-->|->|--x|-x)\s*([^\s:]+)\s*:\s*(.*)$/.exec(l);
      if (em) {
        const from = ensureP(em[1]).id;
        const to = ensureP(em[3]).id;
        steps.push({ kind: 'msg', from, to, dashed: em[2].startsWith('--'), text: em[4].trim() });
      }
    }
    if (participants.length < 2 || !steps.length) return null;

    const colW = Math.max(132, Math.min(188, Math.floor(680 / participants.length)));
    const padX = 36, padY = 24, boxH = 36, stepH = 48;
    const W = padX * 2 + (participants.length - 1) * colW + 120;
    const H = padY * 2 + boxH * 2 + steps.length * stepH + 28;
    const xOf = (id) => {
      const idx = participants.findIndex((p) => p.id === id);
      return padX + 60 + Math.max(0, idx) * colW;
    };
    const cid = nextUid('msq');
    let out = `<svg class="miv-diagram-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="时序图">` +
      `<defs><marker id="${cid}_arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="var(--text-2, #57534e)"/></marker></defs>`;

    const topY = padY, botY = H - padY - boxH;
    // Lifelines
    participants.forEach((p) => {
      const cx = xOf(p.id);
      out += `<line x1="${cx}" y1="${topY + boxH}" x2="${cx}" y2="${botY}" class="miv-seq-life"/>`;
    });
    // Participant header & footer boxes
    participants.forEach((p) => {
      const cx = xOf(p.id);
      const bw = Math.min(colW - 14, Math.max(88, p.label.length * 11 + 28));
      [topY, botY].forEach((y) => {
        out += `<rect x="${(cx - bw / 2).toFixed(1)}" y="${y}" width="${bw}" height="${boxH}" rx="9" class="miv-node-box"/>`;
        out += `<text x="${cx}" y="${y + 22}" text-anchor="middle" class="miv-node-lbl">${esc(p.label)}</text>`;
      });
    });
    // Steps
    steps.forEach((st, idx) => {
      const y = topY + boxH + 34 + idx * stepH;
      if (st.kind === 'note') {
        const xs = st.targets.map(xOf);
        const minX = Math.min(...xs) - 52, maxX = Math.max(...xs) + 52;
        const w = Math.max(120, maxX - minX);
        out += `<rect x="${minX.toFixed(1)}" y="${y - 16}" width="${w.toFixed(1)}" height="28" rx="6" class="miv-seq-note"/>`;
        out += `<text x="${((minX + w / 2)).toFixed(1)}" y="${y + 2}" text-anchor="middle" class="miv-edge-lbl">${esc(st.text)}</text>`;
      } else {
        const x1 = xOf(st.from), x2 = xOf(st.to);
        const dash = st.dashed ? ' stroke-dasharray="5 4"' : '';
        if (x1 === x2) {
          out += `<path d="M ${x1} ${y - 6} H ${x1 + 38} V ${y + 12} H ${x1 + 2}" fill="none" class="miv-edge-path"${dash} marker-end="url(#${cid}_arr)"/>`;
          if (st.text) out += `<text x="${x1 + 44}" y="${y + 6}" class="miv-edge-lbl">${esc(st.text)}</text>`;
        } else {
          const dir = x2 > x1 ? 1 : -1;
          out += `<line x1="${x1}" y1="${y}" x2="${x2 - dir * 2}" y2="${y}" class="miv-edge-path"${dash} marker-end="url(#${cid}_arr)"/>`;
          if (st.text) {
            const mx = (x1 + x2) / 2;
            const pillW = Math.min(Math.abs(x2 - x1) - 16, Math.max(44, st.text.length * 9.5 + 16));
            out += `<rect x="${(mx - pillW / 2).toFixed(1)}" y="${y - 22}" width="${pillW.toFixed(1)}" height="18" rx="4" class="miv-lbl-bg"/>`;
            out += `<text x="${mx.toFixed(1)}" y="${y - 9}" text-anchor="middle" class="miv-edge-lbl">${esc(st.text)}</text>`;
          }
        }
      }
    });
    return out + '</svg>';
  }

  function parseNodeToken(token, nodesMap, order) {
    const t = token.trim();
    if (!t) return null;
    if (t === '[*]') {
      const id = '__state_star_' + order.length;
      nodesMap.set(id, { id, label: '●', shape: 'circle' });
      order.push(id);
      return id;
    }
    const patterns = [
      [/^([A-Za-z0-9_.-]+)\(\[([^\]]+)\]\)$/, 'pill'],
      [/^([A-Za-z0-9_.-]+)\[\(([^)]+)\)\]$/, 'db'],
      [/^([A-Za-z0-9_.-]+)\(\(([^)]+)\)\)$/, 'circle'],
      [/^([A-Za-z0-9_.-]+)\{([^}]+)\}$/, 'diamond'],
      [/^([A-Za-z0-9_.-]+)\(([^)]+)\)$/, 'round'],
      [/^([A-Za-z0-9_.-]+)\[([^\]]+)\]$/, 'rect'],
      [/^([A-Za-z0-9_.-]+)$/, null],
    ];
    for (const [re, shape] of patterns) {
      const m = re.exec(t);
      if (!m) continue;
      const id = m[1];
      const rawLbl = m[2] != null ? m[2].trim().replace(/^["']|["']$/g, '') : '';
      if (!nodesMap.has(id)) {
        nodesMap.set(id, { id, label: rawLbl || id, shape: shape || 'rect' });
        order.push(id);
      } else if (rawLbl) {
        const cur = nodesMap.get(id);
        cur.label = rawLbl;
        if (shape) cur.shape = shape;
      }
      return id;
    }
    return null;
  }

  function renderMermaidFlow(lines, isState) {
    const header = lines[0].trim();
    const dirMatch = /\b(LR|RL|TD|TB|BT)\b/i.exec(header);
    const dir = (dirMatch ? dirMatch[1].toUpperCase() : 'TD');
    const horizontal = dir === 'LR' || dir === 'RL';
    const nodesMap = new Map();
    const order = [];
    const edges = [];
    const subgraphs = [];
    const nodeOwner = new Map();
    let activeSub = null;
    const claimSub = (nid) => {
      if (!activeSub || !nid) return;
      if (!nodeOwner.has(nid)) {
        nodeOwner.set(nid, activeSub);
        activeSub.ids.push(nid);
      }
    };

    for (let i = 1; i < lines.length; i++) {
      let l = lines[i].trim();
      if (!l || l.startsWith('%%') || /^(?:classDef|class|style|linkStyle|click)\b/i.test(l)) continue;
      l = l.replace(/;+$/, '').trim();
      const subM = /^subgraph\s+(.+)$/i.exec(l);
      if (subM) {
        const title = subM[1].trim().replace(/^[A-Za-z0-9_-]+\s*\[([^\]]+)\]$/, '$1').replace(/^["']|["']$/g, '');
        activeSub = { title, ids: [] };
        subgraphs.push(activeSub);
        continue;
      }
      if (/^end$/i.test(l)) { activeSub = null; continue; }

      if (isState) {
        const sm = /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(l);
        if (sm) {
          const from = parseNodeToken(sm[1], nodesMap, order);
          const to = parseNodeToken(sm[2], nodesMap, order);
          if (from && to) edges.push({ from, to, label: (sm[3] || '').trim(), dashed: false, thick: false });
          continue;
        }
      }

      // Split chained edges like A[Start] --> B[Mid] -->|ok| C[End]
      const edgeRe = /\s*(-->|-\.->|==>|---|--)\s*(?:\|([^|]+)\|)?\s*/g;
      const parts = [];
      const ops = [];
      let lastIdx = 0, m;
      while ((m = edgeRe.exec(l)) !== null) {
        // Handle `-- label -->` syntax
        parts.push(l.slice(lastIdx, m.index).trim());
        ops.push({ op: m[1], label: (m[2] || '').trim() });
        lastIdx = m.index + m[0].length;
      }
      if (ops.length) {
        parts.push(l.slice(lastIdx).trim());
        const resolved = [];
        for (let k = 0; k < parts.length; k++) {
          let seg = parts[k];
          let carriedLabel = '';
          // If previous op was `--` and this seg looks like `text` followed by `-->`
          if (k > 0 && ops[k - 1].op === '--' && k < ops.length && !/[[\](){}]/.test(seg)) {
            ops[k].label = (seg + ' ' + ops[k].label).trim();
            continue;
          }
          const nid = parseNodeToken(seg, nodesMap, order);
          if (nid) {
            resolved.push({ nid, opBefore: k > 0 ? ops[k - 1] : null });
            claimSub(nid);
          }
        }
        for (let k = 1; k < resolved.length; k++) {
          const op = resolved[k].opBefore || { op: '-->', label: '' };
          edges.push({
            from: resolved[k - 1].nid,
            to: resolved[k].nid,
            label: op.label || '',
            dashed: op.op === '-.->',
            thick: op.op === '==>',
          });
        }
      } else {
        const nid = parseNodeToken(l, nodesMap, order);
        if (nid) claimSub(nid);
      }
    }

    if (order.length < 1 || (!edges.length && order.length < 2)) return null;

    // Topological layer assignment (cycle-safe)
    const layer = new Map();
    order.forEach((id) => layer.set(id, 0));
    const maxIter = Math.min(order.length, 24);
    for (let it = 0; it < maxIter; it++) {
      let changed = false;
      for (const e of edges) {
        if (e.from === e.to) continue;
        const lf = layer.get(e.from) || 0;
        const lt = layer.get(e.to) || 0;
        if (lt <= lf && lf + 1 < order.length) {
          layer.set(e.to, lf + 1);
          changed = true;
        }
      }
      if (!changed) break;
    }

    // Group into layers
    const maxLayer = Math.max(0, ...Array.from(layer.values()));
    const buckets = Array.from({ length: maxLayer + 1 }, () => []);
    order.forEach((id) => buckets[layer.get(id) || 0].push(id));

    // Measure each node
    const measureW = (nd) => {
      const chars = Array.from(nd.label).reduce((acc, ch) => acc + (/[\u2e80-\uffff]/.test(ch) ? 13 : 7.5), 0);
      return Math.max(nd.shape === 'circle' ? 38 : 96, Math.min(220, Math.round(chars + 32)));
    };
    const dims = new Map();
    order.forEach((id) => {
      const nd = nodesMap.get(id);
      const w = measureW(nd);
      const h = nd.shape === 'diamond' ? 50 : nd.shape === 'circle' ? 38 : 40;
      dims.set(id, { w, h });
    });

    const maxEdgeLabelW = edges.reduce((m, e) => {
      if (!e.label) return m;
      const w = Array.from(e.label).reduce((acc, ch) => acc + (/[\u2e80-\uffff]/.test(ch) ? 11.5 : 7), 0) + 18;
      return Math.max(m, w);
    }, 0);
    const gapMain = horizontal ? Math.max(76, Math.min(138, Math.round(maxEdgeLabelW + 24))) : 56;
    const gapCross = horizontal ? 26 : 32;
    const pad = 32;
    const pos = new Map();

    // Compute layer extents along main and cross axes
    const layerCrossSizes = buckets.map((b) =>
      b.reduce((sum, id, idx) => sum + (horizontal ? dims.get(id).h : dims.get(id).w) + (idx ? gapCross : 0), 0)
    );
    const maxCross = Math.max(160, ...layerCrossSizes);
    const layerMainSizes = buckets.map((b) =>
      Math.max(40, ...b.map((id) => (horizontal ? dims.get(id).w : dims.get(id).h)))
    );

    let cursorMain = pad;
    buckets.forEach((b, li) => {
      const mainSize = layerMainSizes[li];
      const crossSize = layerCrossSizes[li];
      let cursorCross = pad + (maxCross - crossSize) / 2;
      b.forEach((id) => {
        const d = dims.get(id);
        const cx = horizontal ? cursorMain + mainSize / 2 : cursorCross + d.w / 2;
        const cy = horizontal ? cursorCross + d.h / 2 : cursorMain + mainSize / 2;
        pos.set(id, { cx, cy, w: d.w, h: d.h });
        cursorCross += (horizontal ? d.h : d.w) + gapCross;
      });
      cursorMain += mainSize + gapMain;
    });

    const W = Math.round((horizontal ? cursorMain - gapMain + pad : maxCross + pad * 2));
    const H = Math.round((horizontal ? maxCross + pad * 2 : cursorMain - gapMain + pad));
    const cid = nextUid('mfl');

    let out = `<svg class="miv-diagram-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="流程图">` +
      `<defs><marker id="${cid}_arr" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="var(--text-2, #57534e)"/></marker></defs>`;

    // Subgraph containers
    subgraphs.forEach((sg) => {
      const pts = sg.ids.map((id) => pos.get(id)).filter(Boolean);
      if (!pts.length) return;
      const x1 = Math.min(...pts.map((p) => p.cx - p.w / 2)) - 14;
      const y1 = Math.min(...pts.map((p) => p.cy - p.h / 2)) - 26;
      const x2 = Math.max(...pts.map((p) => p.cx + p.w / 2)) + 14;
      const y2 = Math.max(...pts.map((p) => p.cy + p.h / 2)) + 14;
      out += `<rect x="${x1.toFixed(1)}" y="${y1.toFixed(1)}" width="${(x2 - x1).toFixed(1)}" height="${(y2 - y1).toFixed(1)}" rx="12" class="miv-subgraph"/>`;
      if (sg.title) out += `<text x="${(x1 + 12).toFixed(1)}" y="${(y1 + 17).toFixed(1)}" class="miv-sub-lbl">${esc(sg.title)}</text>`;
    });

    // Edges
    edges.forEach((e) => {
      const a = pos.get(e.from), b = pos.get(e.to);
      if (!a || !b) return;
      let sx, sy, tx, ty, dPath, lx, ly;
      if (horizontal) {
        const forward = b.cx >= a.cx;
        sx = a.cx + (forward ? a.w / 2 : -a.w / 2);
        sy = a.cy;
        tx = b.cx + (forward ? -b.w / 2 - 2 : b.w / 2 + 2);
        ty = b.cy;
        const mx = (sx + tx) / 2;
        dPath = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${mx.toFixed(1)} ${sy.toFixed(1)}, ${mx.toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
        lx = mx; ly = (sy + ty) / 2;
      } else {
        const forward = b.cy >= a.cy;
        sx = a.cx;
        sy = a.cy + (forward ? a.h / 2 : -a.h / 2);
        tx = b.cx;
        ty = b.cy + (forward ? -b.h / 2 - 2 : b.h / 2 + 2);
        const my = (sy + ty) / 2;
        dPath = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${my.toFixed(1)}, ${tx.toFixed(1)} ${my.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
        lx = (sx + tx) / 2; ly = my;
      }
      const dash = e.dashed ? ' stroke-dasharray="5 4"' : '';
      const sw = e.thick ? ' stroke-width="2.4"' : '';
      out += `<path d="${dPath}" fill="none" class="miv-edge-path"${dash}${sw} marker-end="url(#${cid}_arr)"/>`;
      if (e.label) {
        const pw = Math.max(32, e.label.length * 9 + 14);
        out += `<rect x="${(lx - pw / 2).toFixed(1)}" y="${(ly - 10).toFixed(1)}" width="${pw.toFixed(1)}" height="19" rx="5" class="miv-lbl-bg"/>`;
        out += `<text x="${lx.toFixed(1)}" y="${(ly + 3.5).toFixed(1)}" text-anchor="middle" class="miv-edge-lbl">${esc(e.label)}</text>`;
      }
    });

    // Nodes
    order.forEach((id) => {
      const nd = nodesMap.get(id);
      const p = pos.get(id);
      if (!nd || !p) return;
      const x = p.cx - p.w / 2, y = p.cy - p.h / 2;
      if (nd.shape === 'diamond') {
        const pts = `${p.cx},${y} ${x + p.w},${p.cy} ${p.cx},${y + p.h} ${x},${p.cy}`;
        out += `<polygon points="${pts}" class="miv-node-box is-decision"/>`;
      } else if (nd.shape === 'circle') {
        out += `<circle cx="${p.cx}" cy="${p.cy}" r="${Math.min(p.w, p.h) / 2}" class="miv-node-box is-accent"/>`;
      } else if (nd.shape === 'pill') {
        out += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${p.w}" height="${p.h}" rx="${p.h / 2}" class="miv-node-box is-accent"/>`;
      } else if (nd.shape === 'db') {
        out += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${p.w}" height="${p.h}" rx="11" class="miv-node-box is-db"/>`;
      } else {
        out += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${p.w}" height="${p.h}" rx="${nd.shape === 'round' ? 14 : 9}" class="miv-node-box"/>`;
      }
      out += `<text x="${p.cx.toFixed(1)}" y="${(p.cy + 4.5).toFixed(1)}" text-anchor="middle" class="miv-node-lbl">${esc(nd.label)}</text>`;
    });

    return out + '</svg>';
  }

  function renderMermaidToHost(host, source) {
    const lines = String(source || '').split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (!lines.length) return false;
    const head = lines[0].trim();
    if (/^pie\b/i.test(head)) {
      const spec = parseMermaidPie(lines);
      if (!spec) return false;
      mountInteractiveChart(host, spec);
      return true;
    }
    if (/^sequenceDiagram\b/i.test(head)) {
      const svg = renderMermaidSequence(lines);
      if (!svg) return false;
      host.innerHTML = '<div class="miv-diagram-wrap">' + svg + '</div>';
      return true;
    }
    if (/^(?:flowchart|graph)\b/i.test(head) || /^stateDiagram(?:-v2)?\b/i.test(head)) {
      const svg = renderMermaidFlow(lines, /^stateDiagram/i.test(head));
      if (!svg) return false;
      host.innerHTML = '<div class="miv-diagram-wrap">' + svg + '</div>';
      return true;
    }
    return false;
  }

  /* ==================== 3. 严格清洗的矢量 SVG 渲染 ==================== */
  function sanitizeSvg(raw) {
    if (typeof DOMParser === 'undefined') return '';
    const text = String(raw || '').trim();
    const start = text.indexOf('<svg');
    const end = text.lastIndexOf('</svg>');
    if (start < 0 || end < start) return '';
    const slice = text.slice(start, end + 6);
    let doc;
    try { doc = new DOMParser().parseFromString(slice, 'image/svg+xml'); } catch (_) { return ''; }
    const svg = doc && doc.documentElement;
    if (!svg || svg.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) return '';
    const blockedTags = new Set(['script', 'foreignobject', 'iframe', 'object', 'embed', 'applet', 'audio', 'video', 'meta', 'link', 'base', 'form']);
    const walk = (el) => {
      const children = Array.from(el.children || []);
      for (const ch of children) {
        if (blockedTags.has(ch.nodeName.toLowerCase())) { ch.remove(); continue; }
        walk(ch);
      }
      for (const attr of Array.from(el.attributes || [])) {
        const name = attr.name.toLowerCase();
        const val = String(attr.value || '').trim();
        if (name.startsWith('on')) { el.removeAttribute(attr.name); continue; }
        if ((name === 'href' || name === 'xlink:href' || name === 'src') && !val.startsWith('#')) {
          el.removeAttribute(attr.name); continue;
        }
        if (/javascript:|data:\s*text\/html|url\(\s*['"]?\s*https?:/i.test(val)) {
          el.removeAttribute(attr.name);
        }
      }
    };
    walk(svg);
    if (!svg.getAttribute('viewBox') && svg.getAttribute('width') && svg.getAttribute('height')) {
      const w = parseFloat(svg.getAttribute('width')), h = parseFloat(svg.getAttribute('height'));
      if (w > 0 && h > 0) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    }
    svg.style.maxWidth = '100%';
    svg.style.height = 'auto';
    svg.style.display = 'block';
    svg.style.margin = '0 auto';
    return new XMLSerializer().serializeToString(svg);
  }

  /* ==================== 4. 沙箱交互 HTML/SVG/Canvas 组件（mh-widget / widget / html 预览） ==================== */
  function buildWidgetSrcdoc(rawHtml, frameId) {
    const tk = currentThemeTokens();
    const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";
    const themeVarsCss =
      `:root,html[data-theme]{--bg:${tk.bg};--bg-card:${tk.bgCard};--bg-inset:${tk.bgInset};--text:${tk.text};--text-1:${tk.text};--text-2:${tk.text2};--text-3:${tk.text3};--line:${tk.line};--line-strong:${tk.lineStrong};--accent:${tk.accent};--accent-soft:${tk.accentSoft};--ok:${tk.ok};--err:${tk.err};--font-sans:${tk.fontSans};--font-mono:${tk.fontMono};color-scheme:${tk.theme};}` +
      `*,*::before,*::after{box-sizing:border-box;}` +
      `html,body{margin:0;padding:0;background:transparent;color:var(--text);font-family:var(--font-sans);font-size:13.5px;line-height:1.55;-webkit-font-smoothing:antialiased;overflow-x:hidden;}` +
      `body{padding:16px 18px;}`;
    const bridgeScript = `(function(){` +
      `var fid=${JSON.stringify(frameId)};` +
      `function postH(){try{var b=document.body,d=document.documentElement;if(!b)return;var h=Math.ceil(Math.max(b.scrollHeight,b.offsetHeight,d?d.scrollHeight:0));parent.postMessage({type:'mh-widget-resize',id:fid,height:h},'*');}catch(_){}}` +
      `function postAct(act,text,label){try{var s=String(text==null?'':text).trim();if(!s)return;var msg={type:'huixin-ui:action',frameId:fid,action:act,text:s};if(label!=null&&String(label).trim())msg.label=String(label).trim().slice(0,80);parent.postMessage(msg,'*');}catch(_){}}` +
      `var sdk={fill:function(t,l){postAct('fill',t,l);},prompt:function(t,l){postAct('prompt',t,l);},toast:function(t){postAct('toast',t);}};` +
      `Object.defineProperty(sdk,'theme',{enumerable:true,get:function(){return document.documentElement.dataset.theme||'dark';}});` +
      `window.HuixinUI=Object.freeze(sdk);window.huixinUi=window.HuixinUI;` +
      `window.addEventListener('message',function(e){var m=e.data;if(!m||m.type!=='mh-widget-theme'||!m.tokens)return;var t=m.tokens,r=document.documentElement;r.dataset.theme=t.theme;r.style.colorScheme=t.theme;var map={bg:'--bg',bgCard:'--bg-card',bgInset:'--bg-inset',text:'--text',text2:'--text-2',text3:'--text-3',line:'--line',lineStrong:'--line-strong',accent:'--accent',accentSoft:'--accent-soft',ok:'--ok',err:'--err'};for(var k in map){if(t[k])r.style.setProperty(map[k],t[k]);}r.style.setProperty('--text-1',t.text||'');try{window.dispatchEvent(new CustomEvent('huixin:themechange',{detail:{theme:t.theme,tokens:t}}));}catch(_){}postH();});` +
      `if(typeof ResizeObserver==='function'){var ro=new ResizeObserver(postH);document.addEventListener('DOMContentLoaded',function(){if(document.body)ro.observe(document.body);postH();});if(document.body)ro.observe(document.body);}` +
      `window.addEventListener('load',postH);setTimeout(postH,60);setTimeout(postH,240);` +
      `})();`;

    const trimmed = String(rawHtml || '').trim();
    const prelude = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><style id="mh-widget-tokens">${themeVarsCss}</style><script>${bridgeScript}<\/script>`;

    if (/<!doctype\s+html|<html[\s>]/i.test(trimmed)) {
      let doc = trimmed.replace(/<html([^>]*)>/i, (_, attrs) => `<html${attrs} data-theme="${tk.theme}">`);
      if (/<head[\s>]/i.test(doc)) {
        doc = doc.replace(/<head([^>]*)>/i, `<head$1>${prelude}`);
      } else {
        doc = doc.replace(/<html([^>]*)>/i, `<html$1><head>${prelude}</head>`);
      }
      return doc;
    }
    return `<!doctype html><html lang="zh-CN" data-theme="${tk.theme}"><head>${prelude}</head><body>${trimmed}</body></html>`;
  }

  function mountWidgetFrame(host, rawHtml, opts) {
    const frameId = nextUid('mwf');
    const minH = (opts && opts.minHeight) || 120;
    const maxH = (opts && opts.maxHeight) || 880;
    const iframe = document.createElement('iframe');
    iframe.className = 'miv-frame';
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', '交互视觉组件');
    iframe.style.height = minH + 'px';
    iframe.srcdoc = buildWidgetSrcdoc(rawHtml, frameId);
    host.innerHTML = '';
    host.appendChild(iframe);
    frameRegistry.set(frameId, { iframe, host, minH, maxH });
    return frameId;
  }

  // Receive auto-height and safe fill-only action messages strictly matched to registered iframes
  window.addEventListener('message', (e) => {
    const m = e && e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'mh-widget-resize' && typeof m.id === 'string') {
      const entry = frameRegistry.get(m.id);
      if (!entry || !entry.iframe || !entry.iframe.isConnected) {
        if (entry) frameRegistry.delete(m.id);
        return;
      }
      if (entry.iframe.contentWindow !== e.source) return;
      const rawH = Number(m.height);
      if (!Number.isFinite(rawH) || rawH <= 0) return;
      const clamped = Math.max(entry.minH, Math.min(entry.maxH, Math.ceil(rawH)));
      if (entry.iframe.style.height !== clamped + 'px') {
        entry.iframe.style.height = clamped + 'px';
      }
      return;
    }
    if (m.type === 'huixin-ui:action' && typeof m.frameId === 'string') {
      const entry = frameRegistry.get(m.frameId);
      if (!entry || !entry.iframe || !entry.iframe.isConnected) {
        if (entry) frameRegistry.delete(m.frameId);
        return;
      }
      if (entry.iframe.contentWindow !== e.source) return;
      // Strict security guardrail: sandboxed widgets may ONLY fill/prompt composer text or show info toast — never auto-send
      if ((m.action !== 'fill' && m.action !== 'prompt' && m.action !== 'toast') || typeof m.text !== 'string') return;
      const text = m.text.trim();
      const maxLen = m.action === 'toast' ? 160 : 4000;
      if (!text || text.length > maxLen) return;
      const now = Date.now();
      if (now - (entry.lastActionAt || 0) < 500) return;
      entry.lastActionAt = now;
      if (m.action === 'toast') {
        if (typeof MH.toast === 'function') MH.toast(text, { tone: 'info' });
        return;
      }
      const label = typeof m.label === 'string' ? m.label.trim().slice(0, 80) : '';
      if (MH.intelligentUi && typeof MH.intelligentUi.fillComposer === 'function') {
        MH.intelligentUi.fillComposer(text, { intent: 'fill', source: 'widget', label });
      }
    }
  });

  // Live theme sync across all mounted charts & sandboxed widgets
  function syncAllThemes() {
    const tokens = currentThemeTokens();
    for (const [id, entry] of frameRegistry.entries()) {
      if (!entry.iframe || !entry.iframe.isConnected) { frameRegistry.delete(id); continue; }
      try {
        entry.iframe.contentWindow && entry.iframe.contentWindow.postMessage({ type: 'mh-widget-theme', tokens }, '*');
      } catch (_) {}
    }
    if (typeof document !== 'undefined') {
      document.querySelectorAll('.miv-stage[data-miv-kind="chart"]').forEach((stage) => {
        if (typeof stage._mivRerender === 'function') stage._mivRerender();
      });
    }
  }
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
    new MutationObserver(syncAllThemes).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-surface', 'data-accent'],
    });
  }

  /* ==================== 5. Markdown 渲染钩子 & 卡片外壳 ==================== */
  function detectVisualKind(tag, text) {
    const t = String(tag || '').toLowerCase();
    if (UI_TAGS.has(t)) return 'ui';
    if (CHART_TAGS.has(t)) return 'chart';
    if (WIDGET_TAGS.has(t)) return 'widget';
    if (t === 'html' || t === 'htm' || t === 'xhtml') {
      const s = String(text || '');
      // 自包含页面或带样式/脚本/画布/矢量的交互 HTML 直接内嵌预览；普通教学小片段保留代码块 + 顶栏一键预览
      if (/<!doctype\s+html|<html[\s>]|<style[\s>]|<canvas[\s>]|<svg[\s>]|<script[\s>]/i.test(s)) return 'widget';
      return null;
    }
    if (t === 'svg' || t === 'xml') {
      return /<svg[\s>]/i.test(text || '') ? 'svg' : null;
    }
    if (t === 'mermaid' || t === 'mmd') {
      const first = (String(text || '').trim().split(/\r?\n/)[0] || '').trim();
      if (/^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|pie)\b/i.test(first)) return 'mermaid';
      return null;
    }
    return null;
  }

  const KIND_BADGE = {
    ui: '智能交互界面',
    chart: '交互图表',
    widget: '交互视图',
    svg: '矢量图',
    mermaid: '结构图',
  };

  function buildSourceHtml(text, kind, visible) {
    const lang = (kind === 'chart' || kind === 'ui') ? 'json' : kind === 'mermaid' ? '' : 'html';
    const hl = MH.md && typeof MH.md.highlight === 'function' && lang
      ? MH.md.highlight(text, lang)
      : esc(text);
    return '<div class="miv-src"' + (visible ? '' : ' hidden') + '><pre><code>' + hl + '</code></pre></div>';
  }

  /** Called synchronously from markdown.js codeBlockHtml(). Returns HTML string or null to fall back to normal code block. */
  function renderBlock(b, ctx, metaOut) {
    const tag = (b.info.split(/\s+/)[0] || '').replace(/^[{.]+|[}]+$/g, '').slice(0, 24).toLowerCase();
    const kind = detectVisualKind(tag, b.text);
    if (!kind) return null;

    // While still streaming (`b.open === true`), show a calm non-jarring building placeholder
    if (b.open) {
      const lines = (b.text || '').split('\n').length;
      if (metaOut) {
        metaOut.openCode = false;
      }
      return '<div class="miv-card is-streaming" data-miv-kind="' + kind + '">' +
        '<div class="miv-building"><span class="miv-pulse" aria-hidden="true"></span>' +
        '<span>正在生成' + esc(KIND_BADGE[kind] || '交互视图') + '…</span>' +
        '<em class="tnum">' + lines + ' 行</em></div></div>';
    }

    // Validate JSON/SVG before committing to visual card; invalid payloads fall back cleanly to normal code block
    if (kind === 'ui' && !(MH.intelligentUi && MH.intelligentUi.parseSpec(b.text))) return null;
    if (kind === 'chart' && !parseChartSpec(b.text)) return null;
    if (kind === 'svg' && !/<svg[\s>][\s\S]*<\/svg>/i.test(b.text)) return null;

    const srcKey = rememberSource(kind, b.text);
    const uiMeta = kind === 'ui' && MH.intelligentUi && typeof MH.intelligentUi.getHeaderMeta === 'function'
      ? MH.intelligentUi.getHeaderMeta(b.text) : null;
    const plainMode = kind === 'ui' && MH.model && MH.model.settings && MH.model.settings.intelligentUiMode === 'plain';
    const initMode = plainMode ? 'code' : 'preview';
    const tagInner = uiMeta ? (icon(uiMeta.icon, 'ic-xs') + '<span>' + esc(uiMeta.label) + '</span>') : esc(KIND_BADGE[kind] || '交互视图');
    const segHtml = plainMode
      ? '<button type="button" class="miv-plain-expand" data-action="miv-mode" data-mode="preview">' + icon('eye', 'ic-xs') + '<span>以交互界面展开</span></button>'
      : '<div class="miv-mode-seg">' +
          '<button type="button" class="is-on" data-action="miv-mode" data-mode="preview">' + (kind === 'ui' ? '界面' : '预览') + '</button>' +
          '<button type="button" data-action="miv-mode" data-mode="code">源码</button>' +
        '</div>';

    return '<div class="miv-card" data-miv-kind="' + kind + '" data-miv-key="' + esc(srcKey) + '" data-miv-mode="' + initMode + '" data-miv-init="' + initMode + '">' +
      '<div class="miv-head">' +
        '<span class="miv-kind-tag">' + tagInner + '</span>' +
        '<div class="miv-toolbar" role="toolbar" aria-label="视图操作">' +
          segHtml +
          '<button type="button" class="icon-btn icon-btn-xs" data-action="miv-expand" aria-label="放大查看" data-tip="放大查看">' + icon('expand', 'ic-sm') + '</button>' +
          '<button type="button" class="icon-btn icon-btn-xs" data-action="miv-copy" aria-label="复制源码" data-tip="复制源码">' + icon('copy', 'ic-sm') + '</button>' +
        '</div>' +
      '</div>' +
      '<div class="miv-stage" data-miv-kind="' + kind + '"' + (plainMode ? ' hidden' : '') + '></div>' +
      buildSourceHtml(b.text, kind, plainMode) +
    '</div>';
  }

  function hydrateCard(card) {
    if (!card || card.dataset.mivHydrated === '1') return;
    const kind = card.dataset.mivKind;
    const stage = card.querySelector('.miv-stage');
    if (!kind || !stage) return;
    const src = readSource(card);
    if (!src) return;
    card.dataset.mivHydrated = '1';

    if (kind === 'ui') {
      if (MH.intelligentUi && typeof MH.intelligentUi.mount === 'function' && MH.intelligentUi.mount(stage, src)) return;
    } else if (kind === 'chart') {
      const spec = parseChartSpec(src);
      if (spec) { mountInteractiveChart(stage, spec); return; }
    } else if (kind === 'widget') {
      mountWidgetFrame(stage, src);
      return;
    } else if (kind === 'svg') {
      const clean = sanitizeSvg(src);
      if (clean) { stage.innerHTML = '<div class="miv-svg-wrap">' + clean + '</div>'; return; }
    } else if (kind === 'mermaid') {
      if (renderMermaidToHost(stage, src)) return;
    }

    // Fallback to code mode if runtime render declined
    card.dataset.mivMode = 'code';
    stage.hidden = true;
    const srcEl = card.querySelector('.miv-src');
    if (srcEl) srcEl.hidden = false;
  }

  function hydrate(root) {
    const scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    if (!scope) return;
    if (scope.matches && scope.matches('.miv-card[data-miv-key]')) hydrateCard(scope);
    scope.querySelectorAll('.miv-card[data-miv-key]:not([data-miv-hydrated="1"])').forEach(hydrateCard);
  }

  // Auto-hydrate any `.miv-card` inserted via innerHTML / md.render / md.patch across the entire app
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    let hydrateScheduled = false;
    const scheduleHydrate = () => {
      if (hydrateScheduled) return;
      hydrateScheduled = true;
      const run = () => { hydrateScheduled = false; hydrate(document); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 0);
    };
    const startObserver = () => {
      if (!document.body) return;
      new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (node && node.nodeType === 1 && (node.classList?.contains('miv-card') || node.querySelector?.('.miv-card[data-miv-key]:not([data-miv-hydrated="1"])'))) {
              scheduleHydrate();
              return;
            }
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
      hydrate(document);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startObserver);
    else startObserver();
  }

  /* ==================== 6. 全局交互动作（切换源码、放大弹窗、复制、普通 HTML 块实时预览） ==================== */
  if (MH.actions) {
    MH.actions['miv-mode'] = function (btn) {
      const card = btn && btn.closest ? btn.closest('.miv-card') : null;
      if (!card) return;
      const mode = btn.dataset.mode === 'code' ? 'code' : 'preview';
      card.dataset.mivMode = mode;
      const stage = card.querySelector('.miv-stage');
      const srcEl = card.querySelector('.miv-src');
      if (stage) stage.hidden = mode === 'code';
      if (srcEl) srcEl.hidden = mode !== 'code';
      // If expanded from plain-mode single button, upgrade into standard 界面|源码 segmented toggle
      if (btn.classList && btn.classList.contains('miv-plain-expand') && mode === 'preview') {
        const seg = document.createElement('div');
        seg.className = 'miv-mode-seg';
        seg.innerHTML = '<button type="button" class="is-on" data-action="miv-mode" data-mode="preview">界面</button>' +
          '<button type="button" data-action="miv-mode" data-mode="code">源码</button>';
        btn.replaceWith(seg);
        return;
      }
      card.querySelectorAll('[data-action="miv-mode"]').forEach((b) => {
        b.classList.toggle('is-on', b.dataset.mode === mode);
      });
    };

    MH.actions['miv-copy'] = function (btn) {
      const card = btn && btn.closest ? btn.closest('.miv-card') : null;
      const src = readSource(card);
      if (!src) return;
      const copy = (MH.md && MH.md.copyText) || MH.copyText;
      if (typeof copy !== 'function') return;
      copy(src).then((ok) => {
        if (typeof MH.flashCopied === 'function') MH.flashCopied(btn, { ok });
        else if (MH.toast) MH.toast(ok ? '已复制组件源码' : '复制失败', { icon: ok ? 'check-circle' : 'alert-circle' });
      });
    };

    MH.actions['miv-expand'] = function (btn) {
      const card = btn && btn.closest ? btn.closest('.miv-card') : null;
      if (!card || typeof MH.modal !== 'function') return;
      const kind = card.dataset.mivKind || 'widget';
      const src = readSource(card);
      if (!src) return;
      MH.modal({
        className: 'miv-expand-modal',
        width: 1120,
        title: KIND_BADGE[kind] || '交互视图',
        body: '<div class="miv-modal-stage" data-miv-kind="' + esc(kind) + '"></div>',
        foot: '<button type="button" class="btn btn-secondary" data-miv-modal-copy>' + icon('copy', 'ic-sm') + '复制源码</button>' +
          '<button type="button" class="btn btn-primary" type="button" data-close>关闭</button>',
        onMount(dlg) {
          const host = dlg.querySelector('.miv-modal-stage');
          if (kind === 'ui') {
            if (MH.intelligentUi && typeof MH.intelligentUi.mount === 'function') MH.intelligentUi.mount(host, src);
          } else if (kind === 'chart') {
            const spec = parseChartSpec(src);
            if (spec) mountInteractiveChart(host, spec);
          } else if (kind === 'widget') {
            mountWidgetFrame(host, src, { minHeight: 360, maxHeight: Math.max(520, Math.round((window.innerHeight || 800) * 0.72)) });
          } else if (kind === 'svg') {
            const clean = sanitizeSvg(src);
            if (clean) host.innerHTML = '<div class="miv-svg-wrap">' + clean + '</div>';
          } else if (kind === 'mermaid') {
            renderMermaidToHost(host, src);
          }
          const copyBtn = dlg.querySelector('[data-miv-modal-copy]');
          if (copyBtn) {
            copyBtn.addEventListener('click', () => {
              const copy = (MH.md && MH.md.copyText) || MH.copyText;
              if (typeof copy === 'function') copy(src).then((ok) => MH.toast && MH.toast(ok ? '已复制源码' : '复制失败', { icon: ok ? 'check-circle' : 'alert-circle' }));
            });
          }
        },
      });
    };

    // One-click live interactive preview toggle on standard ```html code blocks
    MH.actions['preview-code'] = function (btn) {
      const block = btn && btn.closest ? btn.closest('.code-block') : null;
      if (!block) return;
      const pre = block.querySelector(':scope > pre');
      const code = pre && pre.querySelector('code');
      if (!code) return;
      const raw = code.textContent || '';
      let previewWrap = block.querySelector(':scope > .miv-code-preview');
      const showing = block.classList.toggle('is-previewing');
      btn.setAttribute('aria-pressed', String(showing));
      btn.classList.toggle('is-on', showing);
      const lbl = btn.querySelector('.code-preview-label');
      if (lbl) lbl.textContent = showing ? '代码' : '预览';
      if (showing) {
        if (!previewWrap) {
          previewWrap = document.createElement('div');
          previewWrap.className = 'miv-code-preview';
          block.appendChild(previewWrap);
          mountWidgetFrame(previewWrap, raw, { minHeight: 160, maxHeight: 720 });
        }
        previewWrap.hidden = false;
        if (pre) pre.hidden = true;
      } else {
        if (previewWrap) previewWrap.hidden = true;
        if (pre) pre.hidden = false;
      }
    };
  }

  MH.inlineVisuals = {
    renderBlock,
    hydrate,
    parseChartSpec,
    sanitizeSvg,
    buildWidgetSrcdoc,
    syncAllThemes,
  };
})();
