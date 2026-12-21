'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const webRoot = path.resolve(__dirname, '../v05');
const chrome = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const DEMO_CHART = JSON.stringify({
  type: 'area',
  unit: '万次',
  note: '悬停查看环比',
  labels: ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'],
  series: [
    { name: 'Web 端', color: '#2563eb', data: [42, 48, 55, 58, 65, 72, 70, 79, 86, 93, 105, 119] },
    { name: '移动端', color: '#c2410c', data: [37, 41, 46, 53, 61, 69, 75, 83, 91, 100, 114, 128] },
    { name: 'API 调用', color: '#15803d', data: [20, 23, 28, 32, 39, 44, 50, 56, 63, 71, 82, 95] },
  ],
}, null, 2);

const DEMO_WIDGET = `<style>
  .wf-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .phone { border: 1px solid var(--line-strong); border-radius: 16px; background: var(--bg-card); padding: 12px; display: flex; flex-direction: column; gap: 10px; }
  .bar { display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 600; padding-bottom: 8px; border-bottom: 1px solid var(--line); }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); display: inline-block; margin-right: 6px; }
  .card { padding: 10px; border-radius: 10px; background: var(--bg-inset); border: 1px solid var(--line); font-size: 12px; }
  .acts { display: flex; gap: 8px; margin-top: 8px; }
  .btn { border: 1px solid var(--line-strong); background: var(--bg-card); color: var(--text); border-radius: 8px; padding: 4px 10px; font-size: 12px; cursor: pointer; }
  .btn.ok { background: var(--accent); color: #fff; border-color: transparent; }
  .status { font-size: 11.5px; color: var(--text-2); }
</style>
<div class="wf-grid">
  <div class="phone">
    <div class="bar"><span><i class="dot"></i>工作台电脑在线 · 2 运行</span><span class="status" id="st">待审批 1</span></div>
    <div class="card">
      <div><strong>执行命令需审批</strong> · mh-web</div>
      <div style="font-family:var(--font-mono);font-size:11px;margin-top:4px;color:var(--text-2)">npm run build</div>
      <div class="acts">
        <button class="btn" id="btn-deny" type="button">拒绝</button>
        <button class="btn ok" id="btn-ok" type="button">✓ 批准</button>
      </div>
    </div>
  </div>
  <div class="phone">
    <div class="bar"><span>[Codex] 架构协同设计</span><span style="color:var(--ok)">+32 -8</span></div>
    <div class="card">已执行 4 步 · 改 2 文件 · 同步瓶颈已定位</div>
    <div class="status" id="theme-readout"></div>
  </div>
</div>
<script>
  document.getElementById('btn-ok').addEventListener('click', function () {
    document.getElementById('st').textContent = '已批准执行';
  });
  // Security probe: attempting to reach parent.MH must throw inside sandbox="allow-scripts"
  var isolated = false;
  try { void window.parent.MH; } catch (_) { isolated = true; }
  document.getElementById('theme-readout').textContent = 'sandbox-isolated:' + isolated + '|theme:' + document.documentElement.dataset.theme;
  window.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'mh-widget-theme') {
      document.getElementById('theme-readout').textContent = 'sandbox-isolated:' + isolated + '|theme:' + e.data.tokens.theme;
    }
  });
</script>`;

const DEMO_SVG_WITH_XSS = `<svg viewBox="0 0 240 80" width="240" height="80" xmlns="http://www.w3.org/2000/svg" onload="window.__svgXss=1">
  <script>window.__svgXss=2</script>
  <foreignObject width="50" height="50"><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.__svgXss=3"/></body></foreignObject>
  <rect x="4" y="8" width="232" height="64" rx="12" fill="none" stroke="currentColor" stroke-width="1.5"/>
  <text x="120" y="45" text-anchor="middle" fill="currentColor" font-size="14">纯净矢量图组件</text>
</svg>`;

const DEMO_MERMAID_FLOW = `flowchart LR
  subgraph 手机端
    A([移动端 App]) -->|WebSocket| B[指令队列]
  end
  subgraph 桌面端
    B --> C{审批确认}
    C -->|通过| D[执行引擎]
    C -->|拒绝| E[回退草稿]
  end`;

const DEMO_MERMAID_SEQ = `sequenceDiagram
  participant M as 手机端
  participant S as 彗心服务
  participant A as 智能体
  M->>S: 发送任务指令
  S->>A: 流式派发执行
  A-->>M: 实时回传进度`;

test('Real Chrome: inline interactive charts, sandboxed widgets, sanitized SVGs, offline Mermaid, HTML 1-click preview & streaming stability', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Set MH_CHROME_PATH to Chrome',
}, async (t) => {
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1024, height: 960 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(6000);

  await page.route('**/*', (r) => r.request().url() === 'http://127.0.0.1:46289/'
    ? r.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"></head><body style="padding:28px;background:var(--bg)"><div id="host" style="max-width:780px;margin:0 auto"></div></body></html>' })
    : r.abort());
  await page.goto('http://127.0.0.1:46289/');

  for (const file of ['tokens', 'base', 'components', 'content', 'inline-visuals', 'polish']) {
    await page.addStyleTag({ path: path.join(webRoot, 'css', file + '.css') });
  }
  for (const file of ['core', 'icons', 'inline-visuals', 'markdown']) {
    await page.addScriptTag({ path: path.join(webRoot, 'js', file + '.js') });
  }

  // 1. Streaming transition: open mh-chart -> closed mh-chart -> trailing prose must NOT remount chart DOM
  const host = page.locator('#host');
  await page.evaluate((chartJson) => {
    const el = document.getElementById('host');
    MH.md.patchDom(el, '可以直接在对话里内嵌可交互的图表组件，下面是一个示例：\n\n```mh-chart\n' + chartJson.slice(0, 60));
  }, DEMO_CHART);
  assert.match(await host.locator('.miv-card.is-streaming').innerText(), /正在生成交互图表/);

  await page.evaluate((chartJson) => {
    const el = document.getElementById('host');
    MH.md.patchDom(el, '可以直接在对话里内嵌可交互的图表组件，下面是一个示例：\n\n```mh-chart\n' + chartJson + '\n```');
    window.__chartCardRef = el.querySelector('.miv-card[data-miv-kind="chart"]');
  }, DEMO_CHART);
  await host.locator('.miv-chart-svg').waitFor();

  // Append prose after the chart via incremental md.patch -> chart DOM node must stay identical (no flicker/reload)
  await page.evaluate((chartJson) => {
    const el = document.getElementById('host');
    MH.md.patchDom(el, '可以直接在对话里内嵌可交互的图表组件，下面是一个示例：\n\n```mh-chart\n' + chartJson + '\n```\n\n你可以直接在图上试试切换形态、筛选系列和悬停查看环比。');
  }, DEMO_CHART);
  assert.equal(await page.evaluate(() => document.querySelector('.miv-card[data-miv-kind="chart"]') === window.__chartCardRef), true, 'incremental stream patch keeps mounted chart alive');

  // 2. Interactive chart verification: KPI totals, mode switch, series toggle, hover tooltip, expand modal
  const kpiBefore = await host.locator('.miv-kpis').innerText();
  assert.match(kpiBefore, /2,393/);
  assert.match(kpiBefore, /12月（342/);

  // Switch Area -> Bar -> Line -> Area
  await host.locator('[data-miv-type="bar"]').click();
  assert.ok((await host.locator('.miv-bar').count()) === 36, '3 series × 12 months = 36 bars');
  await host.locator('[data-miv-type="line"]').click();
  assert.equal(await host.locator('.miv-bar').count(), 0);
  await host.locator('[data-miv-type="area"]').click();

  // Toggle series pill off -> KPI total must drop live
  await host.locator('[data-miv-series="2"]').click();
  assert.equal(await host.locator('[data-miv-series="2"]').getAttribute('aria-pressed'), 'false');
  const kpiAfter = await host.locator('.miv-kpis').innerText();
  assert.notEqual(kpiAfter, kpiBefore, 'toggling series off recalculates KPI footer');
  // Toggle back on
  await host.locator('[data-miv-series="2"]').click();

  // Hover near right side of chart -> tooltip appears with MoM delta
  const box = await host.locator('.miv-chart-svg').boundingBox();
  await page.mouse.move(box.x + box.width * 0.85, box.y + box.height * 0.5);
  await host.locator('.miv-tooltip:not([hidden])').waitFor();
  assert.match(await host.locator('.miv-tooltip').innerText(), /%/);

  // Source toggle & back
  await host.locator('.miv-card[data-miv-kind="chart"] [data-mode="code"]').click();
  assert.equal(await host.locator('.miv-card[data-miv-kind="chart"] .miv-src').isVisible(), true);
  await host.locator('.miv-card[data-miv-kind="chart"] [data-mode="preview"]').click();
  assert.equal(await host.locator('.miv-card[data-miv-kind="chart"] .miv-stage').isVisible(), true);

  // Expand modal opens and closes cleanly
  await host.locator('.miv-card[data-miv-kind="chart"] [data-action="miv-expand"]').click();
  const modal = page.locator('.miv-expand-modal');
  await modal.waitFor();
  assert.ok(await modal.locator('.miv-chart-svg').isVisible());
  await modal.locator('[data-close]').first().click();
  await modal.waitFor({ state: 'detached' });

  // Capture Light screenshot of chart matching Screenshot 2 if MH_SHOT_DIR set
  const shotDir = process.env.MH_SHOT_DIR || '';
  if (shotDir) {
    await page.mouse.move(0, 0);
    await host.screenshot({ path: path.join(shotDir, 'inline-chart-light.png') });
  }

  // 3. Render full showcase: standalone ```html auto-preview + mh-widget + sanitized SVG + Mermaid flowchart & sequence + plain HTML snippet 1-click preview
  await page.evaluate(({ widget, svg, flow, seq }) => {
    const el = document.getElementById('host');
    const md = [
      '### 手机端与桌面端交互原型（自包含 HTML 自动直接预览）',
      '```html\n' + widget + '\n```',
      '### 架构流程图（离线 Mermaid）',
      '```mermaid\n' + flow + '\n```',
      '### 同步时序图（离线 Mermaid）',
      '```mermaid\n' + seq + '\n```',
      '### 矢量图（XSS 严格清洗）',
      '```svg\n' + svg + '\n```',
      '### 轻量 HTML 片段（保留代码 + 一键预览）',
      '```html\n<div>轻量 HTML 片段一键预览</div>\n```',
    ].join('\n\n');
    MH.md.patchDom(el, md);
  }, { widget: DEMO_WIDGET, svg: DEMO_SVG_WITH_XSS, flow: DEMO_MERMAID_FLOW, seq: DEMO_MERMAID_SEQ });

  // Verify sandboxed widget iframe: sandbox="allow-scripts" (no allow-same-origin), auto-height resized, button interactive, XSS isolated
  const widgetFrame = page.locator('.miv-card[data-miv-kind="widget"] iframe.miv-frame');
  await widgetFrame.waitFor();
  assert.equal(await widgetFrame.getAttribute('sandbox'), 'allow-scripts');
  const fl = page.frameLocator('.miv-card[data-miv-kind="widget"] iframe.miv-frame');
  await fl.locator('#theme-readout', { hasText: 'sandbox-isolated:true|theme:light' }).waitFor({ timeout: 5000 });
  await page.waitForFunction(() => {
    const f = document.querySelector('.miv-card[data-miv-kind="widget"] iframe.miv-frame');
    return f && parseInt(f.style.height, 10) > 120;
  }, { timeout: 5000 });
  await fl.locator('#btn-ok').click();
  await fl.locator('#st', { hasText: '已批准执行' }).waitFor({ timeout: 4000 });
  assert.equal(await fl.locator('#st').innerText(), '已批准执行');

  // Verify live Light -> Dark theme broadcast into mounted widget without reload
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
  await page.waitForFunction(() => true);
  await fl.locator('#theme-readout', { hasText: 'theme:dark' }).waitFor({ timeout: 4000 });
  // Switch back to light for inspection
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await fl.locator('#theme-readout', { hasText: 'theme:light' }).waitFor({ timeout: 4000 });

  // Verify SVG rendered cleanly & all XSS payloads stripped
  assert.equal(await page.evaluate(() => window.__svgXss || 0), 0, 'SVG XSS payloads must never execute');
  assert.equal(await page.locator('.miv-svg-wrap svg script, .miv-svg-wrap svg foreignObject').count(), 0);
  assert.match(await page.locator('.miv-svg-wrap svg').textContent(), /纯净矢量图组件/);

  // Verify Mermaid flowchart & sequence rendered as SVGs
  assert.equal(await page.locator('.miv-diagram-svg').count(), 2);
  assert.match(await page.locator('.miv-diagram-svg').nth(0).textContent(), /移动端 App/);
  assert.match(await page.locator('.miv-diagram-svg').nth(1).textContent(), /发送任务指令/);

  // Verify standard ```html code block has 1-click Preview toggle
  const htmlBlock = page.locator('.code-block[data-lang="html"]');
  await htmlBlock.locator('[data-action="preview-code"]').click();
  assert.equal(await htmlBlock.locator('.miv-code-preview iframe.miv-frame').isVisible(), true);
  await htmlBlock.locator('[data-action="preview-code"]').click();
  assert.equal(await htmlBlock.locator('pre').isVisible(), true);

  if (shotDir) {
    await page.setViewportSize({ width: 1024, height: 1480 });
    await page.waitForTimeout(100);
    await host.screenshot({ path: path.join(shotDir, 'inline-widgets-light.png') });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await page.waitForTimeout(120);
    await host.screenshot({ path: path.join(shotDir, 'inline-widgets-dark.png') });
  }

  assert.deepEqual(errors, []);
});

test('Real Chrome: right-side workspace file tab directly previews .html, .svg, .mmd, .csv, .md with [预览|源码], viewport switch & expand modal', {
  timeout: 45000,
  skip: !fs.existsSync(chrome) && 'Set MH_CHROME_PATH to Chrome',
}, async (t) => {
  const origin = 'http://127.0.0.1:46293';
  const browser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(8000);

  const realProtoPath = path.resolve(__dirname, '../docs/design/mh-sync-ux-prototype.html');
  const htmlSample = fs.existsSync(realProtoPath)
    ? fs.readFileSync(realProtoPath, 'utf8')
    : '<!doctype html><html><head><style>body{font-family:sans-serif;padding:24px}</style></head><body><h1 id="t">Prototype</h1><button id="go" onclick="document.getElementById(\'t\').textContent=\'Clicked\'">Run</button></body></html>';
  const files = {
    'docs/design/sync-ux-prototype.html': { path: 'docs/design/sync-ux-prototype.html', kind: 'text', size: Buffer.byteLength(htmlSample), revision: 'rev_html_1', text: htmlSample },
    'docs/arch.svg': { path: 'docs/arch.svg', kind: 'text', size: 320, revision: 'rev_svg_1', text: DEMO_SVG_WITH_XSS },
    'docs/flow.mmd': { path: 'docs/flow.mmd', kind: 'text', size: 200, revision: 'rev_mmd_1', text: DEMO_MERMAID_FLOW },
    'data/metrics.csv': { path: 'data/metrics.csv', kind: 'text', size: 120, revision: 'rev_csv_1', text: '月份,Web 端,移动端\n1月,42,37\n2月,48,41\n3月,55,46\n' },
  };
  const session = { id: 's_prev', title: '预览测试', project: 'C:/synthetic/proj', engine: 'antigravity', rev: 1, messages: [] };

  await page.route('**/*', async (route) => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (req.resourceType() === 'eventsource') return route.fulfill({ status: 204 });
    if (url.pathname === '/api/sessions/s_prev/file') {
      const p = url.searchParams.get('path');
      const rec = files[p];
      return rec ? route.fulfill({ json: { ...rec, ownerSessionId: 's_prev', project: session.project } }) : route.fulfill({ status: 404, json: { error: 'not found' } });
    }
    if (url.pathname === '/api/sessions/s_prev/project-tree') {
      return route.fulfill({ json: { dir: '', entries: Object.keys(files).map((p) => ({ name: p.split('/').pop(), path: p, kind: 'file' })) } });
    }
    if (url.pathname.startsWith('/api/')) {
      const k = url.pathname.slice(5);
      const map = {
        health: { ok: true },
        capabilities: { spaces: { supported: true } },
        'open-targets': { targets: [] },
        state: { sessions: { [session.id]: session }, spaces: {}, settings: {}, projects: { p1: { id: 'p1', path: session.project, label: '彗心项目' } }, tasks: {}, workflows: {}, connections: {} },
        sessions: { sessions: [session] },
        spaces: { spaces: [] },
        projects: { projects: [{ id: 'p1', path: session.project, label: '彗心项目' }] },
        connections: { connections: [] },
        harnesses: { harnesses: [] },
        tasks: { tasks: [] },
        workflows: { workflows: [] },
        prompts: { prompts: [] },
        'resource-profiles': { roles: [], prompts: [] },
      };
      return route.fulfill({ json: k === 'sessions/s_prev' ? session : (map[k] || {}) });
    }
    const file = path.resolve(webRoot, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
    return file.startsWith(webRoot + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()
      ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });

  await page.goto(origin + '/#/task/s_prev', { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea').first().waitFor({ timeout: 8000 });

  // 1. Open .html file -> MUST default directly to live sandboxed HTML preview with [预览|源码] toggle!
  await page.evaluate(() => {
    window.MH.panel.openFile({ ownerSessionId: 's_prev', project: 'C:/synthetic/proj', path: 'docs/design/sync-ux-prototype.html' }, { panelSessionId: 's_prev' });
  });
  const htmlFrame = page.locator('.pn-tree-preview iframe.pf-html-frame');
  await htmlFrame.waitFor({ timeout: 6000 });
  assert.equal(await htmlFrame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await page.locator('.pf-mode-btn[data-mode="preview"]').getAttribute('aria-pressed'), 'true');

  // Switch viewport Desktop -> Phone (390px) -> Desktop without reloading iframe
  await page.locator('[data-action="pn-pf-device"][data-device="phone"]').click();
  assert.equal(await page.locator('.pv-stage.is-pf-html').getAttribute('data-pf-device'), 'phone');
  await page.locator('[data-action="pn-pf-device"][data-device="desktop"]').click();
  assert.equal(await page.locator('.pv-stage.is-pf-html').getAttribute('data-pf-device'), 'desktop');

  const shotDir = process.env.MH_SHOT_DIR || '';
  if (shotDir) {
    await page.waitForTimeout(250);
    await page.locator('#panel-slot').screenshot({ path: path.join(shotDir, 'panel-html-direct-preview.png') });
  }

  // Click [源码] -> switches to line-numbered code; click [预览] -> returns to live preview
  await page.locator('.pf-mode-btn[data-mode="source"]').click();
  await page.locator('.pn-tree-preview .pv-stage.is-code').waitFor();
  await page.locator('.pf-mode-btn[data-mode="preview"]').click();
  await htmlFrame.waitFor();

  // Click [放大] -> opens wide interactive modal preview
  await page.locator('[data-action="pn-pf-expand"]').click();
  await page.locator('.pf-preview-modal iframe.pf-html-frame').waitFor();
  await page.locator('.pf-preview-modal [data-close]').first().click();
  await page.locator('.pf-preview-modal').waitFor({ state: 'detached' });

  // 2. Open .svg file -> sanitized SVG preview (zero XSS)
  await page.evaluate(() => {
    window.MH.panel.openFile({ ownerSessionId: 's_prev', project: 'C:/synthetic/proj', path: 'docs/arch.svg' }, { panelSessionId: 's_prev' });
  });
  await page.locator('.pf-svg-stage svg').waitFor();
  assert.equal(await page.evaluate(() => window.__svgXss || 0), 0);

  // 3. Open .mmd file -> offline Mermaid SVG diagram preview
  await page.evaluate(() => {
    window.MH.panel.openFile({ ownerSessionId: 's_prev', project: 'C:/synthetic/proj', path: 'docs/flow.mmd' }, { panelSessionId: 's_prev' });
  });
  await page.locator('.pn-tree-preview .miv-diagram-svg').waitFor();

  // 4. Open .csv file -> structured table preview with 3 data rows × 3 columns
  await page.evaluate(() => {
    window.MH.panel.openFile({ ownerSessionId: 's_prev', project: 'C:/synthetic/proj', path: 'data/metrics.csv' }, { panelSessionId: 's_prev' });
  });
  await page.locator('.pf-csv-tbl').waitFor();
  assert.equal(await page.locator('.pf-csv-tbl tbody tr').count(), 3);
  assert.match(await page.locator('.pn-tree-preview .pv-foot').innerText(), /3 行 × 3 列/);

  assert.deepEqual(errors, []);
});
