'use strict';
// Real isolated Chrome DOM executing the production sidebar renderer/scheduler.
// Synthetic markup only: no MH boot, native reader, credentials, CLI, provider or remote access.
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { chromium } = require('./node_modules/playwright-core');
const root = path.resolve(__dirname, '..'), evidence = path.join(root, '.artifacts/mh-sidebar-project-controls-20261026/scroll');
const run = path.join(evidence, randomUUID()), sourcePath = process.env.MH_SIDEBAR_SCROLL_SOURCE || path.join(root, 'v05/js/shell.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const start = source.includes('  function sidebarNodeKey(') ? source.indexOf('  function sidebarNodeKey(') : source.indexOf('  MH.renderSidebar = function () {');
const finish = source.indexOf('  /* ================= 顶栏右侧', start);
const eventsStart = source.indexOf("  ['sessions', 'nativeSessions', 'tasks',");
const eventsEnd = source.indexOf("  MH.on('sessions', () => MH.tabs.prune()", eventsStart);
if (start < 0 || finish < 0 || eventsStart < 0 || eventsEnd < 0) throw Error('production seam not found');
const execution = source.slice(start, finish) + source.slice(eventsStart, eventsEnd);
let context, page;
const results = [];
before(async () => {
  fs.mkdirSync(run, { recursive: true });
  context = await chromium.launchPersistentContext(path.join(run, 'profile'), { executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, viewport: { width: 1100, height: 720 }, args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  await context.route('**/*', route => route.abort());
});
after(async () => {
  if (context) await context.close();
  fs.writeFileSync(path.join(run, 'result.json'), JSON.stringify({ sourcePath, sourceSha256: createHash('sha256').update(source).digest('hex').toUpperCase(), checks: results, chromeClosed: !!context, isolatedProfile: true, nativeFilesRead: 0, realKeyReads: 0, inferenceCalls: 0 }, null, 2) + '\n');
});
beforeEach(async () => {
  page = await context.newPage();
  await page.setContent('<style>#sidebar{height:420px;width:280px;display:flex;flex-direction:column}.sb-head,.sb-top{height:30px;flex-shrink:0}.sb-scroll{flex:1;min-height:0;overflow:auto}.sb-row{display:block;height:30px;width:100%;box-sizing:border-box}.sb-project[data-open=false] .sb-sub{display:none}</style><aside id="sidebar"></aside>');
  await page.evaluate(() => {
    window.__rows = Array.from({ length: 200 }, (_, i) => ({ id: 's' + i, text: 'Synthetic conversation ' + i, status: 'idle' }));
    window.__counts = { sidebarRootWrites: 0, rail: 0, tabs: 0 };
    const el = document.querySelector('#sidebar'), descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    Object.defineProperty(el, 'innerHTML', { get() { return descriptor.get.call(this); }, set(value) { __counts.sidebarRootWrites++; return descriptor.set.call(this, value); } });
    window.__markup = () => '<div class="sb-head"><button data-action="workspace">Workspace</button></div><div class="sb-top">New task</div><div class="sb-scroll">' +
      Array.from({ length: 25 }, (_, group) => '<div class="sb-project" data-folder-key="folder-' + group + '" data-open="true"><button class="sb-row sb-proj" data-action="toggle-project" data-key="folder-' + group + '">Folder ' + group + '</button><div class="sb-sub">' +
        __rows.slice(group * 8, group * 8 + 8).map(row => '<a class="sb-row" href="#/task/' + row.id + '" data-session="' + row.id + '" data-status="' + row.status + '"><span class="label">' + row.text + '</span></a>').join('') + '</div></div>').join('') + '</div>';
    const listeners = new Map();
    window.MH = { model: { ready: true }, state: { route: { name: 'home', params: {} } }, $: selector => document.querySelector(selector),
      on(event, fn) { const list = listeners.get(event) || []; list.push(fn); listeners.set(event, list); return () => {}; },
      emit(event, value) { for (const fn of listeners.get(event) || []) fn(value); },
      menu: { isOpen: () => !!window.__menuAnchor, anchor: () => window.__menuAnchor },
      renderRail() { __counts.rail++; }, tabs: { render() { __counts.tabs++; } }, island: { refresh() {} } };
  });
  await page.evaluate(execution => {
    const MH = window.MH, M = MH.model;
    const sidebarApp = () => __markup(), sidebarSettings = () => '<div class="sb-settings-head">Settings</div><div class="sb-scroll"><nav>' + '<button class="sb-row">General</button>'.repeat(80) + '</nav></div>';
    eval(execution); MH.renderSidebar();
    window.__initialScroll = document.querySelector('.sb-scroll');
  }, execution);
});
afterEach(async () => { if (page) await page.close(); });
async function frames() { await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))); }
test('unchanged sidebar renders retain the native scroll container and skip all root DOM writes', async () => {
  const result = await page.evaluate(() => { const el = __initialScroll; el.scrollTop = 850; const row = document.querySelector('[data-session="s50"]'); const before = __counts.sidebarRootWrites; for (let i=0;i<20;i++) MH.renderSidebar(); return { sameScroll: el === document.querySelector('.sb-scroll'), sameRow: row === document.querySelector('[data-session="s50"]'), writes: __counts.sidebarRootWrites-before, top: document.querySelector('.sb-scroll').scrollTop }; });
  assert.equal(result.sameScroll, true); assert.equal(result.sameRow, true); assert.equal(result.writes, 0); assert.equal(result.top, 850); results.push({ name: 'unchanged-scroll-and-rows', passed: true });
});
test('background task status updates patch the affected row without replacing the scroll container or an unrelated row', async () => {
  await page.evaluate(() => { __initialScroll.scrollTop=900; window.__unchangedRow=document.querySelector('[data-session="s50"]'); __rows[5].status='queued'; MH.emit('tasks'); }); await frames();
  const result = await page.evaluate(() => ({ sameScroll: __initialScroll === document.querySelector('.sb-scroll'), sameRow: __unchangedRow === document.querySelector('[data-session="s50"]'), status: document.querySelector('[data-session="s5"]').dataset.status, top: document.querySelector('.sb-scroll').scrollTop }));
  assert.equal(result.sameScroll, true); assert.equal(result.sameRow, true); assert.equal(result.status, 'queued'); assert.equal(result.top, 900); results.push({ name: 'dirty-status-patches-one-tree', passed: true });
});
test('insertion above the viewport retains the same visible conversation at the same pixel anchor', async () => {
  const result=await page.evaluate(() => { const scroll=__initialScroll; scroll.scrollTop=960; const anchor=document.querySelector('[data-session="s30"]'), before=anchor.getBoundingClientRect().top; __rows.unshift({id:'new-before',text:'New background conversation',status:'idle'}); MH.renderSidebar(); return { sameScroll:scroll===document.querySelector('.sb-scroll'),sameAnchor:anchor===document.querySelector('[data-session="s30"]'),before,after:document.querySelector('[data-session="s30"]').getBoundingClientRect().top,top:document.querySelector('.sb-scroll').scrollTop }; });
  assert.equal(result.sameScroll,true); assert.equal(result.sameAnchor,true); assert.ok(Math.abs(result.after-result.before)<=1,JSON.stringify(result)); results.push({name:'background-insertion-keeps-visible-anchor',passed:true,...result});
});
test('a focused sidebar control survives an unrelated dirty update with its node identity intact', async()=>{
  const result=await page.evaluate(()=>{ const button=document.querySelector('[data-key="folder-8"]');button.focus({preventScroll:true});__rows[0].text='Changed elsewhere';MH.renderSidebar();return{same:document.activeElement===button,connected:button.isConnected}; });
  assert.equal(result.same,true);assert.equal(result.connected,true);results.push({name:'focus-and-control-identity',passed:true});
});
test('event bursts coalesce in one animation frame and unchanged dirty events do not rebuild sidebar DOM',async()=>{
  await page.evaluate(()=>{ window.__beforeWrites=__counts.sidebarRootWrites;window.__beforeRail=__counts.rail;for(let i=0;i<10;i++)for(const e of ['sessions','tasks','nativeSessions','seen','git'])MH.emit(e); });await frames();
  const result=await page.evaluate(()=>({writes:__counts.sidebarRootWrites-__beforeWrites,rail:__counts.rail-__beforeRail,same:__initialScroll===document.querySelector('.sb-scroll')}));
  assert.equal(result.writes,0);assert.equal(result.rail,1);assert.equal(result.same,true);results.push({name:'event-burst-no-sidebar-rebuild',passed:true});
});
test('menu anchors postpone background shell updates and remain connected until the menu closes',async()=>{
  await page.evaluate(()=>{window.__menuAnchor=document.querySelector('[data-key="folder-2"]');__rows[0].status='queued';MH.emit('tasks');});await frames();
  assert.equal(await page.evaluate(()=>__menuAnchor.isConnected),true);assert.equal(await page.locator('[data-session="s0"]').getAttribute('data-status'),'idle');
  await page.evaluate(()=>{window.__menuAnchor=null;MH.refreshShell();});await frames();assert.equal(await page.locator('[data-session="s0"]').getAttribute('data-status'),'queued');results.push({name:'menu-anchor-gate',passed:true});
});
test('navigating to settings preserves the conversation sidebar node and scroll position',async()=>{
  const result=await page.evaluate(()=>{__initialScroll.scrollTop=600;MH.state.route={name:'settings',params:{section:'general'}};MH.renderSidebar();const after=document.querySelector('.sb-scroll');MH.renderSidebar();return{same:after===__initialScroll,stable:after===document.querySelector('.sb-scroll'),mode:document.querySelector('#sidebar').dataset.mode,top:after.scrollTop};});
  assert.equal(result.same,true);assert.equal(result.stable,true);assert.equal(result.mode,'app');assert.equal(result.top,600);results.push({name:'settings-preserves-sidebar-state',passed:true});
});
test('closed folder headers remain stable anchors when background activity reorders folders',async()=>{
 const result=await page.evaluate(()=>{
   const original=__markup;window.__markup=()=>original().replaceAll('data-open="true"','data-open="false"');MH.renderSidebar();
   const scroll=document.querySelector('.sb-scroll');scroll.style.overflowAnchor='none';scroll.scrollTop=300;
   const anchor=document.querySelector('[data-key="folder-10"]'),before=anchor.getBoundingClientRect().top,folded=__markup;
   window.__markup=()=>{const t=document.createElement('template');t.innerHTML=folded();const list=t.content.querySelector('.sb-scroll');list.insertBefore(list.lastElementChild,list.firstElementChild);return t.innerHTML;};
   MH.renderSidebar();return{sameScroll:scroll===document.querySelector('.sb-scroll'),sameAnchor:anchor===document.querySelector('[data-key="folder-10"]'),before,after:anchor.getBoundingClientRect().top};
 });assert.equal(result.sameScroll,true);assert.equal(result.sameAnchor,true);assert.ok(Math.abs(result.after-result.before)<=1,JSON.stringify(result));results.push({name:'closed-folder-reorder-anchor',passed:true,...result});
});
test('removing a visible conversation preserves subsequent node identity and removes only the intended row',async()=>{
 const result=await page.evaluate(()=>{const scroll=__initialScroll;scroll.scrollTop=450;const row=document.querySelector('[data-session="s30"]');__rows.splice(15,1);MH.renderSidebar();return{sameScroll:scroll===document.querySelector('.sb-scroll'),sameRow:row===document.querySelector('[data-session="s30"]'),removed:!document.querySelector('[data-session="s15"]'),unique:document.querySelectorAll('[data-session="s30"]').length};});
 assert.equal(result.sameScroll,true);assert.equal(result.sameRow,true);assert.equal(result.removed,true);assert.equal(result.unique,1);results.push({name:'row-removal-without-neighbor-replacement',passed:true});
});
