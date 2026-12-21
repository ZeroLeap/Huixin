'use strict';
// Isolated production menu/composer DOM, synthetic folder metadata, all network blocked.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, 'v05', file), 'utf8');
const composer = read('js/composer.js');
function section(start, end) { const a = composer.indexOf(start), b = composer.indexOf(end, a); assert.ok(a >= 0 && b > a); return composer.slice(a, b); }

test('the visible project pill and dropdown agree on the selected native folder and selection remains exact on desktop and narrow layouts', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' });
  await context.route('**/*', route => route.abort());
  const page = await context.newPage(), errors = []; page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(2500);
  await page.setContent('<div id="fixture"><div id="project-pill"></div><textarea id="draft">Synthetic unchanged draft</textarea></div>');
  for (const file of ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/composer.css']) await page.addStyleTag({ content: read(file) });
  await page.addStyleTag({ content: '#fixture{position:fixed;left:24px;bottom:24px;width:min(600px,calc(100vw - 48px))}#draft{display:block;width:100%;height:80px}.menu{animation:none!important}.menu.is-leaving{visibility:hidden;animation:none!important}' });
  await page.addScriptTag({ content: read('js/core.js') }); await page.addScriptTag({ content: read('js/icons.js') });
  await page.evaluate(() => {
    const a = 'C:/synthetic/registered-a', b = 'D:\\synthetic\\日报', c = 'E:/synthetic/另一个原生项目';
    window.projectPickerExtraFolders = []; window.syntheticNewProjectClicks = 0;
    MH.actions['new-project'] = () => { window.syntheticNewProjectClicks++; };
    MH.engineName = String; MH.basename = value => String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value;
    MH.model = { settings: { defaultProject: a }, projects: [{ id: 'registered-a', path: a, label: 'Registered A' }], archivedProjects: [],
      normPath: value => String(value || '').replace(/[\\/]+$/, '').toLowerCase(), gitOf: () => null,
      projectByPath: () => null, sidebarProjectGroups: () => [{ path: a }, { path: b }, { path: c }].concat(projectPickerExtraFolders),
      ensureDefaultWorkspace: async () => { projectPickerTest.calls.push(['default-project']); return {id:'registered-a',path:a}; },
      loadGit: value => projectPickerTest.calls.push(['git', value]), loadModels: (...args) => projectPickerTest.calls.push(['models', ...args]) };
    window.projectPickerPaths = { a, b, c };
  });
  await page.addScriptTag({ content: composer.replace(/\}\)\(\);\s*$/, 'window.projectPickerHelpers={projectPathKey,projectDisplayLabel,composerProjectChoices};})();') });
  await page.addScriptTag({ content: `(()=>{
    const MH=window.MH,M=MH.model,esc=MH.esc,{projectPathKey,projectDisplayLabel,composerProjectChoices}=window.projectPickerHelpers,
      el=document.getElementById('fixture'),input=document.getElementById('draft'),local=null,thread=false;
    let piSelectionEpoch=1,defaultProjectRequestPending=false;const calls=[],saved=[],errors=[];
    const st={target:{kind:'agent',id:'codex'},project:projectPickerPaths.b,sourceConnectionId:null,sourceConnectionRevision:null,
      model:'synthetic-model',files:[],refs:[]};
    const spaceOf=()=>null,SP={},setError=value=>errors.push(value),persistChoice=()=>saved.push(JSON.parse(JSON.stringify(st)));
    ${section('    function pill(', '    function sessionBusy(')}
    ${section('    function projectPill(', '    function renderCtx(')}
    ${section('    function projectMenu(', '    function addMenu(')}
    function renderAll(){document.getElementById('project-pill').innerHTML=projectPill();}
    document.getElementById('project-pill').addEventListener('click',event=>{const anchor=event.target.closest('[data-cmp="project"]');if(anchor)projectMenu(anchor);});
    window.projectPickerTest={st,calls,saved,errors,reset(){st.project=projectPickerPaths.b;st.files=[];st.refs=[];saved.length=0;calls.length=0;renderAll();}};
    renderAll();
  })();` });
  const evidence = path.join(root, '.artifacts/mh-project-picker-20261101/evidence/tester'); fs.mkdirSync(evidence, { recursive: true });
  for (const [width, theme] of [[1100, 'light'], [390, 'dark']]) {
    await page.setViewportSize({ width, height: 800 }); await page.evaluate(theme => { document.documentElement.dataset.theme = theme; projectPickerTest.reset(); }, theme);
    const pill = page.locator('[data-cmp="project"]'); assert.equal(await pill.locator('.cmp-pill-label').innerText(), '日报');
    await pill.click(); const menu = page.locator('.menu.cmp-project-menu:not(.is-leaving)'); await menu.waitFor();
    const checked = menu.locator('.menu-item[aria-checked="true"]'); assert.equal(await checked.count(), 1);
    assert.equal(await checked.locator('.mi-title').innerText(), '日报');
    assert.equal(await menu.locator('.menu-item').first().getAttribute('aria-checked'), 'true');
    assert.equal(await checked.getAttribute('data-tip'), 'D:\\synthetic\\日报');
    assert.equal(await checked.locator('.mi-desc').count(), 0);
    const box = await menu.boundingBox(); assert.ok(box.x >= 0 && box.x + box.width <= width + 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.waitForFunction(() => !document.querySelector('.menu.is-leaving'));
    await page.screenshot({ path: path.join(evidence, 'native-current-' + width + '-' + theme + '.png') });
    await menu.locator('input').fill('另一个');
    assert.equal(await menu.locator('.menu-item').filter({ has: page.locator('.mi-title', { hasText: /^另一个原生项目$/ }) }).count(), 1);
    assert.equal(await menu.locator('.menu-item').filter({ hasText: '新建项目' }).isVisible(), true);
    const noProject = menu.locator('.menu-item').filter({ hasText: '使用默认项目文件夹' });
    assert.equal(await noProject.isVisible(), true); assert.notEqual(await noProject.getAttribute('aria-disabled'), 'true');
    await menu.locator('input').fill('');
    await page.evaluate(() => { projectPickerTest.st.files = [{ id: 'a_0123456789abcdef', status: 'ready' }]; projectPickerTest.st.refs = [{ id: 'synthetic-reference' }]; });
    await checked.click();
    let state = await page.evaluate(() => ({ files: projectPickerTest.st.files.length, refs: projectPickerTest.st.refs.length, saves: projectPickerTest.saved.length, calls: projectPickerTest.calls, errors: projectPickerTest.errors }));
    assert.equal(state.files, 1); assert.equal(state.refs, 1); assert.equal(state.saves, 0); assert.deepEqual(state.calls, []); assert.deepEqual(state.errors, []);
    await page.evaluate(() => { projectPickerTest.st.files = []; projectPickerTest.st.refs = []; });
    await pill.click(); await page.locator('.menu:not(.is-leaving) .menu-item').filter({ has: page.locator('.mi-title', { hasText: /^另一个原生项目$/ }) }).click();
    state = await page.evaluate(() => ({ project: projectPickerTest.st.project, saves: projectPickerTest.saved.length, registered: MH.model.projects.length, globalDefault: MH.model.settings.defaultProject }));
    assert.equal(state.project, 'E:/synthetic/另一个原生项目'); assert.equal(state.saves, 1); assert.equal(state.registered, 1); assert.equal(state.globalDefault, 'C:/synthetic/registered-a');
    assert.equal(await page.locator('#draft').inputValue(), 'Synthetic unchanged draft');
    await pill.click();
    await page.locator('.menu:not(.is-leaving) .menu-item').filter({hasText:'使用默认项目文件夹'}).click();
    await page.waitForFunction(() => projectPickerTest.st.project === projectPickerPaths.a);
    assert.equal(await page.locator('.menu:not(.is-leaving)').count(),0);
    assert.equal(await page.locator('[data-cmp="project"] .cmp-pill-label').innerText(),'Registered A');
    assert.equal(await page.evaluate(() => projectPickerTest.calls.filter(c=>c[0]==='default-project').length),1);
    assert.equal(await page.locator('#draft').inputValue(),'Synthetic unchanged draft');
  }
  await page.evaluate(() => {
    projectPickerExtraFolders = Array.from({ length: 30 }, (_, index) => ({ path: 'F:/synthetic/many-folder-' + index }));
    projectPickerTest.reset();
  });
  await page.locator('[data-cmp="project"]').click();
  const many = page.locator('.menu.cmp-project-menu:not(.is-leaving)'); await many.waitFor();
  const positions = () => many.evaluate(menu => {
    const bounds = menu.getBoundingClientRect(), search = menu.querySelector('.menu-search').getBoundingClientRect(), footer = menu.querySelector('.menu-pinned').getBoundingClientRect(), list = menu.querySelector('.menu-list');
    return { searchY: search.top - bounds.top, footerY: footer.top - bounds.top,
      listScrollHeight: list.scrollHeight, listClientHeight: list.clientHeight, listScrollTop: list.scrollTop,
      rootScrollTop: menu.scrollTop, rootScrollWidth: menu.scrollWidth, rootClientWidth: menu.clientWidth };
  });
  const beforeScroll = await positions(); assert.ok(beforeScroll.listScrollHeight > beforeScroll.listClientHeight);
  await many.locator('.menu-list').evaluate(list => { list.scrollTop = list.scrollHeight; });
  await page.waitForFunction(() => document.querySelector('.cmp-project-menu:not(.is-leaving) .menu-list').scrollTop > 0);
  const afterScroll = await positions();
  assert.equal(afterScroll.searchY, beforeScroll.searchY); assert.equal(afterScroll.footerY, beforeScroll.footerY);
  assert.ok(afterScroll.listScrollTop > 0); assert.equal(afterScroll.rootScrollTop, 0);
  assert.ok(afterScroll.rootScrollWidth <= afterScroll.rootClientWidth + 1);
  await page.screenshot({ path: path.join(evidence, 'many-folders-390-dark.png') });
  await many.locator('input').fill('NO_MATCHING_SYNTHETIC_FOLDER');
  assert.equal(await many.locator('.menu-list .menu-item').count(), 0);
  assert.equal(await many.locator('.menu-pinned .menu-item').filter({ hasText: '新建项目' }).isVisible(), true);
  assert.equal(await many.locator('.menu-pinned .menu-item').filter({ hasText: '使用默认项目文件夹' }).isVisible(), true);
  await many.locator('input').press('ArrowDown');
  assert.match(await many.locator('.menu-pinned .menu-item').filter({ hasText: '使用默认项目文件夹' }).getAttribute('class'), /is-active/);
  await many.locator('input').press('ArrowUp');
  assert.match(await many.locator('.menu-pinned .menu-item').filter({ hasText: '新建项目' }).getAttribute('class'), /is-active/);
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => syntheticNewProjectClicks), 1);
  assert.equal(await page.locator('.cmp-project-menu:not(.is-leaving)').count(), 0);
  assert.deepEqual(errors, []);
});
