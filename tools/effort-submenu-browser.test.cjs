'use strict';
// Production core + extracted production composer picker functions in isolated Chrome.
// Synthetic catalogs only; every network request is aborted, no service/CLI/auth/model access.
const { test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'v05', name), 'utf8');
const composer = read('js/composer.js');
function section(start, end) { const a = composer.indexOf(start), b = composer.indexOf(end, a); assert.ok(a >= 0 && b > a, start); return composer.slice(a, b); }
const functions = section('  function effortsOf(', '  function teamById(') +
  section('    async function modelMenu(', '    async function selectPiModel(') +
  section('    function effortMenu(', '    function permissionForNextTurn(');
const evidence = path.join(root, '.artifacts/mh-effort-submenu-20261101/evidence/tester');
const placementEvidence = path.join(root, '.artifacts/mh-submenu-position-20261101/evidence');
let browser, context, page, errors;
before(async () => { browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
  args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] }); });
after(async () => { if (browser) await browser.close(); });
beforeEach(async () => {
  errors = []; context = await browser.newContext({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => route.abort()); page = await context.newPage(); page.setDefaultTimeout(2500);
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<main id="view"><div id="composer-fixture"><button id="model-chip" type="button">Synthetic model</button><textarea id="draft">Synthetic draft remains</textarea></div></main><button id="outside">Outside</button>');
  for (const css of ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/composer.css']) await page.addStyleTag({ content: read(css) });
  await page.addStyleTag({ content: '#composer-fixture{position:fixed;left:520px;bottom:50px;width:200px}#model-chip{height:36px;width:200px}#draft{width:200px}#outside{position:fixed;top:4px;left:4px}.menu{animation:none!important}.menu.is-leaving{animation:none!important;visibility:hidden}' });
  await page.addScriptTag({ content: read('js/core.js') }); await page.addScriptTag({ content: read('js/icons.js') });
  await page.addScriptTag({ content: `(()=>{
    const MH=window.MH, listeners=new Map(), records=[], errors=[];let catalogEpoch=1,piSelectionEpoch=0,modelDiscoveryIntent=false;
    MH.on=(name,fn)=>{if(!listeners.has(name))listeners.set(name,new Set());listeners.get(name).add(fn);return()=>listeners.get(name).delete(fn);};
    MH.emit=(name,value)=>{for(const fn of [...(listeners.get(name)||[])])fn(value);};
    MH.engineName=String;MH.effortLabel=value=>value;MH.ago=String;MH.toast=()=>{};
    const modelRows=Array.from({length:35},(_,i)=>({id:'synthetic/model-'+i,name:'Synthetic model '+i,defaultEffort:'medium',supportedEfforts:['low','medium','high']}));
    const source={id:'synthetic-source',name:'Synthetic source',revision:7,models:modelRows};
    const catalog={status:'ready',identityVerification:'verified',models:modelRows,currentModel:modelRows[0].id,currentEffort:'medium'};
    const M=MH.model={ready:true,settings:{},modelSources:[source],modelSourcesLoaded:true,modelSource:id=>id===source.id?source:null,
      modelCatalog:()=>catalog,modelCatalogEpoch:()=>catalogEpoch,piBindingLocked:()=>false,session:()=>null,
      loadModels:()=>{throw Error('NO_CATALOG_NETWORK');},loadModelSources:()=>{throw Error('NO_SOURCE_NETWORK');}};
    MH.views={home:{render:()=>'<p>Synthetic home</p>'},settings:{render:()=>'<p>Synthetic settings</p>'}};
    const st={target:{kind:'agent',id:'pi'},project:'C:/synthetic/project',sourceConnectionId:source.id,sourceConnectionRevision:7,model:modelRows[0].id,effort:null};
    const el=document.getElementById('composer-fixture'),input=document.getElementById('draft'),esc=MH.esc,local=null;
    const liveChip=anchor=>anchor&&anchor.isConnected?anchor:document.getElementById('model-chip'),getSession=()=>null;
    const sourceLocked=()=>false,bindingNotice=()=>{},persistChoice=()=>records.push(JSON.parse(JSON.stringify(st))),renderBar=()=>{},
      setError=value=>errors.push(value),selectedCatalog=()=>catalog,spaceAllows=()=>true,spaceOf=()=>null,SP={isEnforced:()=>false},
      modelName=(engine,id)=>id,selectPiModel=()=>{throw Error('MODEL_MUST_NOT_CHANGE');};
    const originalOpen=MH.menu.open;MH.menu.open=(anchor,options)=>{window.rootMenuOptions=options;return originalOpen(anchor,options);};
    ${functions}
    document.getElementById('model-chip').addEventListener('click',event=>modelMenu(event.currentTarget));
    window.submenuTest={st,source,catalog,records,errors,open:()=>modelMenu(document.getElementById('model-chip')),
      native:()=>{st.target.id='codex';st.sourceConnectionId=null;st.sourceConnectionRevision=null;},
      mutate:name=>{if(name==='model')st.model='different-model';if(name==='source')st.sourceConnectionId='different-source';if(name==='project')st.project='C:/different-project';
        if(name==='revision')st.sourceConnectionRevision++;if(name==='metadata')source.revision++;if(name==='catalog')catalogEpoch++;if(name==='unmount')el.remove();},
      parentUpdate:()=>MH.menu.update(window.rootMenuOptions.items),route:()=>MH.go('#/settings')};
  })();` });
});
afterEach(async () => { try { assert.deepEqual(errors, []); } finally { await context.close(); } });
const rootMenu = () => page.locator('.menu:not(.menu-submenu):not(.is-leaving)[aria-label="选择模型"]');
const childMenu = () => page.locator('.menu-submenu:not(.is-leaving)');
const effortRow = () => rootMenu().locator('.menu-item').filter({ has: page.locator('.mi-title', { hasText: /^思考强度$/ }) });
async function open(engine = 'pi') { if (engine !== 'pi') await page.evaluate(() => submenuTest.native()); await page.locator('#model-chip').click(); await rootMenu().waitFor(); }
async function openChild(mode = 'click') {
  const row = effortRow(); await row.scrollIntoViewIfNeeded();
  if (mode === 'hover') await row.hover();
  else if (mode === 'keyboard') { await row.focus(); await page.keyboard.press('ArrowRight'); }
  else await row.click();
  await childMenu().waitFor();
}

test('hover opens effort to the side without replacing the model menu, search node or query', async () => {
  await open(); const parent = await rootMenu().elementHandle(), search = await rootMenu().locator('input').elementHandle();
  await rootMenu().locator('input').fill('思考'); await openChild('hover');
  assert.equal(await parent.evaluate(node => node === document.querySelector('.menu:not(.menu-submenu):not(.is-leaving)')), true);
  assert.equal(await search.evaluate(node => node === document.querySelector('.menu:not(.menu-submenu) input')), true);
  assert.equal(await rootMenu().locator('input').inputValue(), '思考');
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  const left = await rootMenu().boundingBox(), right = await childMenu().boundingBox();
  assert.ok(right.x >= left.x + left.width - 12);
  assert.equal(await effortRow().getAttribute('aria-expanded'), 'true');
});

test('clicking the effort row preserves the long model list scroll and exact root node', async () => {
  await open(); await effortRow().scrollIntoViewIfNeeded();
  const parent = await rootMenu().elementHandle(), before = await rootMenu().evaluate(node => node.scrollTop);
  assert.ok(before > 0); await openChild();
  assert.equal(await rootMenu().evaluate(node => node.scrollTop), before);
  assert.equal(await parent.evaluate(node => node.isConnected && !node.classList.contains('is-leaving')), true);
});

test('ArrowRight opens the child and child Left or Escape returns focus to the same parent row', async () => {
  await open();
  for (const key of ['ArrowLeft', 'Escape']) {
    await openChild('hover');
    await openChild('keyboard');
    assert.equal(await childMenu().evaluate(node => node.contains(document.activeElement)), true);
    await page.keyboard.press(key); await childMenu().waitFor({ state: 'detached' });
    assert.equal(await rootMenu().count(), 1);
    assert.equal(await effortRow().evaluate(node => node === document.activeElement), true);
    assert.equal(await effortRow().getAttribute('aria-expanded'), 'false');
  }
  await page.keyboard.press('ArrowUp');
  assert.equal(await effortRow().evaluate(node => node === document.activeElement), false);
  await page.keyboard.press('ArrowDown');
  assert.equal(await effortRow().evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Escape'); await rootMenu().waitFor({ state: 'detached' });
});

test('selecting one effort persists once and preserves model, source, source revision, project and draft', async () => {
  await open(); const before = await page.evaluate(() => JSON.parse(JSON.stringify(submenuTest.st)));
  await openChild(); assert.equal(await childMenu().evaluate(node => node.contains(document.activeElement)), true);
  await childMenu().locator('.menu-item').filter({ has: page.locator('.mi-title', { hasText: /^high$/ }) }).click();
  const result = await page.evaluate(() => ({ state: submenuTest.st, saved: submenuTest.records, errors: submenuTest.errors }));
  assert.equal(result.saved.length, 1); assert.equal(result.state.effort, 'high');
  for (const key of ['model', 'sourceConnectionId', 'sourceConnectionRevision', 'project']) assert.equal(result.state[key], before[key]);
  assert.deepEqual(result.errors, []); assert.equal(await page.locator('#draft').inputValue(), 'Synthetic draft remains');
  assert.equal(await page.locator('.menu:not(.is-leaving)').count(), 0);
});

for (const change of ['model', 'source', 'project', 'revision', 'metadata', 'catalog', 'unmount'])
  test('a stale ' + change + ' context cannot persist an effort leaf selection', async () => {
    await open(); await openChild(); await page.evaluate(change => submenuTest.mutate(change), change);
    await childMenu().locator('.menu-item').filter({ has: page.locator('.mi-title', { hasText: /^high$/ }) }).click();
    const result = await page.evaluate(() => ({ saved: submenuTest.records, errors: submenuTest.errors, effort: submenuTest.st.effort }));
    assert.equal(result.saved.length, 0); assert.equal(result.effort, null); assert.ok(result.errors.length > 0);
  });

test('a disabled effort row does not open a child by hover, click or ArrowRight', async () => {
  await page.evaluate(() => { submenuTest.st.model = null; }); await open();
  const row = effortRow(); await row.scrollIntoViewIfNeeded(); assert.equal(await row.getAttribute('aria-disabled'), 'true');
  await row.hover(); await row.dispatchEvent('click'); await row.focus(); await page.keyboard.press('ArrowRight');
  assert.equal(await childMenu().count(), 0); assert.equal(await page.evaluate(() => submenuTest.records.length), 0);
});

test('the pointer can cross the submenu gap without delayed close and outside click closes the group', async () => {
  await open(); await openChild('hover'); const gap = await page.locator('.menu-submenu-gap').boundingBox(); assert.ok(gap);
  await page.mouse.move(gap.x + gap.width / 2, gap.y + gap.height / 2); await page.waitForTimeout(280);
  assert.equal(await childMenu().count(), 1);
  const box = await childMenu().boundingBox(); await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.waitForTimeout(280);
  assert.equal(await childMenu().count(), 1);
  await page.locator('#outside').click(); assert.equal(await page.locator('.menu:not(.is-leaving)').count(), 0);
  assert.equal(await page.locator('.menu-submenu-gap').count(), 0);
});

test('parent update, query change, scroll and route close remove children and their gap without orphaned menus', async () => {
  await open(); await openChild(); await page.evaluate(() => submenuTest.parentUpdate()); assert.equal(await childMenu().count(), 0);
  await openChild(); await page.evaluate(() => MH.menu.setQuery('思考')); assert.equal(await childMenu().count(), 0);
  await openChild(); await rootMenu().evaluate(node => node.dispatchEvent(new Event('scroll'))); assert.equal(await childMenu().count(), 0);
  await openChild(); await page.evaluate(() => submenuTest.route());
  await page.waitForFunction(() => !document.querySelector('.menu:not(.is-leaving)'));
  assert.equal(await page.locator('.menu-submenu-gap').count(), 0);
});

test('Pi and native Codex submenus stay inside desktop and narrow viewport edges with both levels present', async () => {
  fs.mkdirSync(evidence, { recursive: true });
  for (const [engine, width, edge] of [['pi', 1100, false], ['codex', 1100, false], ['codex', 1100, true], ['codex', 390, false]]) {
    await page.evaluate(() => MH.menu.close(true)); await page.setViewportSize({ width, height: 800 });
    await page.evaluate(({ engine, width, edge }) => {
      submenuTest.st.target.id = engine; submenuTest.st.sourceConnectionId = engine === 'pi' ? 'synthetic-source' : null; submenuTest.st.sourceConnectionRevision = engine === 'pi' ? 7 : null;
      document.getElementById('composer-fixture').style.left = width < 500 ? '16px' : edge ? '850px' : '520px';
    }, { engine, width, edge });
    await page.locator('#model-chip').click(); await openChild();
    for (const menu of [rootMenu(), childMenu()]) { const box = await menu.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width + 1); assert.ok(box.y >= 0 && box.y + box.height <= 801); }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.waitForFunction(() => !document.querySelector('.menu.is-leaving'));
    await page.screenshot({ path: path.join(evidence, engine + (edge ? '-edge' : '') + '-' + width + '.png') });
  }
});

for (const scenario of [
  { name: 'screenshot-up-right', width: 577, height: 795, x: 138, y: 456, models: 8, side: 'top', flip: false },
  { name: 'desktop-up-left', width: 1100, height: 800, x: 850, y: 456, models: 8, side: 'top', flip: true },
  { name: 'desktop-down-right', width: 1100, height: 800, x: 200, y: 20, models: 2, side: 'bottom', flip: false },
  { name: 'short-up-right', width: 577, height: 330, x: 138, y: 230, models: 8, side: 'top', flip: false, scroll: true }
]) test('effort placement follows parent outside edge and vertical direction: ' + scenario.name, async () => {
  await page.setViewportSize({ width: scenario.width, height: scenario.height });
  await page.evaluate(scenario => {
    const fixture = document.getElementById('composer-fixture');
    Object.assign(fixture.style, { left: scenario.x + 'px', top: scenario.y + 'px', bottom: 'auto' });
    submenuTest.catalog.models.splice(scenario.models);
    for (const model of submenuTest.catalog.models) model.supportedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    submenuTest.st.effort = 'high';
  }, scenario);
  await open('codex'); await openChild();
  const parent = await rootMenu().boundingBox(), child = await childMenu().boundingBox(), row = await effortRow().boundingBox();
  fs.mkdirSync(placementEvidence, { recursive: true });
  await page.screenshot({ path: path.join(placementEvidence, 'placement-' + scenario.name + '.png') });
  assert.equal(await rootMenu().getAttribute('data-side'), scenario.side);
  assert.equal(await childMenu().locator('.menu-item').count(), 7);
  if (scenario.flip) assert.ok(child.x + child.width <= parent.x - 3, JSON.stringify({ parent, child }));
  else assert.ok(child.x >= parent.x + parent.width + 3, JSON.stringify({ parent, child }));
  const expectedTop = Math.max(12, Math.min(row.y - 6, scenario.height - child.height - 12));
  assert.ok(Math.abs(child.y - expectedTop) <= 1.5, JSON.stringify({ row, child, expectedTop }));
  assert.ok(child.x >= 12 && child.x + child.width <= scenario.width - 12 + 1);
  assert.ok(child.y >= 12 && child.y + child.height <= scenario.height - 12 + 1);
  if (scenario.scroll) {
    assert.equal(await childMenu().evaluate(node => node.scrollHeight > node.clientHeight), true);
    await childMenu().locator('.menu-item').filter({ has: page.locator('.mi-title', { hasText: /^ultra$/ }) }).click();
    assert.deepEqual(await page.evaluate(() => submenuTest.records.map(record => record.effort)), ['ultra']);
  }
});

test('opening effort during the parent entrance animation remains aligned after the animation', async () => {
  await page.setViewportSize({ width: 577, height: 795 });
  await page.addStyleTag({ content: '.menu:not(.menu-submenu){animation:mh-pop 1200ms linear both!important}' });
  await page.evaluate(() => {
    Object.assign(document.getElementById('composer-fixture').style, { left: '138px', top: '456px', bottom: 'auto' });
    submenuTest.native(); submenuTest.catalog.models.splice(8);
    for (const model of submenuTest.catalog.models) model.supportedEfforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  });
  await page.locator('#model-chip').click();
  const scaleAtOpen = await page.evaluate(async () => {
    const parent = document.querySelector('.menu:not(.menu-submenu):not(.is-leaving)');
    parent.scrollTop = parent.scrollHeight;
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const scale = new DOMMatrix(getComputedStyle(parent).transform).a;
    parent.querySelector('[aria-haspopup="menu"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    return scale;
  });
  assert.ok(scaleAtOpen < 0.999, 'The child must open while the parent is still scaled: ' + scaleAtOpen);
  await childMenu().waitFor();
  await rootMenu().evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)));
  const parent = await rootMenu().boundingBox(), child = await childMenu().boundingBox(), row = await effortRow().boundingBox();
  assert.ok(Math.abs(child.x - parent.x - parent.width - 4) <= 1, JSON.stringify({ parent, child }));
  const expectedTop = Math.max(12, Math.min(row.y - 6, 795 - child.height - 12));
  assert.ok(Math.abs(child.y - expectedTop) <= 1.5, JSON.stringify({ row, child, expectedTop }));
});
