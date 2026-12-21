'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('./node_modules/playwright-core');

test('SSH is opt-in for personal conversations and absent from group conversation controls', {timeout:30000}, async t => {
  const executablePath = process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  if (!fs.existsSync(executablePath)) { t.skip('需要本机 Chromium'); return; }
  const browser = await chromium.launch({executablePath, headless:true, args:['--disable-background-networking']});
  t.after(() => browser.close());
  const page = await browser.newPage({reducedMotion:'reduce', serviceWorkers:'block'});
  page.setDefaultTimeout(5000);
  const publicRoot = path.resolve(__dirname, '../v05'), origin = 'http://127.0.0.1:48151';
  const calls = [], errors = [], sessions = {};
  page.on('pageerror', e => errors.push(e.message));
  for (const id of ['personal','bound','team','unavailable']) {
    sessions[id] = { id, title:id, project:'C:/Synthetic/Project', engine:'codex', messages:[], rev:1, busy:false,
      createdAt:'2026-01-01T00:00:00Z', ...(id === 'team' ? {spaceId:'synthetic-team'} : {}) };
  }
  const binding = {id:'binding-a',connectionId:'connection-a',host:'example.invalid',user:'fixture',port:22};
  await page.route('**/*', route => {
    const url = new URL(route.request().url()), p = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (p === '/' || /^\/(?:js|css|fonts)\/[\w./-]+$/.test(p)) {
      const asset = path.resolve(publicRoot,p === '/' ? 'index.html' : p.slice(1));
      if (!asset.startsWith(publicRoot + path.sep) || !fs.existsSync(asset)) return route.abort();
      return route.fulfill({path:asset});
    }
    if (p.includes('/ssh')) calls.push([route.request().method(),p]);
    const json = body => route.fulfill({json:body});
    if (p === '/api/health') return json({noModelCalls:true});
    if (p === '/api/state') return json({sessions,settings:{},projects:{},tasks:{},workflows:{},ui:{}});
    if (p === '/api/sessions') return json({sessions:Object.values(sessions)});
    const session = /^\/api\/sessions\/([^/]+)$/.exec(p);
    if (session && sessions[session[1]]) return json(sessions[session[1]]);
    if (/\/panel\/terminals$/.test(p)) return json({terminals:[]});
    if (p === '/api/ssh/discovery') return json({keys:[],hosts:[],sessions:[]});
    if (p === '/api/sessions/unavailable/ssh') return route.fulfill({status:503,json:{error:'synthetic offline'}});
    if (/^\/api\/sessions\/\w+\/ssh$/.test(p)) return json({binding:p.includes('/bound/') ? binding : null,drafts:[]});
    if (['tasks','prompts','workflows'].includes(p.slice(5))) return json({[p.slice(5)]:[]});
    return route.fulfill({status:404,json:{error:'synthetic fixture'}});
  });
  const visit = async id => {
    await page.goto(origin + '/#/task/' + id);
    await page.waitForFunction(id => MH.state.route.params.id === id && !!document.querySelector('[data-cmp="add"]'), id);
  };
  const add = page.locator('[data-cmp="add"]'), pill = page.locator('[data-cmp="ssh"]');
  await visit('personal');
  await add.click();
  const manual = page.getByRole('menuitem',{name:/连接服务器.*SSH/});
  await manual.waitFor();
  assert.equal(await pill.count(),0);
  assert.ok(calls.every(([method,p]) => method === 'GET' && p === '/api/sessions/personal/ssh'));
  await manual.click(); await page.locator('.ssh-picker').waitFor();
  assert.equal(calls.filter(([,p]) => p === '/api/ssh/discovery').length,1);
  assert.ok(calls.every(([method]) => method === 'GET'));

  await page.goto('about:blank'); calls.length = 0; await visit('team');
  await add.click();
  await page.getByRole('menuitem',{name:/上传文件/}).waitFor();
  assert.equal(await page.getByRole('menuitem',{name:/SSH/}).count(),0);
  assert.equal(await pill.count(),0);
  await page.evaluate(() => {
    const host = document.body.appendChild(document.createElement('section'));
    host.id = 'terminal-fixture';
    MH.panelWorkspace.mount(host, MH.model.session('team'), 'w:terminals');
  });
  await page.locator('#terminal-fixture [data-pw="start-term"][data-profile="shell"]').waitFor();
  assert.equal(await page.locator('#terminal-fixture [data-doc="w:ssh-terminal"]').count(),0);
  assert.equal(await page.locator('.ssh-status').count(),0);
  assert.deepEqual(calls,[]);

  await visit('unavailable');
  await add.click(); await page.getByRole('menuitem',{name:/连接服务器.*SSH/}).waitFor();
  assert.equal(await page.locator('.ssh-status').count(),0); assert.equal(await pill.count(),0);
  await visit('bound');
  await pill.waitFor(); await page.locator('.ssh-status-host').waitFor();
  assert.match(await pill.innerText(),/example\.invalid/);
  assert.match(await page.locator('.ssh-status-host').innerText(),/fixture@example\.invalid/);
  assert.ok(calls.every(([method,p]) => method === 'GET' && /^\/api\/sessions\/(?:bound|unavailable)\/ssh$/.test(p)));
  assert.deepEqual(errors,[]);
});

test('SSH stays idle until selected, renders one chart, and operates the selected host', async t => {
  const executablePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  if (!fs.existsSync(executablePath)) { t.skip('需要本机 Chromium'); return; }
  const browser = await chromium.launch({executablePath, headless:true,args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:850}});
  await page.route('**/*',route=>route.abort());
  const errors = []; page.on('pageerror',e=>errors.push(e.message));
  await page.setContent('<main></main>');
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/core.js')});
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/icons.js')});
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/panel-vt.js')});
  await page.evaluate(()=>{
    window.calls=[]; window.notices=[]; MH.toast = msg => notices.push(msg);
    let proxies = [];
    MH.model={sessions:[]};
    const connection={id:'fixture',host:'example.invalid',user:'tester',port:22};
    MH.api={
      get: async url => {
        calls.push({url}); if (url==='/api/ssh/discovery') return {hosts:[],keys:[],sessions:[connection]};
        throw Error(url);
      },
      post: async (url,body)=>{
        calls.push({url,body});
        if (body.sessionId!=='fixture') throw Error('wrong connection');
        const action=url.replace('/api/ssh/','');
        if (action==='metrics') return {sampledAt:new Date().toISOString(),cpu:{percent:10},memory:{usedBytes:12,totalBytes:20},disk:{usedBytes:5,totalBytes:10},network:{rxBytesPerSecond:50,txBytesPerSecond:32}};
        if (action==='terminal/open' || action==='terminal/output') return {output:'old screen\x1b[2J\x1b[Htemp\r\x1b[2Kfixture-shell\x1b]0;hidden title\x07',status:'running'};
        if (action==='terminal/input' || action==='tunnels/open') return {};
        if (action==='files/list') return {path:'.',entries:[{name:'demo.md',path:'demo.md',kind:'file',size:20}]};
        if (action==='files/preview') return {path:'demo.md',content:'<script>fixture</script>',truncated:false};
        if (action==='tunnels/list') return {tunnels:[]};
        if (action==='proxies/list') return {proxies};
        if (action==='proxies/open') {
          const proxy = {id:'proxy-id', status:'open', listenPort:34567, targetPort:body.targetPort,
            pathPrefix:body.pathPrefix, url:'http://127.0.0.1:34567/'};
          proxies.push(proxy); return proxy;
        }
        if (action==='proxies/close') { proxies=[]; return {status:'closed'}; }
        throw Error(action);
      }
    };
  });
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/view-ssh.js')});
  await page.addStyleTag({path:path.resolve(__dirname,'../v05/css/ssh-workspace.css')});
  await page.evaluate(()=>{ const el=document.querySelector('main');el.innerHTML=MH.views.ssh.render();MH.views.ssh.mount(el); });
  await page.getByText('已连接',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>calls.map(c=>c.url)),['/api/ssh/discovery']);
  await page.getByText('已连接',{exact:true}).click();
  await page.getByText('fixture-shell',{exact:true}).waitFor();
  const screen = page.getByLabel('SSH 交互终端');
  assert.equal(await screen.textContent(),'fixture-shell');
  await screen.focus();
  await screen.press('Control+ArrowRight');
  await screen.press('F3');
  await screen.press('Shift+Tab');
  assert.equal(await screen.evaluate(el=>el===document.activeElement),false);
  assert.equal(await page.locator('.ssh-metrics button').count(),4);
  assert.equal(await page.locator('.ssh-plot figure').count(),0);
  await page.locator('[data-metric="memory"]').click();
  await page.locator('[data-metric="cpu"]').click();
  assert.equal(await page.locator('.ssh-plot figure').count(),1);
  assert.match(await page.locator('.ssh-plot figcaption').textContent(),/CPU/);
  await page.getByRole('textbox',{name:'终端命令'}).fill('fixture command');
  await page.getByRole('button',{name:'发送',exact:true}).click();
  await page.getByRole('button',{name:'远程文件',exact:true}).click();
  await page.getByText('demo.md',{exact:true}).click();
  await page.getByText('<script>fixture</script>',{exact:true}).waitFor();
  await page.getByRole('button',{name:'代理与隧道',exact:true}).click();
  await page.getByLabel('监听端口').fill('3333'); await page.getByLabel('目标端口').fill('4444');
  await page.getByRole('button',{name:'建立隧道'}).click();
  assert.deepEqual(await page.evaluate(()=>calls.find(c=>c.url.endsWith('tunnels/open'))?.body),
    {direction:'local',listenPort:3333,targetPort:4444,sessionId:'fixture'});
  await page.getByLabel('转发方式').selectOption('http');
  assert.equal(await page.getByLabel('监听端口').inputValue(),'0');
  await page.getByLabel('目标端口').fill('8000');
  await page.getByLabel('远端路径前缀').fill('/docs');
  await page.getByRole('button',{name:'启动 HTTP 代理'}).click();
  await page.getByText('http://127.0.0.1:34567/',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>calls.find(c=>c.url.endsWith('proxies/open'))?.body),
    {listenPort:0,targetPort:8000,pathPrefix:'/docs',sessionId:'fixture'});
  await page.getByRole('button',{name:'关闭代理',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>calls.find(c=>c.url.endsWith('proxies/close'))?.body),
    {proxyId:'proxy-id',sessionId:'fixture'});
  assert.deepEqual(await page.evaluate(()=>calls.filter(c=>c.url.endsWith('terminal/input')).map(c=>c.body.input)),
    ['\x1b[1;5C','\x1bOR','fixture command\n']);
  await page.evaluate(()=>MH.views.ssh.unmount());
  assert.deepEqual(await page.evaluate(()=>notices),[]);
  assert.deepEqual(errors,[]);
});

test('SSH file diagnostics distinguish refusals, limits and interrupted previews without stale errors', {timeout:30000}, async t => {
  const executablePath = process.env.HUIXIN_CHROME_PATH || process.env.MH_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  if (!fs.existsSync(executablePath)) { t.skip('需要本机 Chromium'); return; }
  const browser = await chromium.launch({executablePath, headless:true, args:['--disable-background-networking']});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport:{width:390,height:850}, reducedMotion:'reduce'});
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => route.abort());
  await page.setContent('<main></main>');
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/core.js')});
  await page.addStyleTag({path:path.resolve(__dirname,'../v05/css/ssh-workspace.css')});
  await page.evaluate(() => {
    window.notices = [];
    MH.toast = message => notices.push(message);
    window.failure = 'sftp_subsystem_rejected';
    MH.api = {post:async (url, body) => {
      if (url.endsWith('/metrics')) return {cpu:{percent:60},memory:{},disk:{},network:{}};
      if (url.endsWith('/preview') && body.path === 'slow') return new Promise((_, reject) => {
        window.failSlow = () => reject(Error('sftp_channel_closed'));
      });
      if (failure) throw Object.assign(Error('synthetic-private-text'), {code:failure});
      if (url.endsWith('/list')) return {path:'.', entries:['slow','note'].map(name => ({name,path:name,kind:'file',size:5}))};
      if (url.endsWith('/preview')) return {path:body.path,content:'ready'};
      throw Error(url);
    }};
  });
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/view-ssh.js')});
  await page.evaluate(() => {
    window.dispose = MH.sshUi.mountPanel(document.querySelector('main'), {sessionId:'s', tab:'files',
      binding:{id:'b',connectionId:'c',host:'fixture.invalid',port:22}});
  });
  const box = page.locator('.ssh-error-box');
  assert.match(await box.innerText(), /子系统/);
  for (const [code, label] of [
    ['ssh_too_many_authentication_failures', /认证尝试/], ['ssh_remote_connection_limit', /未认证/],
    ['ssh_remote_session_limit', /远端.*会话/], ['ssh_channel_limit', /12/],
    ['sftp_unexpected_output', /文本/], ['ssh_session_rejected', /拒绝/],
    ['openssh_client_start_failed', /启动/],
  ]) {
    await page.evaluate(c => { window.failure = c; }, code);
    await box.getByText('重试', {exact:true}).click();
    assert.match(await box.locator('strong').innerText(), label);
    assert.equal(await box.locator('code').innerText(), code);
    assert.doesNotMatch(await box.innerText(), /synthetic-private-text/);
    assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await page.evaluate(() => { window.failure = ''; });
  await box.getByText('重试', {exact:true}).click();
  await page.getByText('slow', {exact:true}).click();
  await page.evaluate(() => { window.failure = 'sftp_transfer_interrupted'; });
  await page.getByText('note', {exact:true}).click();
  assert.match(await page.locator('.ssh-preview .ssh-error-title').innerText(), /中断/);
  assert.equal(await page.locator('.ssh-file-row').count(), 2);
  await page.evaluate(() => { window.failure = ''; });
  await page.getByText('重试预览', {exact:true}).click();
  await page.getByText('ready', {exact:true}).waitFor();
  await page.evaluate(() => window.failSlow());
  assert.equal(await page.locator('.ssh-preview pre').innerText(), 'ready');
  assert.deepEqual(await page.evaluate(() => notices), []);
  assert.deepEqual(errors, []);
  await page.evaluate(() => window.dispose());
});

test('chat SSH previews agent edits and applies only the reviewed draft revision', async t => {
  const executablePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  if (!fs.existsSync(executablePath)) { t.skip('需要本机 Chromium'); return; }
  const browser = await chromium.launch({executablePath,headless:true,args:['--disable-background-networking']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.route('**/*',route=>route.abort());
  await page.setContent('<main></main>');
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/core.js')});
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/icons.js')});
  await page.evaluate(()=>{
    window.calls=[]; window.events=[]; window.notices=[];
    MH.toast=s=>notices.push(s);
    MH.state.route={name:'task',params:{id:'owner'}};
    MH.model={session:()=>({messages:[{role:'agent',status:'completed',id:'reply',text:'synthetic edit'}]})};
    const binding={id:'generation',host:'example.invalid',port:22,connectionId:'selected'};
    let draft={id:'draft-A',path:'test.md',revision:1,hasProposal:false};
    MH.on('ssh:panel',e=>events.push(e));
    MH.api={get:async()=>({binding,drafts:draft?[draft]:[]}),post:async(url,body)=>{
      calls.push({url,body});
      if (url.endsWith('/read')) return {draft,original:'old',content:null,diff:null};
      if (url.endsWith('/propose')) {
        draft={...draft,revision:2,hasProposal:true};
        return {draft,original:'old',content:'new',diff:{diff:'-old\n+new'}};
      }
      if (url.endsWith('/apply')) { draft=null; return {applied:true}; }
      throw Error(url);
    }};
  });
  await page.addScriptTag({path:path.resolve(__dirname,'../v05/js/view-ssh.js')});
  await page.evaluate(()=>MH.sshUi.mountStatus(document.querySelector('main'),'owner'));
  await page.getByRole('button',{name:'文件',exact:true}).click();
  assert.equal(await page.evaluate(()=>events[0].binding.connectionId),'selected');
  await page.getByRole('button',{name:'审核 test.md'}).click();
  await page.getByRole('button',{name:'读取回复中的提案'}).click();
  await page.getByText('-old +new',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>calls.some(c=>c.url.endsWith('/apply'))),false);
  await page.getByRole('button',{name:'确认写回 test.md'}).click();
  assert.deepEqual(await page.evaluate(()=>calls.at(-1)),{url:'/api/sessions/owner/ssh/drafts/apply',
    body:{bindingId:'generation',draftId:'draft-A',expectedRevision:2,confirmed:true}});
  assert.deepEqual(await page.evaluate(()=>notices),['已写回远程文件']);
});
