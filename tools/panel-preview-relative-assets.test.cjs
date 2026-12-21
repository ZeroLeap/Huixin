'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require('./node_modules/playwright-core');
const { createRelay } = require('../app/lib/relay');
const { createAppServer } = require('../app/lib/http');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const REPO_ROOT = path.resolve(__dirname, '..');
const V05_ROOT = path.join(REPO_ROOT, 'v05');
const browserOpts = { timeout: 60000, skip: !fs.existsSync(CHROME) && 'Chrome unavailable' };

// Minimal valid 2x2 warm-terracotta PNG (real magic bytes so workspace-files.js raw=1 accepts it)
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8DAwMDAxAAABQMB/1J8b4QAAAAASUVORK5CYII=',
  'base64'
);

const SAMPLE_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="44" viewBox="0 0 120 44">',
  '  <rect x="1" y="1" width="118" height="42" rx="10" fill="#1e2028" stroke="#c9784e" stroke-width="2"/>',
  '  <circle cx="24" cy="22" r="9" fill="#c9784e"/>',
  '  <text x="42" y="27" fill="#f2efe9" font-family="system-ui,sans-serif" font-size="14" font-weight="600">Huixin</text>',
  '</svg>',
].join('\n');

function loadMarkdownVm() {
  const MH = {
    actions: {},
    esc: (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    icon: (name, cls) => '<i data-ic="' + name + '" class="' + (cls || '') + '"></i>',
    fileMeta: () => ({ kind: 'file' }),
    isBrowsableProjectPath: (p) => !/(?:^|\/)(?:\.\.|\.git|\.env|\.artifacts)(?:\/|$)/i.test(String(p || '').replace(/\\/g, '/')),
  };
  const ctx = vm.createContext({ window: { MH }, URL, URLSearchParams, console, setTimeout, clearTimeout, Map, Set });
  vm.runInContext(fs.readFileSync(path.join(V05_ROOT, 'js/markdown.js'), 'utf8'), ctx);
  return MH;
}

function loadPanelResolveVm() {
  const iconsSrc = fs.readFileSync(path.join(V05_ROOT, 'js/icons.js'), 'utf8');
  const panelSrc = fs.readFileSync(path.join(V05_ROOT, 'js/panel.js'), 'utf8');
  const MH = {
    state: { panel: { open: false, tab: 'tree' } },
    actions: {},
    model: { session: () => null, tasks: [] },
    api: { post: async () => ({}) },
    on() {}, save() {}, emit() {}, toast() {},
    esc: (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    icon: () => '',
  };
  const env = {
    window: { MH, addEventListener() {} },
    document: { addEventListener() {}, getElementById: () => null, documentElement: { classList: { toggle() {} }, dataset: {} } },
    localStorage: { getItem: () => null, setItem() {} },
    AbortController, URL, URLSearchParams, Map, Set, console,
    fetch: async () => { throw new Error('unexpected fetch'); },
  };
  vm.runInNewContext(iconsSrc, env);
  vm.runInNewContext(
    panelSrc.replace('  MH.panel = {', '  MH._testF1 = { resolveWorkspaceRel, splitSrcsetCandidates, PF_HTML_CSP };\n  MH.panel = {'),
    env
  );
  return MH._testF1;
}

test('markdown.js renders nested image-link badges cleanly without raw ![ leakage and honors opt-in resolveLocalImage', () => {
  const MH = loadMarkdownVm();
  const badgesMd = [
    '[![Version](https://img.shields.io/badge/Version-0.5.1-c9784e?style=flat-square)](package.json)',
    '[![Platform](https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20macOS%20arm64%20%26%20x64-2b2c31?style=flat-square)](#桌面版下载与安装v051)',
    '[![Architecture](https://img.shields.io/badge/Architecture-Local--First%20%C2%B7%20Zero%20Upload-3a6b54?style=flat-square)](PRIVACY.md)',
    '[![License](https://img.shields.io/badge/License-%E4%B8%AA%E4%BA%BA%E5%85%8D%E8%B4%B9%20%2F%20%E5%95%86%E7%94%A8%E6%8E%88%E6%9D%83-4a5568?style=flat-square)](COMMERCIAL_LICENSE.md)',
  ].join('\n');

  // 1. Both default chat mode and document preview mode MUST parse nested badges with zero raw ![ leakage
  const chatBadgeHtml = MH.md.render(badgesMd);
  assert.doesNotMatch(chatBadgeHtml, /!\[/);
  assert.doesNotMatch(chatBadgeHtml, /<img\b/i);
  assert.match(chatBadgeHtml, /class="md-badge-row"/);
  assert.match(chatBadgeHtml, /Version/);
  assert.match(chatBadgeHtml, /0\.5\.1/);
  assert.match(chatBadgeHtml, /Local-First · Zero Upload/);
  assert.match(chatBadgeHtml, /个人免费 \/ 商用授权/);
  assert.match(chatBadgeHtml, /data-path="package\.json"/);

  // 2. Normal chat mode (no resolveLocalImage) MUST keep standalone local image as clickable file path, NOT <img>
  const chatImgHtml = MH.md.render('![截图](docs/images/hero-workbench.png)\n\n![外链](https://example.com/a.png)');
  assert.doesNotMatch(chatImgHtml, /<img\b/i);
  assert.doesNotMatch(chatImgHtml, /<figure\b/i);
  assert.match(chatImgHtml, /data-path="docs\/images\/hero-workbench\.png"/);
  assert.match(chatImgHtml, /class="md-img-link"/);

  // 3. Opt-in resolveLocalImage renders <figure><button><img ...></button><figcaption>...</figcaption></figure> unwrapped, while blocking external & rejected paths
  const docImgHtml = MH.md.render(
    [
      '![工作台主图](docs/images/hero-workbench.png)',
      '',
      '![越界图片](../secret.png)',
      '',
      '![外部追踪图](https://evil.example/pixel.png)',
    ].join('\n'),
    {
      breaks: false,
      imageCacheKey: 'unit-doc-1',
      resolveLocalImage: (dest) => {
        if (dest === 'docs/images/hero-workbench.png') {
          return { src: '/api/sessions/s1/file?path=docs%2Fimages%2Fhero-workbench.png&raw=1', path: dest, name: 'hero-workbench.png' };
        }
        return null;
      },
    }
  );
  assert.match(docImgHtml, /<figure class="md-inline-figure" data-md-img-path="docs\/images\/hero-workbench\.png">/);
  assert.doesNotMatch(docImgHtml, /<p><figure class="md-inline-figure"/);
  assert.match(docImgHtml, /<img class="md-inline-img pn-img" src="\/api\/sessions\/s1\/file\?path=docs%2Fimages%2Fhero-workbench\.png&amp;raw=1"/);
  assert.match(docImgHtml, /<figcaption class="md-inline-figcaption">/);
  assert.doesNotMatch(docImgHtml, /secret\.png/);
  assert.doesNotMatch(docImgHtml, /<img[^>]+evil\.example/i);
});

test('panel.js resolveWorkspaceRel strictly enforces project-root boundary and private directory blocks', () => {
  const { resolveWorkspaceRel, splitSrcsetCandidates, PF_HTML_CSP } = loadPanelResolveVm();
  assert.equal(resolveWorkspaceRel('README.md', 'docs/images/hero-workbench.png'), 'docs/images/hero-workbench.png');
  assert.equal(resolveWorkspaceRel('docs/sub/guide.md', '../images/a.png'), 'docs/images/a.png');
  assert.equal(resolveWorkspaceRel('demo/styles/theme.css', '../png/demo.png?v=2#top'), 'demo/png/demo.png');
  assert.equal(resolveWorkspaceRel('demo/index.html', './svg/logo.svg'), 'demo/svg/logo.svg');

  // Must reject traversal, absolute paths, drives, external URLs, private dirs
  const blocked = [
    ['README.md', '../outside.png'],
    ['docs/a.md', '../../outside.png'],
    ['docs/a.md', '%2e%2e/%2e%2e/outside.png'],
    ['README.md', '/etc/passwd'],
    ['README.md', 'C:/Windows/win.ini'],
    ['README.md', 'https://evil.invalid/a.png'],
    ['README.md', 'http://127.0.0.1:8809/a.png'],
    ['README.md', '//cdn.evil.invalid/a.png'],
    ['README.md', 'javascript:alert(1)'],
    ['README.md', 'data:image/png;base64,AAAA'],
    ['README.md', '.env'],
    ['README.md', '.git/config'],
    ['docs/a.md', '../.git/HEAD'],
    ['docs/a.md', '../.artifacts/a.png'],
    ['docs/a.md', '../auth.json'],
    ['docs/a.md', '../cert.pem'],
  ];
  for (const [base, ref] of blocked) {
    assert.equal(resolveWorkspaceRel(base, ref), null, `expected ${ref} from ${base} to be rejected`);
  }

  // srcset parser handles data URIs with commas + multiple relative candidates cleanly
  assert.deepEqual(
    JSON.parse(JSON.stringify(splitSrcsetCandidates('png/a.png 1x, data:image/png;base64,AAA,BBB 2x, ./png/b.png 300w'))),
    [
      { url: 'png/a.png', desc: '1x' },
      { url: 'data:image/png;base64,AAA,BBB', desc: '2x' },
      { url: './png/b.png', desc: '300w' },
    ]
  );

  // Strict CSP directives check
  assert.match(PF_HTML_CSP, /default-src 'none'/);
  assert.match(PF_HTML_CSP, /img-src data: blob:/);
  assert.match(PF_HTML_CSP, /connect-src 'none'/);
  assert.match(PF_HTML_CSP, /base-uri 'none'/);
  assert.doesNotMatch(PF_HTML_CSP, /https?:/);
});

async function startRealServer(t, extraSetup) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huixin-f1-'));
  const dataDir = path.join(tmpDir, 'mh-data');
  const synthProj = path.join(tmpDir, 'synth-project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(synthProj, { recursive: true });
  // Create a file OUTSIDE synthProj to prove traversal never leaks it
  fs.writeFileSync(path.join(tmpDir, 'outside-secret.png'), SAMPLE_PNG);
  if (extraSetup) extraSetup(synthProj, tmpDir);

  const inventory = [{ id: 'codex', protocol: 'codex', found: true, command: 'synthetic-codex' }];
  const scanner = {
    peek: () => inventory,
    scan: async () => inventory,
    scanHarnessesAsync: async () => [],
    subscribe: () => () => {},
    status: () => ({ scanning: false }),
    close: async () => {},
  };
  const noEngine = () => { throw new Error('NO_LIVE_ENGINE'); };
  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    engineScanner: scanner,
    harnessScanner: scanner,
    resolveEngines: () => inventory,
    createCodex: noEngine,
    createGrok: noEngine,
    createPi: noEngine,
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const sReadme = relay.createSession({ title: 'README 预览校验', project: REPO_ROOT, engine: 'codex' });
  const sSynth = relay.createSession({ title: '相对资源预览校验', project: synthProj, engine: 'codex' });

  const server = createAppServer({ relay, publicDir: V05_ROOT, port: 0, noModelCalls: true });
  const requestedPaths = [];
  server.on('request', (req) => { requestedPaths.push(req.url); });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(0, '127.0.0.1', res); });
  const port = server.address().port;
  assert.ok(![8787, 8809].includes(port), 'must bind ephemeral port, never 8787/8809');
  t.after(async () => {
    await new Promise((r) => server.close(r));
    if (typeof relay.close === 'function') await relay.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { origin: 'http://127.0.0.1:' + port, sReadme, sSynth, synthProj, requestedPaths };
}

function buildRichSynthWorkspace(synthProj) {
  // Markdown fixture under docs/sub/guide.md
  fs.mkdirSync(path.join(synthProj, 'docs/images'), { recursive: true });
  fs.mkdirSync(path.join(synthProj, 'docs/sub'), { recursive: true });
  fs.writeFileSync(path.join(synthProj, 'package.json'), JSON.stringify({ name: 'synth-demo', version: '0.5.1' }, null, 2));
  fs.writeFileSync(path.join(synthProj, 'docs/images/sample.png'), SAMPLE_PNG);
  fs.writeFileSync(path.join(synthProj, 'docs/sub/logo.svg'), SAMPLE_SVG);
  fs.writeFileSync(
    path.join(synthProj, 'docs/sub/guide.md'),
    [
      '# 相对资源文档测试',
      '',
      '[![Version](https://img.shields.io/badge/Version-0.5.1-c9784e?style=flat-square)](../../package.json)',
      '[![Mode](https://img.shields.io/badge/Mode-Local--First-3a6b54?style=flat-square)](#图片校验)',
      '',
      '## 图片校验',
      '',
      '![上级目录 PNG](../images/sample.png)',
      '',
      '![同目录 SVG](./logo.svg)',
      '',
      '![缺失图片](./does-not-exist.png)',
      '',
      '![越界穿透尝试](../../../outside-secret.png)',
      '',
      '![外部追踪像素](https://evil.invalid/pixel.png)',
    ].join('\n')
  );

  // HTML fixture under demo/index.html with CSS (@import + url()), PNG, SVG, srcset, traversal & external blocks
  fs.mkdirSync(path.join(synthProj, 'demo/styles'), { recursive: true });
  fs.mkdirSync(path.join(synthProj, 'demo/png'), { recursive: true });
  fs.mkdirSync(path.join(synthProj, 'demo/svg'), { recursive: true });

  // Copy real showcase PNG if available so visual capture looks rich; otherwise use SAMPLE_PNG
  const heroSrc = path.join(REPO_ROOT, 'docs/images/hero-workbench.png');
  const teamSrc = path.join(REPO_ROOT, 'docs/images/team-collaboration.png');
  fs.writeFileSync(path.join(synthProj, 'demo/png/demo.png'), fs.existsSync(heroSrc) ? fs.readFileSync(heroSrc) : SAMPLE_PNG);
  fs.writeFileSync(path.join(synthProj, 'demo/png/thumb.png'), fs.existsSync(teamSrc) ? fs.readFileSync(teamSrc) : SAMPLE_PNG);
  fs.writeFileSync(path.join(synthProj, 'demo/svg/logo.svg'), SAMPLE_SVG);

  fs.writeFileSync(
    path.join(synthProj, 'demo/styles/tokens.css'),
    ':root { --demo-bg: #131418; --demo-card: #1b1d23; --demo-accent: rgb(201, 120, 78); --demo-ink: #f1eee9; --demo-muted: #9a9894; }'
  );
  fs.writeFileSync(
    path.join(synthProj, 'demo/styles/theme.css'),
    [
      '@import "./tokens.css";',
      '* { box-sizing: border-box; }',
      'body { margin: 0; padding: 24px; background: var(--demo-bg); color: var(--demo-ink); font-family: system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }',
      '.shell { max-width: 760px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }',
      '.top { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 14px 18px; border-radius: 12px; background: var(--demo-card); border: 1px solid rgba(255,255,255,0.08); }',
      '.brand { display: flex; align-items: center; gap: 12px; }',
      '.brand img { height: 34px; width: auto; display: block; }',
      '.badge { padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; color: #fff; background: var(--demo-accent); white-space: nowrap; flex-shrink: 0; }',
      '.hero-card { border-radius: 12px; overflow: hidden; background: var(--demo-card); border: 1px solid rgba(255,255,255,0.08); }',
      '.hero-card img { display: block; width: 100%; height: auto; }',
      '.hero-cap { padding: 12px 16px; font-size: 13px; color: var(--demo-muted); display: flex; justify-content: space-between; align-items: center; }',
      '.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }',
      '.tile { border-radius: 12px; padding: 14px; background: var(--demo-card); border: 1px solid rgba(255,255,255,0.08); }',
      '.tile h3 { margin: 0 0 8px; font-size: 13px; font-weight: 600; color: var(--demo-ink); }',
      '.tile p { margin: 8px 0 0; font-size: 12px; color: var(--demo-muted); }',
      '.bg-swatch { height: 112px; border-radius: 8px; border: 1px solid rgba(255,255,255,0.1); background-image: url("../png/thumb.png"); background-size: cover; background-position: center; }',
      '.pic-img { display: block; width: 100%; height: 112px; object-fit: cover; border-radius: 8px; border: 1px solid rgba(255,255,255,0.1); }',
      '.sec-row { font-size: 12px; color: var(--demo-muted); padding: 10px 14px; border-radius: 10px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.06); display: flex; justify-content: space-between; }',
      '.sec-row strong { color: #7cc49b; font-weight: 600; }',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(synthProj, 'demo/index.html'),
    [
      '<!doctype html>',
      '<html lang="zh-CN">',
      '<head>',
      '  <meta charset="utf-8">',
      '  <title>彗心 · 工作区 HTML 相对资源预览</title>',
      '  <link rel="stylesheet" href="styles/theme.css">',
      '</head>',
      '<body>',
      '  <div class="shell">',
      '    <header class="top">',
      '      <div class="brand">',
      '        <img id="svg-img" src="svg/logo.svg" alt="Huixin Logo SVG">',
      '        <div>',
      '          <div style="font-size:15px;font-weight:650;">工作区 HTML 相对资源预览</div>',
      '          <div style="font-size:12px;color:var(--demo-muted);">styles/theme.css + @import tokens.css + PNG / SVG / srcset</div>',
      '        </div>',
      '      </div>',
      '      <span id="accent-badge" class="badge">Sandbox Verified</span>',
      '    </header>',
      '    <section class="hero-card">',
      '      <img id="png-img" src="png/demo.png" alt="主工作台相对 PNG">',
      '      <div class="hero-cap"><span>&lt;img src="png/demo.png"&gt; 内联为 data:image/png</span><span id="png-dim">加载中…</span></div>',
      '    </section>',
      '    <section class="grid">',
      '      <div class="tile">',
      '        <h3>CSS url(../png/thumb.png) 背景图</h3>',
      '        <div id="css-bg" class="bg-swatch"></div>',
      '        <p>由外链 stylesheet 相对路径递归解析</p>',
      '      </div>',
      '      <div class="tile">',
      '        <h3>&lt;picture&gt; srcset 相对图</h3>',
      '        <picture>',
      '          <source srcset="png/thumb.png 1x, png/demo.png 2x">',
      '          <img id="pic-img" class="pic-img" src="png/thumb.png" alt="picture 相对资源">',
      '        </picture>',
      '        <p>srcset 与 img[src] 均在沙箱内离线加载</p>',
      '      </div>',
      '    </section>',
      '    <div class="sec-row">',
      '      <span>沙箱边界：<code>sandbox="allow-scripts"</code>（无 allow-same-origin）</span>',
      '      <strong id="sandbox-status">检测中…</strong>',
      '    </div>',
      '    <img id="escape-img" src="../../outside-secret.png" alt="" style="display:none">',
      '    <img id="ext-img" src="https://evil.invalid/track.png" alt="" style="display:none">',
      '  </div>',
      '  <script>',
      '    let parentBlocked = false;',
      '    try {',
      '      void window.parent.document.title;',
      '      if (window.parent.mhDesktop) parentBlocked = false;',
      '    } catch (e) {',
      '      parentBlocked = true;',
      '    }',
      '    window.__sandboxReport = { parentBlocked };',
      '    const st = document.getElementById("sandbox-status");',
      '    if (st) st.textContent = parentBlocked ? "父页隔离已验证" : "隔离异常";',
      '    const img = document.getElementById("png-img");',
      '    const dim = document.getElementById("png-dim");',
      '    const showDim = () => { if (dim && img && img.naturalWidth) dim.textContent = img.naturalWidth + " × " + img.naturalHeight; };',
      '    if (img) { if (img.complete) showDim(); else img.addEventListener("load", showDim); }',
      '  </script>',
      '</body>',
      '</html>',
    ].join('\n')
  );
}

test('Real Chrome E2E: right-panel Markdown preview renders README badges & local PNG/SVG while blocking traversal/external images', browserOpts, async (t) => {
  const env = await startRealServer(t, buildRichSynthWorkspace);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  const externalBlocked = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.setDefaultTimeout(10000);

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(env.origin) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    externalBlocked.push(url);
    return route.abort();
  });

  // 1. Open real README.md in right panel
  await page.goto(env.origin + '/#/task/' + encodeURIComponent(env.sReadme.id), { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea').first().waitFor({ timeout: 10000 });
  await page.evaluate(({ sid, proj }) => {
    window.MH.panel.openFile({ ownerSessionId: sid, project: proj, path: 'README.md' }, { panelSessionId: sid });
  }, { sid: env.sReadme.id, proj: REPO_ROOT });

  await page.locator('.pn-tree-preview .art-md .md-badge-row').waitFor({ timeout: 8000 });
  await page.locator('.pn-tree-preview .art-md img.md-inline-img').first().waitFor({ timeout: 8000 });

  // Wait for all 7 README images to finish loading
  const readmeStats = await page.evaluate(async () => {
    const doc = document.querySelector('.pn-tree-preview .art-md');
    const imgs = Array.from(doc.querySelectorAll('img.md-inline-img'));
    await Promise.all(imgs.map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; })));
    return {
      text: doc.textContent || '',
      badgeCount: doc.querySelectorAll('.md-badge-pill').length,
      badgeRowCount: doc.querySelectorAll('.md-badge-row').length,
      imgCount: imgs.length,
      loadedCount: imgs.filter((img) => img.complete && img.naturalWidth > 0).length,
      firstImgW: imgs[0] ? imgs[0].naturalWidth : 0,
      firstImgH: imgs[0] ? imgs[0].naturalHeight : 0,
    };
  });

  assert.equal(readmeStats.badgeRowCount, 1);
  assert.equal(readmeStats.badgeCount, 4);
  assert.doesNotMatch(readmeStats.text, /!\[/, 'must have ZERO raw ![...](...) leakage');
  assert.doesNotMatch(readmeStats.text, /img\.shields\.io/, 'must have ZERO raw shields URL leakage');
  assert.equal(readmeStats.imgCount, 7, 'all 7 README showcase images must render as inline <img>');
  assert.equal(readmeStats.loadedCount, 7, 'all 7 README showcase images must load with naturalWidth > 0');
  assert.ok(readmeStats.firstImgW > 400 && readmeStats.firstImgH > 200);
  assert.deepEqual(externalBlocked, [], 'must make ZERO external network requests (no shields.io tracking)');

  if (process.env.MH_CAPTURE_F1_SHOTS === '1') {
    const shotPath = path.join(REPO_ROOT, 'deliverables/onboarding-preview/right-panel-readme-fixed.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    // Expand panel width slightly for crisp showcase framing
    await page.evaluate(() => {
      if (window.MH && window.MH.state) {
        window.MH.state.panelW = 760;
        window.dispatchEvent(new Event('resize'));
      }
    });
    await page.waitForTimeout(250);
    await page.screenshot({ path: shotPath, fullPage: false });
  }

  // Test click-to-zoom lightbox on the first inline README image
  await page.locator('.pn-tree-preview .art-md .md-inline-img-btn').first().click();
  await page.locator('.pf-img-lightbox img.pf-lightbox-img').waitFor({ timeout: 5000 });
  const lightboxW = await page.locator('.pf-img-lightbox img.pf-lightbox-img').evaluate((el) => el.naturalWidth);
  assert.ok(lightboxW > 400, 'lightbox image must load at full resolution');
  await page.locator('.pf-img-lightbox [data-close]').first().click();
  await page.locator('.pf-img-lightbox').waitFor({ state: 'detached' });

  // Test in-doc #anchor jump does NOT break SPA hash route
  const hashBefore = await page.evaluate(() => location.hash);
  await page.locator('.pn-tree-preview .art-md [data-action="pn-md-anchor"]').first().click();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => location.hash), hashBefore);

  // 2. Open synthetic docs/sub/guide.md to verify relative ../ PNG, ./ SVG, missing fallback, & traversal/external blocks
  await page.goto(env.origin + '/#/task/' + encodeURIComponent(env.sSynth.id), { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea').first().waitFor({ timeout: 10000 });
  await page.evaluate(({ sid, proj }) => {
    window.MH.panel.openFile({ ownerSessionId: sid, project: proj, path: 'docs/sub/guide.md' }, { panelSessionId: sid });
  }, { sid: env.sSynth.id, proj: env.synthProj });

  await page.locator('.pn-tree-preview .art-md img.md-inline-img[data-pn-img-path="docs/sub/logo.svg"]').waitFor({ timeout: 8000 });
  await page.locator('.pn-tree-preview .art-md .md-inline-figure.is-error .md-inline-img-fallback').waitFor({ timeout: 8000 });

  const guideStats = await page.evaluate(async () => {
    const doc = document.querySelector('.pn-tree-preview .art-md');
    const imgs = Array.from(doc.querySelectorAll('img.md-inline-img'));
    await Promise.all(imgs.map((img) => img.complete ? Promise.resolve() : new Promise((r) => { img.onload = r; img.onerror = r; })));
    return {
      text: doc.textContent || '',
      imgs: imgs.map((i) => ({ path: i.dataset.pnImgPath, src: i.getAttribute('src') || '', w: i.naturalWidth, h: i.naturalHeight })),
      fallbacks: doc.querySelectorAll('.md-inline-figure.is-error .md-inline-img-fallback').length,
      badges: doc.querySelectorAll('.md-badge-pill').length,
    };
  });

  assert.equal(guideStats.badges, 2);
  assert.doesNotMatch(guideStats.text, /!\[/);
  const pngItem = guideStats.imgs.find((x) => x.path === 'docs/images/sample.png');
  const svgItem = guideStats.imgs.find((x) => x.path === 'docs/sub/logo.svg');
  assert.ok(pngItem && pngItem.w === 2 && pngItem.h === 2, 'relative ../images/sample.png must load via raw=1');
  assert.ok(svgItem && svgItem.w === 120 && svgItem.h === 44 && svgItem.src.startsWith('data:image/svg+xml;charset=utf-8,'), 'relative ./logo.svg must load via preview=1 data URI');
  assert.equal(guideStats.fallbacks, 1, 'missing local image must render graceful fallback card');
  assert.equal(guideStats.imgs.length, 2, 'blocked traversal & external images must NOT render <img>');
  assert.ok(!env.requestedPaths.some((u) => u.includes('outside-secret.png')), 'traversal image must NEVER be requested from backend');
  assert.deepEqual(externalBlocked, [], 'external image must NEVER be fetched');
  assert.deepEqual(pageErrors, []);
});

test('Real Chrome E2E: right-panel HTML preview resolves relative PNG, SVG, CSS & srcset inside strict sandbox', browserOpts, async (t) => {
  const env = await startRealServer(t, buildRichSynthWorkspace);
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, reducedMotion: 'reduce' });
  const pageErrors = [];
  const externalBlocked = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.setDefaultTimeout(10000);

  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(env.origin) || url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    externalBlocked.push(url);
    return route.abort();
  });

  await page.goto(env.origin + '/#/task/' + encodeURIComponent(env.sSynth.id), { waitUntil: 'domcontentloaded' });
  await page.locator('.th-composer textarea').first().waitFor({ timeout: 10000 });

  await page.evaluate(({ sid, proj }) => {
    window.MH.panel.openFile({ ownerSessionId: sid, project: proj, path: 'demo/index.html' }, { panelSessionId: sid });
  }, { sid: env.sSynth.id, proj: env.synthProj });

  const frameEl = page.locator('.pn-tree-preview iframe.pf-html-frame[data-pf-assets-ready="1"]');
  await frameEl.waitFor({ timeout: 10000 });
  assert.equal(await frameEl.getAttribute('sandbox'), 'allow-scripts', 'MUST keep sandbox="allow-scripts" with NO allow-same-origin');

  const frame = page.frameLocator('.pn-tree-preview iframe.pf-html-frame[data-pf-assets-ready="1"]');
  await frame.locator('#sandbox-status').waitFor({ timeout: 6000 });

  const htmlCheck = await frame.locator('body').evaluate(async () => {
    const waitImg = (el) => (!el || el.complete) ? Promise.resolve() : new Promise((r) => { el.onload = r; el.onerror = r; });
    const pngImg = document.getElementById('png-img');
    const svgImg = document.getElementById('svg-img');
    const picImg = document.getElementById('pic-img');
    await Promise.all([waitImg(pngImg), waitImg(svgImg), waitImg(picImg)]);
    const badge = document.getElementById('accent-badge');
    const bgBox = document.getElementById('css-bg');
    const escapeImg = document.getElementById('escape-img');
    const extImg = document.getElementById('ext-img');
    return {
      pngW: pngImg ? pngImg.naturalWidth : 0,
      pngSrcPrefix: (pngImg && pngImg.getAttribute('src') || '').slice(0, 24),
      svgW: svgImg ? svgImg.naturalWidth : 0,
      svgSrcPrefix: (svgImg && svgImg.getAttribute('src') || '').slice(0, 28),
      picW: picImg ? picImg.naturalWidth : 0,
      badgeBg: badge ? getComputedStyle(badge).backgroundColor : '',
      cssBgImage: bgBox ? getComputedStyle(bgBox).backgroundImage : '',
      escapeHasSrc: escapeImg ? escapeImg.hasAttribute('src') : false,
      extHasSrc: extImg ? extImg.hasAttribute('src') : false,
      parentBlocked: !!(window.__sandboxReport && window.__sandboxReport.parentBlocked),
      sandboxText: document.getElementById('sandbox-status')?.textContent || '',
    };
  });

  assert.ok(htmlCheck.pngW > 0, 'relative PNG inside HTML preview must load (naturalWidth > 0)');
  assert.match(htmlCheck.pngSrcPrefix, /^data:image\/png;base64,/);
  assert.equal(htmlCheck.svgW, 120, 'relative SVG inside HTML preview must load (naturalWidth === 120)');
  assert.match(htmlCheck.svgSrcPrefix, /^data:image\/svg\+xml;/);
  assert.ok(htmlCheck.picW > 0, 'picture/srcset relative PNG must load');
  assert.equal(htmlCheck.badgeBg, 'rgb(201, 120, 78)', 'external CSS + @import tokens.css must apply');
  assert.match(htmlCheck.cssBgImage, /data:image\/png;base64,/, 'CSS url(../png/thumb.png) must be inlined as data URI');
  assert.equal(htmlCheck.escapeHasSrc, false, 'traversal ../../outside-secret.png src attribute MUST be stripped');
  assert.equal(htmlCheck.extHasSrc, false, 'external https://evil.invalid src attribute MUST be stripped');
  assert.equal(htmlCheck.parentBlocked, true, 'sandboxed iframe MUST NOT access window.parent');
  assert.equal(htmlCheck.sandboxText, '父页隔离已验证');
  assert.ok(!env.requestedPaths.some((u) => u.includes('outside-secret.png')), 'traversal asset MUST never hit backend');
  assert.deepEqual(externalBlocked, [], 'external URLs MUST never be fetched');

  if (process.env.MH_CAPTURE_F1_SHOTS === '1') {
    const shotPath = path.join(REPO_ROOT, 'deliverables/onboarding-preview/right-panel-html-fixed.png');
    fs.mkdirSync(path.dirname(shotPath), { recursive: true });
    await page.evaluate(() => {
      if (window.MH && window.MH.state) {
        window.MH.state.panelW = 760;
        window.dispatchEvent(new Event('resize'));
      }
    });
    await page.waitForTimeout(250);
    await page.screenshot({ path: shotPath, fullPage: false });
  }

  // Click [放大] modal -> must also reuse resolved assets and keep strict sandbox="allow-scripts"
  await page.locator('[data-action="pn-pf-expand"]').click();
  const modalFrameEl = page.locator('.pf-preview-modal iframe.pf-html-frame[data-pf-assets-ready="1"]');
  await modalFrameEl.waitFor({ timeout: 6000 });
  assert.equal(await modalFrameEl.getAttribute('sandbox'), 'allow-scripts');
  const modalFrame = page.frameLocator('.pf-preview-modal iframe.pf-html-frame[data-pf-assets-ready="1"]');
  const modalPngW = await modalFrame.locator('#png-img').evaluate((el) => el.naturalWidth);
  assert.ok(modalPngW > 0, 'expanded modal HTML preview must also render inlined relative PNG');
  await page.locator('.pf-preview-modal [data-close]').first().click();
  await page.locator('.pf-preview-modal').waitFor({ state: 'detached' });

  assert.deepEqual(pageErrors, []);
});
