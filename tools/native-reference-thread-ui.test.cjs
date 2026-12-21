'use strict';
// Real isolated Chrome DOM using production thread/model/renderers with synthetic in-memory transcript pages.
// This is a view contract test, not native-reader, CLI or inference acceptance.
const { test, before, after, beforeEach, afterEach }=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{randomUUID,createHash}=require('node:crypto');
const {chromium}=require('./node_modules/playwright-core');
const root=path.resolve(__dirname,'..'),base=process.env.MH_NATIVE_REFERENCE_FRONTEND||path.join(root,'v05');
const evidence=path.join(root,'.artifacts/mh-native-reference-20261026/frontend'),run=path.join(evidence,randomUUID());
let context,page;const checks=[];
before(async()=>{fs.mkdirSync(run,{recursive:true});context=await chromium.launchPersistentContext(path.join(run,'profile'),{executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true,viewport:{width:1100,height:760},args:['--no-first-run','--no-default-browser-check','--disable-background-networking']});await context.route('**/*',r=>r.abort());});
after(async()=>{if(context)await context.close();fs.writeFileSync(path.join(run,'result.json'),JSON.stringify({checks,chromeClosed:!!context,scope:'Production thread UI with synthetic transient pages; no MH boot/user history/reader/CLI/Key/model',hashes:['js/view-thread.js','css/thread.css'].map(file=>({file,sha256:createHash('sha256').update(fs.readFileSync(path.join(base,file))).digest('hex').toUpperCase()}))},null,2)+'\n');});
beforeEach(async()=>{
 page=await context.newPage();page.setDefaultTimeout(2000);await page.setContent('<div id="view"></div><div id="toasts"></div>');
 for(const file of ['css/tokens.css','css/base.css','css/components.css','css/thread.css'])await page.addStyleTag({content:fs.readFileSync(path.join(base,file),'utf8')});
 await page.addStyleTag({content:'#view{height:720px;width:850px;margin:0 auto}.thread{height:100%}.th-col{width:100%;max-width:760px;margin:auto}.th-head{min-height:44px}.th-foot{flex-shrink:0}.th-composer textarea{height:42px;width:100%}'});
 for(const file of ['js/core.js','js/icons.js','js/markdown.js'])await page.addScriptTag({content:fs.readFileSync(path.join(base,file),'utf8')});
 await page.evaluate(()=>{MH.api={get:async()=>({}),post:async()=>({}),qs:()=>''};});
 for(const file of ['js/model.js','js/agent-view.js','js/view-thread.js'])await page.addScriptTag({content:fs.readFileSync(path.join(base,file),'utf8')});
 await page.evaluate(()=>{
  const M=MH.model;M.ready=true;M.settings={};M.projects=[];M.tasks=[];M.workflows=[];M.connections=[{id:'codex',enabled:true,found:true}];M.git={};
  window.__all=Array.from({length:400},(_,i)=>({id:'native-'+i,role:i%2?'agent':'user',engine:'codex',text:'Native message '+i+'\n'+('Readable synthetic line '+i+'\n').repeat(3),createdAt:'2026-10-26T00:00:00Z'}));
  window.__state={sourceId:'source-one',sourceRevision:'r1',messages:[],loading:false,loaded:false,error:null,nextCursor:null,hasMore:false,coverage:{history:'complete'}};
  window.__loads=[];window.__sources=[{id:'source-one',engine:'codex'},{id:'source-two',engine:'grok'}];window.__hold=null;
  window.__session={id:'synthetic-session',project:'/synthetic',engine:'codex',title:'Native reference',messages:[],nativeHistory:{id:'source-one',engine:'codex',canResume:true}};M.sessions=[__session];
  M.watch=()=>{};M.unwatch=()=>{};M.loadGit=()=>{};M.markSeen=()=>{};M.kick=()=>{};M.nativeTranscriptSources=()=>__sources;
  M.threadMessages=s=>(s.messages||[]).filter(m=>!m.nativeHistoryId);M.nativeTranscript=()=>__state;
  const emit=()=>MH.emit('nativeTranscript',{sid:__session.id,sourceId:__state.sourceId});
  M.loadNativeTranscript=(sid,options={})=>{
   __loads.push({sid,options});if(__state.loading)return Promise.resolve(__state);if(__state.loaded&&!options.more&&!options.reset)return Promise.resolve(__state);
   __state.loading=true;emit();return new Promise(resolve=>{const finish=()=>{const end=options.more?Number(__state.nextCursor):__all.length,start=Math.max(0,end-50),incoming=__all.slice(start,end);__state.messages=options.more?incoming.concat(__state.messages):incoming;__state.nextCursor=start?String(start):null;__state.hasMore=!!start;__state.loaded=true;__state.loading=false;emit();resolve(__state);};if(window.__hold)__hold.finish=finish;else queueMicrotask(finish);});
  };
  M.selectNativeTranscript=(sid,id)=>{__state={sourceId:id,sourceRevision:'r1',messages:[],loading:false,loaded:false,error:null,nextCursor:null,hasMore:false,coverage:{history:'complete'}};emit();return M.loadNativeTranscript(sid);};
  MH.tabs={render(){}};MH.panel={changeCount:()=>0,turnStat:()=>null};MH.composer={create(host){host.innerHTML='<textarea aria-label="Synthetic MH editor"></textarea>';return{destroy(){host.innerHTML='';},focus(){},setText(){},setTarget(){}};}};
  window.__mount=()=>{const host=document.querySelector('#view');host.innerHTML=MH.views.task.render();MH.views.task.mount(host,{id:__session.id});};
 });
});
afterEach(async()=>{if(page){await page.evaluate(()=>MH.views.task.unmount());await page.close();}});
async function frames(){await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));}
async function mount(){await page.evaluate(()=>__mount());await frames();}
test('native reference first paints the latest page at the bottom without copying transcript into MH messages',async()=>{
 await mount();assert.equal(await page.locator('[data-native-message]').count(),50);assert.match(await page.locator('.th-list').innerText(),/Native message 399/);
 const state=await page.evaluate(()=>({messages:__session.messages.length,bottom:document.querySelector('.th-scroll').scrollHeight-document.querySelector('.th-scroll').scrollTop-document.querySelector('.th-scroll').clientHeight,calls:__loads.length}));assert.equal(state.messages,0);assert.ok(state.bottom<=2);assert.ok(state.calls>=1);checks.push({name:'latest-tail-without-MH-copy',passed:true});
});
test('loading an earlier source page prepends real source rows and preserves the visible old row pixel anchor',async()=>{
 await mount();await page.evaluate(()=>{const s=document.querySelector('.th-scroll');s.scrollTop=0;});await frames();
 const anchor=await page.locator('[data-native-message]').first().getAttribute('data-native-message');const before=await page.locator('[data-native-message="'+anchor+'"]').evaluate(el=>el.getBoundingClientRect().top);
 await page.locator('[data-action="th-native-earlier"]').click();await frames();assert.equal(await page.locator('[data-native-message]').count(),100);
 const after=await page.locator('[data-native-message="'+anchor+'"]').evaluate(el=>el.getBoundingClientRect().top);assert.ok(Math.abs(after-before)<=2,JSON.stringify({before,after}));assert.equal(await page.evaluate(()=>__session.messages.length),0);checks.push({name:'older-source-page-anchor',passed:true});
});
test('wheel up, SSE and ResizeObserver never pull a reader of older content to the bottom',async()=>{
 await mount();await page.locator('.th-scroll').hover();await page.mouse.wheel(0,-1200);await frames();
 const before=await page.locator('.th-scroll').evaluate(el=>el.scrollTop);
 await page.evaluate(()=>{__session.messages.push({id:'mh-real',role:'agent',engine:'codex',text:'Real MH continuation with tool state',status:'completed',execution:{items:[]}});MH.emit('session',__session);document.querySelector('.th-foot').style.height='180px';});await frames();
 const result=await page.locator('.th-scroll').evaluate(el=>({top:el.scrollTop,gap:el.scrollHeight-el.scrollTop-el.clientHeight}));assert.ok(Math.abs(result.top-before)<=2,JSON.stringify({before,...result}));assert.ok(result.gap>200);checks.push({name:'older-reading-not-forced-bottom',passed:true});
});
test('MH tool/usage replies remain separate while legacy copied preview is not rendered again',async()=>{
 await page.evaluate(()=>{__session.messages=[{id:'old-copy',nativeHistoryId:'source-one',role:'agent',engine:'codex',text:'LEGACY_COPY_MUST_NOT_DISPLAY',status:'done'},{id:'mh-tool',role:'agent',engine:'codex',text:'Genuine MH answer',status:'completed',usage:{inputTokens:2,outputTokens:3,totalTokens:5},execution:{items:[{id:'read-one',type:'commandExecution',title:'Read synthetic.txt',status:'completed',command:'synthetic-command'}]}}];});await mount();
 const text=await page.locator('.th-list').innerText();assert.doesNotMatch(text,/LEGACY_COPY_MUST_NOT_DISPLAY/);assert.match(text,/Genuine MH answer/);assert.match(text,/彗心续写/);assert.equal(await page.locator('.th-list > .am[data-mid="mh-tool"]').count(),1);assert.equal(text.split('Genuine MH answer').length-1,1);checks.push({name:'MH-execution-preserved-without-preview-copy',passed:true});
});
test('same-message segments are preserved as distinct source ranges and prepending earlier text keeps the suffix anchor',async()=>{
 await page.evaluate(()=>{__all=Array.from({length:120},(_,i)=>({id:'one-giant-native-message',role:'agent',engine:'codex',text:('segment-'+i+'\n').repeat(70),segment:{start:i*1000,end:(i+1)*1000,total:120000}}));});await mount();
 assert.equal(await page.locator('[data-native-message]').count(),50);await page.locator('.th-scroll').evaluate(el=>{el.scrollTop=0;});await frames();
 const target=page.locator('[data-native-start="70000"]');const before=await target.evaluate(el=>el.getBoundingClientRect().top);await page.locator('[data-action="th-native-earlier"]').click();await frames();
 assert.equal(await page.locator('[data-native-message]').count(),100);const after=await target.evaluate(el=>el.getBoundingClientRect().top);assert.ok(Math.abs(after-before)<=2,JSON.stringify({before,after}));assert.equal(await page.locator('[data-native-start="70000"]').count(),1);checks.push({name:'same-id-segments-not-deduplicated-away',passed:true});
});
test('stale source revisions show an explicit reset action rather than a fake complete transcript',async()=>{
 await mount();await page.evaluate(()=>{__state.stale=true;__state.error={status:409};__state.messages=[];__state.loaded=false;MH.emit('nativeTranscript',{sid:__session.id,sourceId:__state.sourceId});});await frames();
 assert.match(await page.locator('.th-list').innerText(),/原生记录已变化/);assert.equal(await page.locator('[data-action="th-native-refresh"]').count(),1);assert.doesNotMatch(await page.locator('.th-list').innerText(),/已加载全部/);checks.push({name:'stale-revision-explicit-reset',passed:true});
});
test('switching the viewed native source changes only transient reading state, never the sending engine',async()=>{
 await mount();await page.locator('[data-action="th-native-source"]').click();await page.locator('.menu:not(.is-leaving) .mi-title').getByText('Grok',{exact:true}).click();await frames();
 const result=await page.evaluate(()=>({source:__state.sourceId,engine:__session.engine,messages:__session.messages.length,loads:__loads.length}));assert.equal(result.source,'source-two');assert.equal(result.engine,'codex');assert.equal(result.messages,0);assert.equal(result.loads,2);checks.push({name:'source-picker-not-engine-switch',passed:true});
});
test('a delayed older-page completion after leaving the thread cannot move or populate another view',async()=>{
 await mount();await page.evaluate(()=>{__hold={};MH.actions['th-native-earlier']();});await frames();
 await page.evaluate(()=>{MH.views.task.unmount();document.querySelector('#view').innerHTML='<div id="other-view">Other view remains</div>';__hold.finish();});await frames();assert.equal(await page.locator('#other-view').innerText(),'Other view remains');assert.equal(await page.locator('[data-native-message]').count(),0);checks.push({name:'late-source-page-no-navigation-or-cross-view',passed:true});
});
test('trusted upward wheel near the top requests one older page without draining all native history',async()=>{
 await mount();await page.locator('.th-scroll').evaluate(el=>{el.scrollTop=120;});await frames();await page.locator('.th-scroll').hover();await page.mouse.wheel(0,-150);await page.waitForTimeout(180);await frames();
 const result=await page.evaluate(()=>({count:__state.messages.length,loads:__loads.length,messages:__session.messages.length}));assert.equal(result.count,100);assert.equal(result.loads,2);assert.equal(result.messages,0);checks.push({name:'trusted-near-top-incremental-page',passed:true});
});
test('ordinary MH conversations without a native identity do not create a phantom loading history panel',async()=>{
 await page.evaluate(()=>{__sources=[];__session.nativeHistory=null;__state={sourceId:null,messages:[],loaded:false,loading:false,error:null};});await mount();
 assert.equal(await page.locator('[data-native-control]').count(),0);assert.equal(await page.evaluate(()=>__loads.length),0);checks.push({name:'plain-MH-no-native-panel-or-read',passed:true});
});
test('unconnected source formats are declared unsupported instead of pretending the full history was loaded',async()=>{
 await page.evaluate(()=>{__sources=[];__session.nativeHistory=null;__session.nativeIds={codex:'bound-synthetic-native'};__state={sourceId:null,messages:[],loaded:true,loading:false,error:'source unavailable',statuses:[{engine:'codex',status:'unsupported'}]};});await mount();
 const text=await page.locator('.th-list').innerText();assert.match(text,/尚未接通历史查看/);assert.doesNotMatch(text,/已到可读记录开头|已加载全部/);assert.equal(await page.locator('[data-native-message]').count(),0);checks.push({name:'unsupported-format-not-fake-complete',passed:true});
});
test('missing native tool details do not label a complete text transcript as truncated',async()=>{
 await mount();await page.evaluate(()=>{__state.coverage={history:'complete',toolDetails:'not_imported'};MH.emit('nativeTranscript',{sid:__session.id});});await frames();
 const text=await page.locator('[data-native-control]').innerText();assert.match(text,/工具详情尚未接通/);assert.doesNotMatch(text,/部分原生正文/);checks.push({name:'tool-coverage-separate-from-text-completeness',passed:true});
});
test('native mh-team fences stay inert while genuine MH proposals retain their default interactive rendering',async()=>{
 await page.evaluate(()=>{MH.teamRun={parse:()=>({name:'Synthetic proposal'}),proposalHtml:()=>'<button data-executable-proposal>Start synthetic team</button>'};const text='```mh-team\n{"name":"Synthetic proposal"}\n```';__all=[{id:'native-proposal',role:'agent',engine:'codex',text}];__session.messages=[{id:'mh-proposal',role:'agent',engine:'codex',text,status:'completed'}];});await mount();
 assert.equal(await page.locator('[data-native-message] [data-executable-proposal]').count(),0);assert.equal(await page.locator('.am[data-mid="mh-proposal"] [data-executable-proposal]').count(),1);assert.equal(await page.locator('[data-native-message] .code-block').count(),1);checks.push({name:'native-proposals-inert-MH-default-unchanged',passed:true});
});
test('a complete oversized source message preserves its final text beyond the Markdown renderer cap',async()=>{
 await page.evaluate(()=>{__all=[{id:'large-complete',role:'agent',engine:'codex',text:'START_OF_LARGE\n'+'x'.repeat(1100000)+'\nEND_OF_LARGE'}];});await mount();
 const result=await page.locator('[data-native-message]').evaluate(el=>({length:el.querySelector('.th-native-segment-text').textContent.length,end:el.querySelector('.th-native-segment-text').textContent.endsWith('END_OF_LARGE')}));assert.equal(result.length,'START_OF_LARGE\n'.length+1100000+'\nEND_OF_LARGE'.length);assert.equal(result.end,true);checks.push({name:'oversized-complete-record-not-markdown-truncated',passed:true});
});
test('mount refreshes source metadata once and ordinary SSE or transcript events never start refresh loops',async()=>{
 await mount();assert.deepEqual(await page.evaluate(()=>__loads.map(call=>call.options)),[{refresh:true}]);
 await page.evaluate(()=>{__session.messages=[{id:'live-mh',role:'agent',engine:'codex',text:'live',status:'streaming'}];for(let i=0;i<20;i++){__session.messages[0].text+=' x';MH.emit('session',__session);MH.emit('nativeTranscript',{sid:__session.id});}});await frames();
 assert.equal(await page.evaluate(()=>__loads.length),1);checks.push({name:'mount-once-refresh-no-SSE-loop',passed:true});
 await page.evaluate(()=>MH.views.task.update());await frames();assert.equal(await page.evaluate(()=>__loads.length),2);assert.deepEqual(await page.evaluate(()=>__loads[1].options),{refresh:true});
});
test('a source-selection failure before model error state is written shows a fixed safe retry message',async()=>{
 await mount();await page.evaluate(()=>{MH.model.selectNativeTranscript=()=>Promise.reject(Error('SYNTHETIC_PRIVATE_PATH_MUST_NOT_RENDER'));});await page.locator('[data-action="th-native-source"]').click();await page.locator('.menu:not(.is-leaving) .mi-title').getByText('Grok',{exact:true}).click();await frames();
 const text=await page.locator('[data-native-control]').innerText();assert.match(text,/无法读取原生记录/);assert.doesNotMatch(text,/SYNTHETIC_PRIVATE_PATH/);assert.equal(await page.locator('[data-action="th-native-refresh"]').count(),1);checks.push({name:'early-model-error-safe-visible-retry',passed:true});
});
