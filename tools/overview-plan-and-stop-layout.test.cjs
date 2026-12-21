'use strict';
// Real v05 CSS + icon/overview DOM structure in isolated headless Chrome.
// Zero network, zero .mh-local-app access, zero model/CLI calls.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

const CHROME = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, 'v05', rel), 'utf8');
const skipReason = !fs.existsSync(CHROME) ? 'Chrome unavailable' : false;

let browser;
before(async () => {
  if (skipReason) return;
  browser = await chromium.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'],
  });
});
after(async () => {
  if (browser) await browser.close();
});

test('overview 目标任务 aligns with step text and never overflows the card right edge', { skip: skipReason }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  try {
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    const styles = ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/overview.css'].map(read).join('\n');
    await page.setContent(
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>' + styles + '</style></head>' +
      '<body><div class="thread has-ov" style="position:relative;width:1000px;height:600px;">' +
      '<div class="ov-card is-pinned" id="card">' +
      '<section class="ov-sec ov-sec-plan"><button class="ov-plan-btn" type="button" data-action="ov-open" data-tab="plan">' +
      '<span class="ov-plan-top">' +
      '<svg class="ov-task-ic" viewBox="0 0 16 16" fill="none"><path d="M2.1 4.6l1.35 1.35 2.45-2.6M8.2 4.7h5.6" stroke="currentColor" stroke-width="1.55"/></svg>' +
      '<span class="ov-plan-title">目标任务</span><span class="ov-count">1/7</span></span>' +
      '<ol class="ov-plan">' +
      '<li class="is-done"><span class="ov-check"><svg class="ic" viewBox="0 0 24 24"><path d="M5.5 12.75l4 4 9-9.5"/></svg></span><span class="ov-txt">截取当前界面（首页/对话/中断/看板/设置）用作对比基线并核对间距细节</span></li>' +
      '<li class="is-run"><span class="ov-check"></span><span class="ov-txt shimmer">配色令牌：暖黄灰改为中性灰阶，降低描边对比度与圆角光影强度，避免溢出</span></li>' +
      '<li class="is-todo"><span class="ov-check"></span><span class="ov-txt">去掉中断/停止后的边框提醒卡片，改为安静的内联提示行</span></li>' +
      '</ol><span class="ov-more-note">还有 1 步</span></button></section>' +
      '</div></div></body></html>'
    );
    const metrics = await page.evaluate(() => {
      const btn = document.querySelector('.ov-sec-plan .ov-plan-btn');
      const plan = document.querySelector('.ov-sec-plan .ov-plan');
      const title = document.querySelector('.ov-plan-title');
      const count = document.querySelector('.ov-plan-top .ov-count');
      const rows = [...document.querySelectorAll('.ov-sec-plan .ov-plan li')];
      const txts = [...document.querySelectorAll('.ov-sec-plan .ov-plan li .ov-txt')];
      const more = document.querySelector('.ov-sec-plan .ov-more-note');
      const r = el => el.getBoundingClientRect();
      return {
        btnClientW: btn.clientWidth,
        btnScrollW: btn.scrollWidth,
        planScrollW: plan.scrollWidth,
        btnRect: { left: r(btn).left, right: r(btn).right },
        titleLeft: r(title).left,
        countRight: r(count).right,
        txtLefts: txts.map(x => r(x).left),
        moreTextLeft: r(more).left + parseFloat(getComputedStyle(more).paddingLeft),
        rowRights: rows.map(x => r(x).right),
      };
    });
    assert.ok(metrics.planScrollW <= metrics.btnClientW + 1, 'plan list must not overflow button width: ' + JSON.stringify(metrics));
    assert.ok(metrics.btnScrollW <= metrics.btnClientW + 1, 'plan button must not overflow horizontally: ' + JSON.stringify(metrics));
    for (const right of metrics.rowRights) {
      assert.ok(right <= metrics.btnRect.right + 0.5, 'step row right edge exceeds button: ' + JSON.stringify(metrics));
    }
    for (const left of metrics.txtLefts) {
      assert.ok(Math.abs(left - metrics.titleLeft) <= 1, 'step text must align vertically with 目标任务: ' + JSON.stringify(metrics));
    }
    assert.ok(Math.abs(metrics.moreTextLeft - metrics.titleLeft) <= 1, 'more-note text must align with 目标任务: ' + JSON.stringify(metrics));
  } finally {
    await context.close();
  }
});

test('swarm overview keeps the title horizontal and every status inside a narrow card', { skip: skipReason }, async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 840 }, reducedMotion: 'reduce' });
  try {
    await page.route('**/*', route => route.abort());
    const styles = ['tokens', 'base', 'components', 'overview', 'polish', 'swarm'].map(name => read('css/' + name + '.css')).join('\n');
    await page.setContent('<html lang="zh-CN"><head><style>' + styles + '</style></head><body><div class="thread"><aside class="ov-card is-pinned"></aside></div></body></html>');
    await page.addScriptTag({ content: 'window.MH = { model: {}, on() {}, actions: {}, esc: String };' });
    for (const name of ['icons', 'swarm-ui', 'overview']) await page.addScriptTag({ content: read('js/' + name + '.js') });
    for (const width of [224, 280]) {
      const metrics = await page.evaluate(width => {
        const counts = { running: 3, interrupted: 2, unknown: 2, idle: 1, killed: 9, done: 18 };
        const subs = Object.entries(counts).flatMap(([st, count]) => Array.from({ length: count }, (_, i) => ({ st, title: st + '-' + i })));
        const card = document.querySelector('.ov-card');
        card.style.width = width + 'px';
        card.innerHTML = MH.overview.cardHtml({ subs, swarm: { available: true, active: true, counts: { posts: 26 } }, bg: [], arts: [], src: [] });
        const header = card.querySelector('.ov-subs.ov-h');
        const title = card.querySelector('.ov-swarm-head > span:last-child');
        const summary = header.querySelector('.ov-count');
        const ratio = card.querySelector('.ov-swarm-ratio');
        const range = document.createRange();
        range.selectNodeContents(title);
        const titleLines = range.getClientRects().length;
        range.selectNodeContents(summary);
        const summaryRects = [...range.getClientRects()];
        const box = header.getBoundingClientRect();
        const allVisible = summaryRects.every(rect => rect.left >= box.left - 1 && rect.right <= box.right + 1);
        return {
          titleLines,
          summaryLines: summaryRects.length,
          allVisible,
          summary: summary.textContent,
          ratio: ratio ? ratio.textContent : '',
          overflow: header.scrollWidth - header.clientWidth,
        };
      }, width);
      assert.equal(metrics.titleLines, 1, JSON.stringify(metrics));
      assert.equal(metrics.summaryLines, 1, JSON.stringify(metrics));
      assert.ok(metrics.allVisible && metrics.overflow <= 1, JSON.stringify(metrics));
      assert.match(metrics.summary, /3 运行中/);
      assert.match(metrics.ratio, /18\/26 完成/);
    }
    const settled = await page.evaluate(() => {
      const members = [
        ...Array.from({ length: 5 }, (_, i) => ({ name: 'w-' + i, state: 'done', isMonitor: false })),
        ...Array.from({ length: 4 }, (_, i) => ({ name: 'retired-' + i, state: 'killed', postedDone: true, isMonitor: false })),
        { name: 'monitor', state: 'idle', isMonitor: true },
      ];
      const subs = members.map((m) => ({ st: m.state, title: m.name, isSwarm: true, swarmMember: m, postedDone: Boolean(m.postedDone) }));
      const card = document.querySelector('.ov-card');
      card.style.width = '280px';
      card.innerHTML = MH.overview.cardHtml({
        subs,
        swarm: { available: true, active: false, status: 'completed', members, counts: { posts: 95 } },
        bg: [], arts: [], src: [],
      });
      const sec = card.querySelector('.ov-sec-swarm.is-settled');
      const badge = sec?.querySelector('.ov-count.is-done');
      const meta = sec?.querySelector('.ov-swarm-meta');
      const fill = sec?.querySelector('.ov-swarm-progress-fill.is-done');
      return {
        settled: Boolean(sec),
        badge: badge ? badge.textContent : '',
        meta: meta ? meta.textContent : '',
        fillWidth: fill ? fill.style.width : '',
      };
    });
    assert.equal(settled.settled, true, JSON.stringify(settled));
    assert.equal(settled.badge, '已完成');
    assert.match(settled.meta, /9\/9 已完成/);
    assert.equal(settled.fillWidth, '100%');
  } finally {
    await page.close();
  }
});

test('composer stop button icon size and neutral ring style render crisply in normal and split views', { skip: skipReason }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  try {
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    const styles = ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/composer.css', 'css/thread.css'].map(read).join('\n');
    await page.setContent('<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>' + styles + '</style></head><body><div id="host"></div></body></html>');
    await page.addScriptTag({ content: read('js/icons.js') });
    const normal = await page.evaluate(() => {
      document.getElementById('host').innerHTML =
        '<div class="cmp"><div class="cmp-card"><div class="cmp-bar"><div class="cmp-controls"><div class="cmp-submit-slot">' +
        '<button class="cmp-send" type="button" data-cmp="send">' + window.MH.icon('arrow-up') + '</button>' +
        '<button class="cmp-send is-stop" type="button" data-cmp="stop">' + window.MH.icon('stop') + '</button>' +
        '</div></div></div></div></div>';
      const send = document.querySelector('.cmp-send[data-cmp="send"]');
      const stop = document.querySelector('.cmp-send.is-stop');
      const stopSvg = stop.querySelector('.ic');
      const stopRect = stopSvg.querySelector('rect');
      const csSend = getComputedStyle(send);
      const csStop = getComputedStyle(stop);
      return {
        sendBg: csSend.backgroundColor,
        stopBg: csStop.backgroundColor,
        sendBgImg: csSend.backgroundImage,
        stopBgImg: csStop.backgroundImage,
        stopBox: stop.getBoundingClientRect(),
        svgBox: stopSvg.getBoundingClientRect(),
        rectBox: stopRect.getBoundingClientRect(),
      };
    });
    assert.notEqual(normal.sendBg, normal.stopBg, 'send and stop buttons must have distinct surface colors');
    assert.equal(normal.sendBgImg, 'none', 'send button should be flat without plastic gradient');
    assert.equal(normal.stopBgImg, 'none', 'stop button should be flat without plastic gradient');
    assert.ok(Math.abs(normal.svgBox.width - 22) <= 0.5 && Math.abs(normal.svgBox.height - 22) <= 0.5, JSON.stringify(normal.svgBox));
    assert.ok(normal.rectBox.width >= 8.5 && normal.rectBox.height >= 8.5, 'stop square must be clearly visible (>=8.5px): ' + JSON.stringify(normal.rectBox));

    const split = await page.evaluate(() => {
      document.documentElement.classList.add('is-splitting');
      document.getElementById('host').innerHTML =
        '<div class="stage is-split"><div class="view"><div class="cmp"><div class="cmp-bar"><div class="cmp-controls"><div class="cmp-submit-slot">' +
        '<button class="cmp-send is-stop" type="button" data-cmp="stop">' + window.MH.icon('stop') + '</button>' +
        '</div></div></div></div></div></div>';
      const stopSvg = document.querySelector('.cmp-send.is-stop .ic');
      return { svgBox: stopSvg.getBoundingClientRect(), rectBox: stopSvg.querySelector('rect').getBoundingClientRect() };
    });
    assert.ok(Math.abs(split.svgBox.width - 18) <= 0.5 && Math.abs(split.svgBox.height - 18) <= 0.5, JSON.stringify(split.svgBox));
    assert.ok(split.rectBox.width >= 7 && split.rectBox.height >= 7, 'split stop square must remain crisp: ' + JSON.stringify(split.rectBox));
  } finally {
    await context.close();
  }
});

test('overview renders format-colored file badges for 输出内容 and real image thumbnails for 来源', { skip: skipReason }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' });
  try {
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3000);
    const styles = ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/content.css', 'css/overview.css'].map(read).join('\n');
    await page.setContent('<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8"><style>' + styles + '</style></head><body><div class="thread has-ov"><aside class="ov-card is-pinned" id="card"></aside></div></body></html>');
    await page.addScriptTag({ content: 'window.MH={esc:s=>String(s==null?"":s).replace(/[&<>"\']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\\"":"&quot;","\'":"&#39;"}[c])),basename:p=>String(p||"").split(/[\\\\/]/).pop(),on:()=>{},actions:{},model:{session:()=>null,sessionTasks:()=>[],sessionWorkflows:()=>[],childrenOf:()=>[],nativeAgentsOf:()=>[]},panel:{artList:()=>[{id:"a1",name:"relay.js",type:"code",thumb:null},{id:"a2",name:"composer.css",type:"code",thumb:null},{id:"a3",name:"README.md",type:"md",thumb:null}],changeCount:()=>0,changeStat:()=>({files:0,adds:0,dels:0})}};' });
    await page.addScriptTag({ content: read('js/icons.js') });
    await page.addScriptTag({ content: read('js/overview.js') });
    const res = await page.evaluate(() => {
      const s = {
        id: 's1', title: 't', project: '/p',
        messages: [{
          id: 'm1', role: 'user', text: 'check',
          attachments: [
            { id: 'a_0123456789abcdef', kind: 'image', name: 'image.png', mime: 'image/png', preview: '/api/files/a_0123456789abcdef' },
            { id: 'a_fedcba9876543210', kind: 'file', name: 'config.json' },
          ],
        }],
      };
      const d = window.MH.overview.data(s);
      document.getElementById('card').innerHTML = window.MH.overview.cardHtml(d);
      const jsBadge = document.querySelector('[data-action="ov-art"][data-id="a1"] .ft-badge');
      const cssBadge = document.querySelector('[data-action="ov-art"][data-id="a2"] .ft-badge');
      const docBadge = document.querySelector('[data-action="ov-art"][data-id="a3"] .ft-badge');
      const srcImg = document.querySelector('[data-action="ov-img"] img.ov-thumb.is-img');
      const srcCfg = document.querySelector('[data-action="ov-goto"] .ft-badge[data-ft="cfg"]');
      return {
        jsFt: jsBadge && jsBadge.getAttribute('data-ft'),
        cssFt: cssBadge && cssBadge.getAttribute('data-ft'),
        docFt: docBadge && docBadge.getAttribute('data-ft'),
        jsColor: jsBadge ? getComputedStyle(jsBadge).color : null,
        cssColor: cssBadge ? getComputedStyle(cssBadge).color : null,
        docColor: docBadge ? getComputedStyle(docBadge).color : null,
        srcImgSrc: srcImg ? srcImg.getAttribute('src') : null,
        srcImgSize: srcImg ? { w: srcImg.getBoundingClientRect().width, h: srcImg.getBoundingClientRect().height } : null,
        hasSrcCfg: Boolean(srcCfg),
      };
    });
    assert.equal(res.jsFt, 'js');
    assert.equal(res.cssFt, 'css');
    assert.equal(res.docFt, 'doc');
    assert.notEqual(res.jsColor, res.cssColor, 'JS and CSS badges must have distinct colors');
    assert.notEqual(res.jsColor, res.docColor, 'JS and MD badges must have distinct colors');
    assert.equal(res.srcImgSrc, '/api/files/a_0123456789abcdef');
    assert.ok(res.srcImgSize.w >= 20 && res.srcImgSize.h >= 20, JSON.stringify(res.srcImgSize));
    assert.equal(res.hasSrcCfg, true);
  } finally {
    await context.close();
  }
});
