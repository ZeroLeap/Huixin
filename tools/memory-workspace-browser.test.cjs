'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');
const { createKnowledgeVault } = require('../app/lib/knowledge-vault');
const { createAgentMemory } = require('../app/lib/agent-memory');
const { createSystemPrompts } = require('../app/lib/system-prompts');
const executable = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

test('memory workspace edits real temporary files, resolves conflicts, traverses backlinks and reviews facts', {skip: !fs.existsSync(executable)}, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mh-memory-view-'));
  const browser = await chromium.launch({executablePath:executable,headless:true,args:['--disable-background-networking']});
  t.after(async () => { await browser.close(); fs.rmSync(dir,{recursive:true,force:true}); });
  const vault = createKnowledgeVault({dataDir:dir}), memory = createAgentMemory({dataDir:dir});
  const prompts = createSystemPrompts({store:{dataDir:dir,state:{}},listProjects:() => ({projects:[{id:'p',path:dir}]}),_protocol:id => id === 'pi' ? 'pi-sdk' : id === 'codex' ? 'codex' : 'acp'});
  const pathBase = '/api/memory/vaults';
  const note = async (name,content,expectedRevision = null) => (await vault.dispatch('POST',pathBase+'/note',{vaultId:'local',path:name,content,expectedRevision})).note;
  await note('Origin.md','[[Target]]');
  const target = await note('Target.md','original');
  await memory.observeTurn({id:'s',project:dir},{id:'u',role:'user',text:'我的编辑器是 Vim',createdAt:'2025-01-01T00:00:00Z'},{role:'agent',engine:'pi',status:'completed',deliveryState:'completed'});
  const page = await browser.newPage({viewport:{width:1440,height:900}});
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    if (u.origin !== 'http://memory.test') return route.abort();
    if (u.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><main></main>'});
    if (!u.pathname.startsWith('/api/')) return route.abort();
    const data = req.method() === 'GET' ? Object.fromEntries(u.searchParams) : req.postDataJSON();
    try {
      let result;
      if (u.pathname === '/api/system-prompts') result = req.method() === 'POST' ? prompts.write(data) : data.name ? await prompts.read(data.name) : await prompts.list();
      else result = await (u.pathname.startsWith(pathBase) ? vault : memory).dispatch(req.method(),u.pathname,data);
      await route.fulfill({json:result});
    } catch (error) {
      await route.fulfill({status:error.statusCode || 500,json:{error:error.message}});
    }
  });
  await page.goto('http://memory.test/');
  for (const name of ['tokens','base','components','memory-workspace']) await page.addStyleTag({path:path.resolve(__dirname,'../v05/css',name+'.css')});
  for (const name of ['core','icons','api','view-memory']) await page.addScriptTag({path:path.resolve(__dirname,'../v05/js',name+'.js')});
  await page.evaluate(() => { window.MH.model = {projects:[{id:'p',label:'Project'}]}; window.MH.views.memory.mount(document.querySelector('main'),{}); });
  page.setDefaultTimeout(5000);
  const act = (action,value) => page.locator(`[data-mem="${action}"]${value === undefined ? '' : `[data-value="${value}"]`}`).first().click();
  const field = page.locator('[data-field="content"]');
  await act('open','Target.md');
  await field.fill('my draft');
  await note('Target.md','external change',target.revision);
  await act('save');
  await page.locator('.mem-conflict').waitFor();
  assert.equal(await field.inputValue(),'my draft');
  await act('rebase'); await act('save'); await act('links');
  await page.locator('.mem-links [data-value="Origin.md"]').click();
  await page.waitForFunction(() => !document.querySelector('fieldset').disabled);
  assert.equal(await field.inputValue(),'[[Target]]');
  await act('graph');
  await page.locator('.mem-graph g[data-value="Target.md"]').click();
  await page.waitForFunction(() => !document.querySelector('fieldset').disabled);
  assert.equal(await field.inputValue(),'my draft');
  const outsideVault = path.join(dir,'fixture-vault');
  fs.mkdirSync(outsideVault);
  fs.writeFileSync(path.join(outsideVault,'Mounted.md'),'mounted');
  for (const mode of ['mount','import']) {
    await act('register');
    await page.locator('[name=path]').fill(outsideVault);
    await page.locator('[name=mode]').selectOption(mode);
    await page.locator('[data-accept]').click();
    await page.locator('.mem-dialog:not(.is-leaving)').waitFor({state:'hidden'});
    await act('open','Mounted.md');
    await page.waitForFunction(() => !document.querySelector('fieldset').disabled);
    assert.equal(await field.inputValue(),'mounted');
  }
  await act('section','facts');
  await act('edit');
  const before = (await memory.dispatch('GET','/api/memory/facts')).layers.L1[0];
  await memory.dispatch('POST','/api/memory/facts/edit',{id:before.id,expectedRevision:before.revision,value:'Vim on disk'});
  await page.locator('[name=value]').fill('Vim updated');
  await page.locator('[data-accept]').click();
  await page.getByText(/当前值为「Vim on disk」/).waitFor();
  assert.equal(await page.locator('[name=value]').inputValue(),'Vim updated');
  await page.locator('[data-accept]').click();
  await page.locator('.mem-dialog:not(.is-leaving)').waitFor({state:'hidden'});
  await act('approve');
  await act('layer','L3');
  await page.getByText('Vim',{exact:false}).waitFor();
  await act('section','prompts'); await act('new');
  await page.locator('[name=name]').fill('Style.md'); await page.locator('[data-accept]').click();
  await field.fill('Use examples.');
  await page.locator('[data-field=scope]').selectOption('project');
  await page.locator('[data-field=projectId]').selectOption('p');
  await act('save');
  await page.waitForFunction(() => !document.querySelector('fieldset').disabled);
  assert.equal((await prompts.read('Style.md')).item.projectId,'p');
  for (const [width,height] of [[1440,900],[1100,720],[390,844]]) {
    await page.setViewportSize({width,height});
    for (const theme of ['light','dark']) {
      await page.evaluate(v => {document.documentElement.dataset.theme=v;},theme);
      assert.ok(await page.locator('.mem-grid').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
  }
  assert.deepEqual(errors,[]);
});
