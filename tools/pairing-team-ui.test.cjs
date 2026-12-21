'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function teamsFixture(options={}) {
  const created=[],started=[],posts=[],toasts=[];let modal;
  const M={projects:[{path:'D:/isolated',label:'Isolated'}],teams:()=>[],task:()=>null,session:()=>null,workflow:id=>options.workflow,createSession:async body=>{created.push(body);return{id:'s1'};},createWorkflow:async body=>{created.push(body);return{id:'w1',...(options.oldBackend?{}:{reviewLoop:{maxRounds:body.reviewLoop.maxRounds}})};},workflowAction:async(id,op)=>started.push({id,op}),refreshWorkflows:async()=>{},kick(){}};
  const MH={model:M,actions:{},views:{},state:{},esc,engineName:x=>x,icon:()=>'',sym:()=>'',on:()=>()=>{},modal:options=>{modal=options;},toast:msg=>toasts.push(msg),go(){},api:{post:async(route,body)=>{posts.push({route,body});return{};}}};
  const source=fs.readFileSync(path.join(root,'v05/js/view-teams.js'),'utf8');
  vm.runInNewContext(source.replace('  T.refreshRun = function ()','  T.testLoopButtons = function(wf){run=wf;return wfButtons();};\n  T.refreshRun = function ()'),{window:{MH},document:{addEventListener(){}},console},{filename:'view-teams.js'});
  const team={id:'two',name:'Team',steps:[{engine:'grok',executionMode:'project',instruction:'implement'},{engine:'codex',executionMode:'read-only',instruction:'review'}]};
  function mount(fields={}) {
    const nodes={};const get=selector=>nodes[selector]||(nodes[selector]={value:fields[selector]||'',disabled:false,hidden:false,textContent:'',handlers:{},addEventListener(kind,fn){this.handlers[kind]=fn;}});
    let closed=false;modal.onMount({isConnected:true,querySelector:get},()=>{closed=true;});return{get,closed:()=>closed};
  }
  return{T:MH._teams,M,MH,team,created,started,posts,toasts,mount,get modal(){return modal;}};
}
test('automatic relay allows independent same-engine roles with sequential read-only reviewer',()=>{
  const f=teamsFixture();assert.equal(f.T.reviewLoopEligible(f.team),true);
  const copy=structuredClone(f.team);copy.steps[1].engine='grok';assert.equal(f.T.reviewLoopEligible(copy),true);
  copy.steps[1].engine='codex';copy.steps[1].executionMode='full';assert.equal(f.T.reviewLoopEligible(copy),false);
  copy.steps[1].executionMode='read-only';copy.steps[0].group='parallel';assert.equal(f.T.reviewLoopEligible(copy),false);
});
test('automatic relay freezes explicit steps and confirms backend support before model start',async()=>{
  const f=teamsFixture();f.T.openReviewLoop(f.team);const form=f.mount({'#tm-loop-project':'D:/isolated','#tm-loop-goal':'Add search','#tm-loop-rounds':'3'});
  await form.get('[data-loop-create]').handlers.click();const body=f.created[1];assert.equal(body.autoStart,false);assert.equal(body.reviewLoop.maxRounds,3);assert.equal(body.steps[1].executionMode,'read-only');assert.equal(body.steps[0].engine,'grok');assert.equal(f.started.length,1);assert.equal(form.closed(),true);
});
test('old backend cannot silently start a normal workflow instead of automatic review',async()=>{
  const f=teamsFixture({oldBackend:true});f.T.openReviewLoop(f.team);const form=f.mount({'#tm-loop-project':'D:/isolated','#tm-loop-goal':'Add search','#tm-loop-rounds':'2'});
  await form.get('[data-loop-create]').handlers.click();assert.equal(f.started.length,0);assert.match(form.get('.field-error').textContent,/后端尚不支持/);assert.equal(form.closed(),false);
});
test('history renders backend rounds and separates human decision without injecting HTML',()=>{
  const f=teamsFixture();const html=f.T.reviewLoopHtml({sessionId:'s1',status:'paused',reviewLoop:{maxRounds:2,currentRound:1,phase:'paused',pauseReason:'invalid_review',lastVerdict:'pass',lastDecisionSource:'user',history:[{round:1,role:'review',status:'completed',summary:'<img onerror=x>',issues:['<script>x</script>'],manualDecision:{verdict:'pass',summary:'Manual check',issues:[]},responseMessageId:'m1'}]}});
  assert.match(html,/第 1 \/ 2 轮/);assert.match(html,/最近人工决定：通过/);assert.match(html,/人工决定：通过/);assert.match(html,/可识别的结论/);assert.doesNotMatch(html,/<img|<script>/);assert.match(html,/&lt;img/);
});
test('paused review gates ordinary resume until explicit resolution or increased limit',()=>{
  const f=teamsFixture();const wf={id:'w',status:'paused',currentStep:1,steps:[{status:'completed'},{status:'completed'}],reviewLoop:{pauseReason:'invalid_review',maxRounds:2}};
  let html=f.T.testLoopButtons(wf);assert.match(html,/tm-loop-resolve/);assert.doesNotMatch(html,/data-op="resume"/);assert.match(html,/data-op="cancel"/);
  wf.reviewLoop.pauseReason='round_limit';html=f.T.testLoopButtons(wf);assert.match(html,/tm-loop-extend/);wf.reviewLoop.maxRounds=5;html=f.T.testLoopButtons(wf);assert.doesNotMatch(html,/tm-loop-extend|data-op="resume"/);
});
function mobileFixture(handler) {
  const nodes=new Map(),calls=[];const make=()=>({value:'',hidden:false,disabled:false,required:false,textContent:'',dataset:{},children:[],handlers:{},classList:{toggle(){}},querySelector:()=>get('submit'),addEventListener(k,fn){this.handlers[k]=fn;},append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;},setAttribute(){}});
  const get=id=>{if(!nodes.has(id))nodes.set(id,make());return nodes.get(id);};
  const source=fs.readFileSync(path.join(root,'remote/web/app.js'),'utf8');const instrumented=source.replace(/;refresh\(\);\s*\}\)\(\);\s*$/, ';window.test={state,loginMode};})();');
  const ctx={window:{addEventListener(){}},document:{hidden:false,getElementById:get,createElement:make,querySelectorAll:()=>[],addEventListener(){}},AbortController,setTimeout:()=>1,clearTimeout(){},setInterval(){},fetch:async(url,options)=>{calls.push({url,body:options.body?JSON.parse(options.body):undefined});const result=await handler(url,options);return{ok:result.status===200,status:result.status,json:async()=>result.body,headers:{get:()=>new Date().toUTCString()}};}};
  vm.runInNewContext(instrumented,ctx);return{get,calls,state:ctx.window.test.state,loginMode:ctx.window.test.loginMode,submit:()=>get('login-form').handlers.submit({preventDefault(){},submitter:get('submit')})};
}
test('mobile defaults to one-time code, preserves failed code and displays expired message',async()=>{
  const f=mobileFixture(async()=>({status:401,body:{error:'pairing_unavailable'}}));f.get('pair-code').value='ABCD234567';await f.submit();assert.equal(f.calls[0].url,'/remote/pairing/redeem');assert.deepEqual(f.calls[0].body,{code:'ABCD234567'});assert.equal(f.get('pair-code').value,'ABCD234567');assert.match(f.get('status').textContent,/配对码已失效/);assert.equal(f.get('login-mode').disabled,false);
});
test('successful code redemption clears code and uses same authenticated snapshot flow',async()=>{
  const f=mobileFixture(async url=>({status:200,body:url.endsWith('redeem')?{authenticated:true,csrf:'synthetic'}:{receivedAt:new Date().toISOString(),device:{online:false},sessions:[]}}));f.get('pair-code').value='ABCD234567';await f.submit();assert.equal(f.get('pair-code').value,'');assert.equal(f.state.authenticated,true);assert.equal(f.calls[1].url,'/remote/snapshot');
});
test('legacy token mode keeps original endpoint and clears token before network response',async()=>{
  const f=mobileFixture(async()=>({status:401,body:{error:'unauthorized'}}));f.loginMode('token');f.get('token').value='synthetic_test_token';await f.submit();assert.equal(f.calls[0].url,'/remote/login');assert.equal(f.calls[0].body.token,'synthetic_test_token');assert.equal(f.get('token').value,'');assert.equal(f.get('pairing-fields').hidden,true);assert.equal(f.get('token').required,true);
});
