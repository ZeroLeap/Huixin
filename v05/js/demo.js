/* 演示模式：?demo=team-run 播放一段脚本化的对话（/team-new → 团队提议 → 团队接力运行）。
   纯前端：不调用任何接口、不写入任何数据；离开或刷新即消失。 */
(function () {
  'use strict';
  const esc = MH.esc;
  const DEMO = new URLSearchParams(location.search).get('demo');
  if (DEMO === 'team-run' && !/^#\/demo/.test(location.hash)) history.replaceState(null, '', location.pathname + location.search + '#/demo/team-run');
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches || document.documentElement.dataset.motion === 'reduced';

  const TEAM = {
    name: '首页性能小队', desc: '排查瓶颈 → 实现优化 → 独立复查', goal: '把精选日报首页的首屏加载时间降到 1.5 秒以内',
    steps: [
      { engine: 'grok', role: '侦察', model: null, effort: 'medium', instruction: '用性能面板和打包分析找出首屏最慢的三处' },
      { engine: 'codex', role: '实现', model: 'gpt-5-codex', effort: 'high', instruction: '按侦察结论做懒加载、拆包和图片压缩' },
      { engine: 'claude', role: '复查', model: 'claude-sonnet-4-5', effort: 'medium', instruction: '独立复查改动，确认没有回归并给出结论' }
    ]
  };
  let timers = [], alive = false;
  /* 概览与右侧面板的演示数据：随脚本推进逐步填充 */
  const ART = {
    'perf-report.md': '# 首屏性能排查\n\n| 项 | 现状 | 影响 |\n| --- | --- | --- |\n| vendor.js | 1.8 MB | 首屏只用 30% |\n| 头图 | 4 张原图 6.2 MB | 未压缩 |\n| 日报列表 | 一次渲染 400 条 | 主线程阻塞 1.1 s |\n\n**建议**：路由拆包、图片转 WebP + 懒加载、列表虚拟滚动。',
    'src/home/index.js': "import { createApp } from 'vue';\nimport { defineAsyncComponent } from 'vue';\n\n// 首屏只加载头部和列表，其余按需加载\nconst DailyList = defineAsyncComponent(() => import('../components/DailyList.vue'));\nconst Charts = defineAsyncComponent(() => import('../components/Charts.vue'));\n\nexport function mountHome(el) {\n  const app = createApp({ components: { DailyList, Charts } });\n  app.mount(el);\n  return app;\n}\n",
    'src/components/DailyList.vue': '<template>\n  <VirtualList :items="items" :item-height="72" :overscan="6">\n    <template #default="{ item }">\n      <DailyCard :item="item" />\n    </template>\n  </VirtualList>\n</template>\n',
    'vite.config.js': "export default {\n  build: {\n    rollupOptions: {\n      output: { manualChunks: { vue: ['vue'], charts: ['echarts'] } }\n    }\n  }\n};\n",
    'review.md': '## 复查结论\n\n- 拆包边界合理，没有重复打包\n- 虚拟滚动保留了键盘导航\n- 首屏 **3.9 s → 1.2 s**，无回归',
    'lighthouse-after.json': '{"performance":0.97,"fcp":"0.8 s","lcp":"1.2 s","tbt":"40 ms","cls":0.01}',
    'hero.webp': null
  };
  const HERO = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#f3d9b1"/><stop offset="1" stop-color="#9cc5e8"/></linearGradient></defs><rect width="640" height="360" fill="url(#g)"/><text x="40" y="200" font-size="44" font-family="sans-serif" fill="#1d1d1f">精选日报 · 头图（WebP）</text></svg>');
  let D = null, dock = { open: false, tab: 'preview', art: null };
  function resetData() { D = { arts: [], plan: null, subs: [], bg: [], src: [] }; dock = { open: false, tab: 'preview', art: null }; }
  function art(name) { D.arts.unshift({ id: name, name, type: name === 'hero.webp' ? 'image' : /\.md$/.test(name) ? 'md' : 'code', thumb: name === 'hero.webp' ? HERO : null }); paintOv(); }
  function step(i, st) { if (D.plan) { D.plan.steps[i].st = st; } if (D.subs[i]) D.subs[i].st = st === 'done' ? 'done' : 'running'; paintOv(); }
  function paintOv() {
    const c = document.querySelector('.demo-main .ov-card'); if (c) c.innerHTML = MH.overview.cardHtml(D, { demo: true });
    if (dock.open && dock.tab === 'plan') paintDock();
  }
  function paintDock() {
    const el = document.querySelector('.demo-dock'); if (!el) return;
    el.classList.toggle('is-open', dock.open);
    const tab = (id, label) => '<button class="pn-tab" type="button" role="tab" data-action="demo-dock-tab" data-tab="' + id + '" aria-selected="' + (dock.tab === id) + '">' + label + '</button>';
    let body = '';
    if (dock.tab === 'preview') {
      const name = dock.art;
      if (!name) body = '<div class="pn-empty"><span class="pn-empty-ic">' + MH.icon('eye') + '</span><b>点概览里的产物在这里查看</b></div>';
      else if (name === 'hero.webp') body = '<div class="pf-bar">' + MH.icon('image', 'ic-sm') + '<span class="pf-path mono">' + name + '</span></div><div class="pv"><div class="pv-stage is-image"><div class="art-img"><img src="' + HERO + '" alt="头图"></div></div></div>';
      else {
        let text = ART[name] || '';
        if (/\.json$/.test(name)) text = JSON.stringify(JSON.parse(text), null, 2);
        body = '<div class="pf-bar">' + MH.icon('file', 'ic-sm') + '<span class="pf-path mono">' + esc(name) + '</span>' + (/\.md$/.test(name) ? '' : MH.panel.wrapBtn()) + '</div>' + (/\.md$/.test(name) ? '<div class="pv"><div class="pv-stage is-doc"><div class="art-md">' + MH.md.render(text) + '</div></div></div>' : '<div class="pv"><div class="pv-stage is-code">' + MH.panel.codeHtml(text, name) + '</div></div>');
      }
    } else if (dock.tab === 'browser') {
      body = '<div class="br"><div class="br-bar"><button class="icon-btn icon-btn-sm" disabled>' + MH.icon('arrow-left') + '</button><button class="icon-btn icon-btn-sm" disabled>' + MH.icon('arrow-right') + '</button><button class="icon-btn icon-btn-sm">' + MH.icon('refresh') + '</button><input class="input br-url" value="http://localhost:5173/" readonly aria-label="网址"><span class="icon-btn icon-btn-sm">' + MH.icon('external') + '</span></div>' +
        '<iframe class="br-frame" sandbox="" title="演示页面" srcdoc="' + esc('<body style="margin:0;font-family:sans-serif"><img src="' + HERO + '" style="width:100%;display:block"><div style="padding:16px"><h2 style="margin:0 0 8px">精选日报</h2><p style="color:#555">首屏 1.2 s · 虚拟滚动已启用</p></div></body>') + '"></iframe><div class="br-note">演示：这里显示的是脚本生成的页面。真实使用时可以打开本地开发服务器或任意网址。</div></div>';
    } else body = MH.overview.planHtml(D);
    el.innerHTML = '<div class="demo-dock-in"><div class="pn-bar"><div class="pn-tabs" role="tablist">' + tab('preview', '产物查看') + tab('browser', '浏览器') + tab('plan', '计划') + '</div><span class="grow"></span><button class="icon-btn" type="button" data-action="demo-dock" aria-label="关闭">' + MH.icon('x') + '</button></div><div class="pn-body is-' + dock.tab + '">' + body + '</div></div>';
  }
  MH.actions['demo-art'] = (el) => { dock.open = true; dock.tab = 'preview'; dock.art = el.dataset.id; paintDock(); };
  MH.actions['demo-dock-tab'] = (el) => { dock.tab = el.dataset.tab; paintDock(); };
  MH.actions['demo-dock'] = () => { dock.open = !dock.open; paintDock(); };
  MH.actions['demo-ov'] = () => { const m = document.querySelector('.demo-main'); if (m) m.classList.toggle('has-ov'); };
  const wait = (ms) => new Promise((res, rej) => { const t = setTimeout(() => (alive ? res() : rej(new Error('stop'))), reduced() ? Math.min(ms, 60) : ms); timers.push(t); });
  function stop() { alive = false; timers.forEach(clearTimeout); timers = []; }
  /* 真实输入框（本地模式）：播放中发送被拦下；播放结束或停止后发送只在本页追加消息，不调后端 */
  let cmp = null, noteTimer = null;
  function note(t) { const n = document.querySelector('.demo-note'); if (!n) return; clearTimeout(noteTimer); n.textContent = t; n.hidden = !t; if (t) noteTimer = setTimeout(() => { n.hidden = true; }, 3200); }
  function mountComposer(host) {
    const h = host.querySelector('.demo-cmp-host'); if (!h || !MH.composer) return;
    cmp = MH.composer.create(h, { mode: 'home', local: {
      busy: () => alive,
      placeholder: () => (alive ? '演示播放中' : '在演示里试着发一条（只显示在本页，不会真的发送）'),
      onStop: () => { stop(); if (cmp) { const i = h.querySelector('textarea'); if (i) i.value = ''; cmp.refresh(); } note('演示已停止，可以自由输入'); },
      onSubmit: (text) => {
        if (alive) { note('演示播放中，发送不会生效；先点停止再试'); return false; }
        userMsg(esc(text)); note('演示模式：消息只显示在本页，没有发给智能体'); return true;
      }
    } });
    const ta = h.querySelector('textarea'); if (ta) { ta.classList.add('demo-input'); ta.value = ''; }
    cmp.refresh();
  }

  function view() { return document.querySelector('.demo-list'); }
  function scroll() { const s = document.querySelector('.demo-scroll'); if (s) s.scrollTo({ top: s.scrollHeight, behavior: reduced() ? 'auto' : 'smooth' }); }
  function add(html, cls) { const d = document.createElement('div'); d.className = 'demo-item ' + (cls || ''); d.innerHTML = html; view().appendChild(d); scroll(); return d; }
  function userMsg(text) { return add('<div class="um"><div class="um-bubble">' + text + '</div></div>', 'is-user'); }
  function agentMsg(engine) {
    const d = add('<div class="demo-am"><div class="demo-am-head">' + MH.tile(engine, 20) + '<b>' + esc(MH.engineName(engine)) + '</b><span class="demo-am-meta">默认模型</span></div><div class="demo-am-body"></div></div>', 'is-agent');
    return d.querySelector('.demo-am-body');
  }
  async function stream(el, text, cps, onTick) {
    let out = '';
    const step = Math.max(1, Math.round((cps || 60) / 20));
    for (let i = 0; i < text.length; i += step) { out = text.slice(0, i + step); el.innerHTML = MH.md.render(out); if (onTick) onTick(); await wait(50); }
    el.innerHTML = MH.md.render(text);
  }
  async function typeInto(input, text) { for (const ch of text) { input.value += ch; if (cmp) cmp.refresh(); await wait(38); } }

  async function play() {
    stop(); alive = true;
    const list = view(); if (!list) return; list.innerHTML = '';
    resetData(); paintOv(); paintDock();
    const input = document.querySelector('.demo-input'), menu = document.querySelector('.demo-cmd');
    const send = { classList: { add: () => { const b = document.querySelector('.demo-composer .cmp-send:not(.is-stop)'); if (b) b.classList.add('is-press'); }, remove: () => document.querySelectorAll('.demo-composer .cmp-send').forEach((b) => b.classList.remove('is-press')) } };
    note('');
    if (cmp) cmp.refresh();
    input.value = '';
    try {
      await wait(600);
      await typeInto(input, '首页太慢了，帮我优化，先排查再改，最后要有人复查');
      await wait(300); send.classList.add('is-press'); await wait(160); send.classList.remove('is-press');
      userMsg('首页太慢了，帮我优化，先排查再改，最后要有人复查'); input.value = '';
      const a0 = agentMsg('claude');
      await stream(a0, '这件事分成**排查、实现、复查**三段比较稳妥。可以用 `/team-new` 让我按这个思路组一个团队。', 90);
      await wait(700);
      await typeInto(input, '/');
      menu.hidden = false; menu.classList.add('is-in');
      await wait(700);
      menu.querySelector('[data-c="create"]').classList.add('is-active');
      await wait(500);
      menu.hidden = true; input.value = '/team-new ';
      await typeInto(input, '首页性能优化');
      await wait(300); send.classList.add('is-press'); await wait(160); send.classList.remove('is-press');
      userMsg('<span class="demo-cmd-chip">/team-new</span> 首页性能优化'); input.value = '';
      const a1 = agentMsg('claude');
      await stream(a1, '我建议这样的三人团队：先由 Grok 快速定位瓶颈，Codex 负责动手改，最后我来独立复查。你可以直接调整每位成员的模型和推理强度。', 90);
      const card = add(MH.teamRun.proposalHtml(TEAM, { demo: true }), 'is-card');
      D.src = [{ icon: 'file', text: 'lighthouse-before.json' }, { icon: 'globe', text: 'web.dev/articles/vitals' }];
      D.plan = { from: '团队「' + TEAM.name + '」', steps: TEAM.steps.map((s) => ({ text: s.role + ' · ' + MH.engineName(s.engine), st: 'todo' })) };
      paintOv();
      await wait(1600);
      const btn = card.querySelector('[data-action="tp-start"]'); btn.classList.add('is-press'); await wait(220);
      card.querySelector('.tp-card').replaceWith(Object.assign(document.createElement('div'), { innerHTML: MH.teamRun.proposalHtml(TEAM, { demo: true, state: 'running' }) }).firstChild);
      await runTeam();
      alive = false;
    } catch (e) { if (e.message !== 'stop') console.error(e); }
    if (cmp) { if (input && /^\s*$/.test(input.value) === false && !alive) input.value = ''; cmp.refresh(); }
  }

  async function runTeam() {
    const host = add('', 'is-run');
    const run = MH.teamRun.createRun(host, TEAM);
    const tasks = ['定位首屏最慢的三处', '懒加载 + 拆包 + 图片压缩', '复查改动并确认没有回归'];
    for (let i = 0; i < TEAM.steps.length; i++) { run.addMember(i, tasks[i]); await wait(140); scroll(); }
    D.subs = TEAM.steps.map((s) => ({ engine: s.engine, title: s.role, st: 'waiting' })); paintOv();
    await wait(500);
    run.setState(0, 'running'); step(0, 'run'); scroll();
    await stream(null || run.el.querySelectorAll('.tr-m-out')[0], '', 1);
    const outs = run.el.querySelectorAll('.tr-m-out');
    const s0 = '正在读取打包产物和性能记录…\n\n发现三处主要瓶颈：\n\n1. `vendor.js` 1.8 MB，首屏只用到 30%\n2. 头图 4 张原图共 6.2 MB，没有压缩\n3. 日报列表一次渲染 400 条';
    await streamTo(run, 0, s0); run.setState(0, 'done'); step(0, 'done'); art('perf-report.md'); await wait(300);
    run.handoff(0, 1, '交接给 Codex：3 个瓶颈和对应文件'); scroll(); await wait(700);
    run.setState(1, 'running'); step(1, 'run'); D.bg = [{ text: 'npm run dev -- --port 5173' }]; paintOv(); scroll();
    await streamTo(run, 1, '按侦察结论动手：\n\n- 路由级拆包，`vendor.js` 拆成 3 块按需加载\n- 头图转 WebP 并加 `loading="lazy"`\n- 列表改为虚拟滚动，首屏只渲染 30 条');
    run.file(1, 'src/home/index.js', 42, 17); await wait(250); run.file(1, 'src/components/DailyList.vue', 88, 61); await wait(250); run.file(1, 'vite.config.js', 12, 2); scroll();
    art('src/home/index.js'); art('src/components/DailyList.vue'); art('vite.config.js'); art('hero.webp');
    await wait(400); run.setState(1, 'done'); step(1, 'done'); await wait(300);
    run.handoff(1, 2, '交接给 Claude Code：3 个文件改动 + 本地测速结果'); scroll(); await wait(700);
    run.setState(2, 'running'); step(2, 'run'); scroll();
    await streamTo(run, 2, '复查了 3 个文件的改动：拆包边界合理，虚拟滚动保留了键盘导航。本地测速首屏 **3.9 s → 1.2 s**，没有发现回归。');
    run.setState(2, 'done'); step(2, 'done'); art('review.md'); art('lighthouse-after.json'); D.bg = []; paintOv(); await wait(500);
    run.summary('**结论**：首屏加载 3.9 s → 1.2 s，达到 1.5 s 目标。\n\n- 侦察（Grok）：定位 3 个瓶颈\n- 实现（Codex）：改动 3 个文件，+142 −80\n- 复查（Claude Code）：通过，无回归');
    scroll();
    const end = add('<div class="demo-end">演示结束 · <button class="link-btn" type="button" data-action="demo-replay">重新播放</button></div>', 'is-end');
    void end;
    await wait(600); dock.open = true; dock.tab = 'preview'; dock.art = 'src/home/index.js'; paintDock();
  }
  async function streamTo(run, i, text) {
    const step = 3; let out = '';
    for (let k = 0; k < text.length; k += step) { out = text.slice(0, k + step); run.el.querySelectorAll('.tr-member')[i].querySelector('.tr-m-out').innerHTML = MH.md.render(out); await wait(45); if (k % 30 === 0) scroll(); }
  }

  MH.actions['demo-replay'] = () => play();
  MH.actions['demo-exit'] = () => { stop(); location.href = location.pathname + '#/home'; };
  MH.on('demo:start-team', () => {});

  MH.views.demo = {
    title: () => '演示 · 对话里的团队',
    render() {
      return '<div class="demo-page">' +
        '<div class="demo-banner" role="note">' + MH.icon('eye', 'ic-sm') + '<b>演示模式</b><span>脚本回放，只在这个页面里运行：不调用模型、不读写任何任务或设置。</span><span class="grow"></span>' +
        '<button class="icon-btn icon-btn-sm" type="button" data-action="demo-ov" data-tip="任务概览" aria-label="任务概览">' + MH.icon('plan') + '</button><button class="icon-btn icon-btn-sm" type="button" data-action="demo-dock" data-tip="右侧面板" aria-label="右侧面板">' + MH.icon('panel-right') + '</button>' +
        '<button class="btn btn-plain btn-sm" type="button" data-action="demo-replay">重新播放</button><button class="btn btn-plain btn-sm" type="button" data-action="demo-exit">退出演示</button></div>' +
        '<div class="demo-body"><div class="demo-main has-ov"><div class="demo-scroll"><div class="demo-list"></div></div>' +
        '<div class="demo-composer-wrap"><div class="demo-composer"><div class="demo-cmd menu" hidden role="listbox" aria-label="命令">' +
          '<div class="menu-label">命令</div>' +
          '<div class="menu-item" data-c="team">' + MH.icon('users') + '<span class="mi-main"><span class="mi-title">/team</span></span><span class="mi-meta"><span class="cmp-mean">交给团队接力</span></span></div>' +
          '<div class="menu-item" data-c="create">' + MH.icon('sparkles') + '<span class="mi-main"><span class="mi-title">/team-new &lt;description&gt;</span></span><span class="mi-meta"><span class="cmp-mean">让智能体提议团队</span></span></div></div>' +
          '<div class="demo-cmp-host"></div><div class="demo-note" role="status" hidden></div></div></div>' +
        '<aside class="ov-card" aria-label="任务概览"></aside></div><div class="demo-dock-handle col-resizer" role="separator" aria-orientation="vertical" aria-label="调整右侧面板宽度" tabindex="0" data-tip="拖动调整宽度，双击恢复"></div><aside class="demo-dock" aria-label="右侧面板"></aside></div>' +
        '</div>';
    },
    mount(host) {
      const m = host.querySelector('.demo-main'); if (MH.demoDockResize) MH.demoDockResize(host.querySelector('.demo-body'));
      if (m && window.ResizeObserver) { const ro = new ResizeObserver(() => m.classList.toggle('ov-narrow', m.clientWidth < 1000)); ro.observe(m); }
      mountComposer(host);
      setTimeout(play, 300);
    },
    unmount() { stop(); if (cmp) { cmp.destroy(); cmp = null; } }
  };
})();