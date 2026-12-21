'use strict';
// Isolated UI/model behavior tests. No engine, network, credentials or paid model calls.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=name=>fs.readFileSync(path.join(__dirname,'../v05/js',name),'utf8');
const noop=()=>{};
function model(get=async()=>({}),post=async()=>({})) {
  const calls=[],events=[];
  const MH={api:{get:async route=>{calls.push(route);return get(route);},post:async(route,body)=>{calls.push({route,body});return post(route,body);},qs:values=>'?'+new URLSearchParams(Object.entries(values).filter(([,v])=>v!=null)).toString(),stream:()=>noop},emit:(...event)=>events.push(event)};
  vm.runInNewContext(read('model.js'),{window:{MH},document:{hidden:false,addEventListener:noop},localStorage:{getItem:()=>null},setTimeout:noop,clearTimeout:noop,setInterval:noop,clearInterval:noop,console});
  return {M:MH.model,calls,events};
}
test('Pi catalogs keep separate sources even when responses arrive out of order',async()=>{
  const pending={};const f=model(route=>new Promise(resolve=>{pending[new URL(route,'http://test').searchParams.get('sourceConnectionId')]=resolve;}));
  const a=f.M.loadModels('pi','/project','source-a'),b=f.M.loadModels('pi','/project','source-b');
  await Promise.resolve();
  pending['source-b']({models:[{id:'same',name:'B'}]});await b;
  pending['source-a']({models:[{id:'same',name:'A'}]});await a;
  assert.equal(f.M.modelInfo('pi','same','source-a').name,'A');assert.equal(f.M.modelInfo('pi','same','source-b').name,'B');
  assert.equal(f.M.models.pi,undefined);assert.ok(f.calls.every(x=>!x.includes('project=')));
});
test('pending source catalog is shared and stale revision response cannot resurrect its cache',async()=>{
  let finish;const f=model(route=>route==='/api/model-sources'?{sources:[{id:'a',revision:2}]}:new Promise(resolve=>{finish=resolve;}));
  f.M.modelSources=[{id:'a',revision:1}];const one=f.M.loadModels('pi',null,'a'),two=f.M.loadModels('pi',null,'a');await Promise.resolve();assert.equal(f.calls.length,1);
  await f.M.loadModelSources();finish({models:[{id:'obsolete'}]});await Promise.all([one,two]);assert.equal(f.M.modelCatalog('pi','a'),undefined);
});
test('changing source revision invalidates only its model catalog',async()=>{
  const f=model(async()=>({sources:[{id:'a',revision:2},{id:'b',revision:1}]}));
  f.M.modelSources=[{id:'a',revision:1},{id:'b',revision:1}];f.M.sourceModels={a:{status:'ready'},b:{status:'ready'}};
  await f.M.loadModelSources();assert.equal(f.M.sourceModels.a,undefined);assert.equal(f.M.sourceModels.b.status,'ready');
});
test('capability explicitly disabling steering takes precedence over legacy flag',()=>{
  const {M}=model();M.connections=[{id:'pi',enabled:true,canSteer:true,capabilities:{canSteer:false}},{id:'native',enabled:true,capabilities:{canSteer:true}}];
  assert.equal(M.canSteer('pi'),false);assert.equal(M.canSteer('native'),true);
});
test('Pi binding recognizes nativeIds even after session switches to another engine',()=>{
  const {M}=model();assert.equal(M.piBindingLocked({engine:'codex',nativeIds:{pi:'saved'}}),true);assert.equal(M.piBindingLocked({engine:'pi',nativeId:'saved'}),true);assert.equal(M.piBindingLocked({engine:'pi',messages:[]}),false);
});
test('release conflict preserves runtime state and never pretends success',async()=>{
  const f=model(async()=>({runtimes:[]}),async()=>{throw Object.assign(new Error('busy'),{status:409});});
  f.M.runtimes=[{sessionId:'s',state:'running'}];await assert.rejects(f.M.releaseRuntime('s'),{status:409});assert.equal(f.M.runtimes[0].state,'running');assert.equal(f.calls.length,1);
});
test('successful release refreshes actual runtime inventory without deleting session',async()=>{
  const f=model(async()=>({policy:{},runtimes:[]}),async()=>({released:true}));f.M.sessions=[{id:'s'}];await f.M.releaseRuntime('s');assert.equal(f.M.sessions[0].id,'s');assert.equal(f.M.runtimes.length,0);assert.equal(f.calls[0].route,'/api/sessions/s/runtime/release');
});
test('unobserved process-tree cleanup warns immediately and remains visible when runtime is gone',async()=>{
  let released=false;const warning={sessionId:'s',code:'PROCESS_TREE_UNOBSERVED',at:'2026-10-23T00:00:00.000Z'};
  const f=model(async()=>({runtimes:released?[]:[{sessionId:'s',state:'idle'}],warnings:released?[warning]:[]}),async()=>{released=true;return {released:true,cleanupVerified:false,warning:warning.code};});
  f.M.sessions=[{id:'s'}];let menu;const toasts=[];const MH={model:f.M,actions:{},views:{},esc:x=>x,icon:()=>'',menu:{open:(_,options)=>{menu=options;}},toast:value=>toasts.push(value)};
  vm.runInNewContext(read('view-thread.js').replace('let ctx = null;','let ctx = {id:"s"};'),{window:{MH}});
  await MH.actions['th-more']({isConnected:true});menu.onSelect({id:'release-runtime'});for(let i=0;i<10;i++)await Promise.resolve();
  assert.deepEqual(toasts,['主进程已退出，子进程覆盖未确认']);assert.equal(f.M.runtimeWarnings[0].code,warning.code);
  await MH.actions['th-more']({isConnected:true});const release=menu.items.find(item=>item.id==='release-runtime');assert.equal(release.disabled,true);assert.match(release.desc,/子进程覆盖未确认/);assert.doesNotMatch(release.desc,/没有驻留运行环境/);
});
function composer(overrides={}) {
  const f=model();f.M.modelSources=[{id:'source',revision:7,name:'Local API'}];f.M.connections=[{id:'pi',enabled:true,capabilities:{mcp:false,skills:false,executionModes:['read-only','project']}},{id:'codex',enabled:true}];
  const session={id:'s',engine:'pi',sourceConnectionId:'source',sourceConnectionRevision:7,model:'m',executionMode:'project',...overrides.session};
  const st={sending:false,target:{kind:'agent',id:'pi'},model:'m',sourceConnectionId:'source',mode:'project',project:'/project',files:[],refs:[],skillNames:[],mcpServerNames:[],...overrides.st};
  const calls=[],errors=[],offers=[],input={value:'do work'};f.M.send=async(id,body)=>{calls.push({id,body});return {id:'task'};};
  const context={parseBasicCommand:()=>null,offerSourceRebind:(session,source)=>offers.push({session,source}),st,input,thread:true,el:{isConnected:true},opts:{onSent:noop},M:f.M,MH:{toast:noop,engineName:x=>x,_teams:overrides.teamsUI ? {effectiveSpaceStep:step=>step,...overrides.teamsUI} : undefined},teamById:()=>overrides.team,steerable:()=>false,getSession:()=>session,spaceOf:()=>null,setError:e=>errors.push(e),bindingNotice:()=>errors.push('bound'),closeMention:noop,renderAll:noop,grow:noop,rememberDraft:()=>({text:input.value}),persistDraft:noop,isImageAttachment:()=>false,imageProblem:()=>null,clearTimeout:noop,draftTimer:null,threadChoices:new Map(),localDrafts:new Map(),draftOwner:'fixture'};
  const src=read('composer.js'),start=src.indexOf('    async function submit('),end=src.indexOf('    /* ---------- 事件 ---------- */',start);
  context.failedSubmissions = new Map(); context.recoveryKey = "fixture";
  const helpers = src.slice(src.indexOf('  function projectPathKey('), src.indexOf('  function projectDisplayLabel(')) + src.slice(src.indexOf('    function submissionContextKey()'), src.indexOf('    /* ---------- 来源设置改过之后'));
  vm.runInNewContext(helpers+src.slice(start,end)+'\nglobalThis.run=submit;',context);return {...f,st,calls,errors,offers,input,session,run:context.run};
}
test('Pi submission includes selected source revision and model',async()=>{
  const f=composer();await f.run();assert.equal(f.calls.length,1);assert.equal(f.calls[0].body.sourceConnectionId,'source');assert.equal(f.calls[0].body.sourceConnectionRevision,7);assert.equal(f.calls[0].body.model,'m');assert.equal(f.input.value,'');
});
test('native submission contains no API source fields even with a remembered Pi choice',async()=>{
  const f=composer({st:{target:{kind:'agent',id:'codex'}}});await f.run();assert.equal(f.calls.length,1);assert.equal(Object.hasOwn(f.calls[0].body,'sourceConnectionId'),false);assert.equal(Object.hasOwn(f.calls[0].body,'sourceConnectionRevision'),false);
});
test('bound Pi model changes are rejected locally without losing draft',async()=>{
  const f=composer({session:{nativeIds:{pi:'native'},model:'other'}});await f.run();assert.equal(f.calls.length,0);assert.ok(f.errors.includes('bound'));assert.equal(f.input.value,'do work');
});
// Contract since 2026-11-12 (docs/MH-重构交接报告-20261112.md): a bound conversation whose source was edited is
// neither sent with the stale revision (the backend refuses it) nor silently moved to the new one; the page asks once.
test('bound Pi sends its captured revision, and an edited source asks instead of sending stale or silently replacing',async()=>{
  const same=composer({session:{nativeIds:{pi:'native'},sourceConnectionRevision:7},st:{sourceConnectionRevision:5}});await same.run();
  assert.equal(same.calls[0].body.sourceConnectionRevision,7);assert.equal(same.offers.length,0);
  const edited=composer({session:{nativeIds:{pi:'native'},sourceConnectionRevision:3}});await edited.run();
  assert.equal(edited.calls.length,0);assert.equal(edited.offers.length,1);assert.equal(edited.offers[0].session.id,'s');assert.equal(edited.offers[0].source.revision,7);
  assert.equal(edited.input.value,'do work');assert.equal(edited.session.sourceConnectionRevision,3);
});
test('missing Pi model and unsupported MCP selections cannot dispatch',async()=>{
  for(const st of [{model:null},{mcpServerNames:['server']}]){const f=composer({st});await f.run();assert.equal(f.calls.length,0);assert.equal(f.input.value,'do work');assert.ok(f.errors.some(Boolean));}
});
test('composer team entry refreshes sources and blocks stale bindings before creating workflow',async()=>{
  let refreshes=0,workflows=0;const f=composer({st:{target:{kind:'team',id:'team'}},team:{id:'team',steps:[{engine:'pi'}]},teamsUI:{teamSourceProblem:()=> 'stale source revision'}});
  f.M.loadModelSources=async()=>{refreshes++;return [];};f.M.createWorkflow=async()=>{workflows++;};await f.run();assert.equal(refreshes,1);assert.equal(workflows,0);assert.equal(f.calls.length,0);assert.ok(f.errors.includes('stale source revision'));assert.equal(f.input.value,'do work');
});
test('new team session takes Pi binding from first step, not the remembered individual composer source',async()=>{
  const src=read('composer.js'),start=src.indexOf('    async function ensureSession('),end=src.indexOf('    /* ---------- 发送 ---------- */',start),created=[];
  const context={el:{isConnected:true},st:{target:{kind:'team',id:'team'},project:'/p',sourceConnectionId:'unrelated',model:'unrelated'},M:{session:()=>null,sessions:[],normPath:x=>x,modelSource:()=>({revision:9}),checkedExecutionMode:(engine,mode)=>engine==='dsh'?'native':mode==='full'?'full':'project',createSession:async body=>{created.push(body);return {id:'new'};}},spaceOf:()=>null,teamById:()=>({steps:[{engine:'pi',sourceConnectionId:'team-source',sourceConnectionRevision:4,model:'team-model'}]}),firstUsableAgent:()=> 'codex'};
  const pathHelper=src.slice(src.indexOf('  function projectPathKey('),src.indexOf('  function projectDisplayLabel('));
  vm.runInNewContext(pathHelper+src.slice(start,end)+'\nglobalThis.run=ensureSession;',context);await context.run({});assert.equal(created[0].sourceConnectionId,'team-source');assert.equal(created[0].sourceConnectionRevision,4);assert.equal(created[0].model,'team-model');
});
test('image capability has no hard-coded Codex bypass',()=>{
  const src=read('composer.js'),start=src.indexOf('  function imageInputState('),end=src.indexOf('  function modelName(',start);const context={M:{connection:engine=>({capabilities:{image:engine==='pi'}}),modelSource:()=>({id:'source',models:[{id:'vision',input:['text','image']}]}),modelInfo:()=>null}};
  vm.runInNewContext(src.slice(start,end)+'\nglobalThis.check=supportsImage;',context);assert.equal(context.check('codex'),false);assert.equal(context.check('pi','vision','source'),true);
});
test('history mount does not discover native models and unmount only unsubscribes',()=>{
  const src=read('view-thread.js');const mount=src.slice(src.indexOf('    mount(host, p)'),src.indexOf('    unmount()'));const unmount=src.slice(src.indexOf('    unmount()'));
  assert.doesNotMatch(mount,/M\.loadModels\(/);assert.doesNotMatch(unmount,/M\.(stop|releaseRuntime)\(/);assert.match(unmount,/M\.unwatch\(\)/);
});
function historyFixture() {
  const src=read('view-thread.js');let rendered=0;
  const context={ctx:{historyStart:900,painted:false},esc:x=>x,M:{isLiveMessage:m=>m.status==='streaming'||m.status==='stopping',task:()=>null,sessionWorkflows:()=>[],workflowProgress:()=>null},MH:{msg:{dayKey:()=>'',dayLabel:()=>'',sig:m=>m.id+':'+m.text,userHtml:m=>{rendered++;return '<p>'+m.text+'</p>';},agentHtml:m=>{rendered++;return '<article>'+m.text+'</article>';}}}};
  vm.runInNewContext(src.slice(src.indexOf('  const HISTORY_BATCH'),src.indexOf('  function htmlToEl'))+'\nglobalThis.windowUnderTest=historyWindow;globalThis.blocksUnderTest=blocks;',context);
  const messages=Array.from({length:1000},(_,i)=>({id:'m'+i,role:i%2?'agent':'user',engine:'pi',status:'completed',text:'History fixture '+i+' '+'.'.repeat(256)}));
  return {context,messages,window:context.windowUnderTest,blocks:context.blocksUnderTest,rendered:()=>rendered};
}
test('1000-message history renders latest 100 without discarding full records',()=>{
  const f=historyFixture();const list=f.blocks({id:'s',messages:f.messages},{});list.forEach(b=>b.html());assert.equal(f.rendered(),100);assert.equal(f.messages.length,1000);assert.equal(list.length,101);assert.equal(list[0].key,'history:earlier');assert.match(list[0].html(),/900/);
});
test('only a streaming reply builds a stream frame when past tool histories are expanded', () => {
  const f = historyFixture(), visited = [];
  f.context.ctx.historyStart = 0;
  f.context.MH.msg.streamFrame = (_, message) => { visited.push(message.id); return null; };
  f.messages.at(-1).status = 'streaming';
  f.blocks({ id: 's', messages: f.messages }, {});
  assert.deepEqual(visited, [f.messages.at(-1).id]);
});
test('expanded history checks the question dock once and binds each inline update to its own turn',()=>{
  const f = historyFixture(), session = {id:'s', messages:f.messages, managedInvocations:{}};
  const {ctx,MH} = f.context;
  ctx.historyStart = 0;
  ctx.dock = {};
  let checks = 0;
  const target = f.messages[501];
  f.context.activeDockedQuestion = () => {
    checks++;
    return {message:target,request:{id:'question', mode:'rpc'}};
  };
  target.turnId = 'selected';
  session.managedInvocations.run = {id:'run', parentTurnId:'selected', state:'done', children:[]};
  f.messages[502].steer = true;
  f.messages[503].role = 'user';
  f.messages[503].steer = true;
  f.messages[505].role = 'user';
  f.messages[505].steer = true;
  const rendered = new Map();
  MH.msg.agentHtml = (m, props) => rendered.set(m.id, props);
  const list = f.blocks(session,{});
  list.forEach(block=>block.html());
  assert.equal(checks, 1);
  assert.equal(rendered.get(target.id).dockedUserInputId, 'question');
  assert.equal(rendered.get('m499').dockedUserInputId, '');
  assert.equal(rendered.get(target.id).steers, undefined);
  assert.deepEqual(Array.from(list.filter(row=>['m502','m503','m505'].includes(row.key)), row=>row.key), ['m502','m503','m505']);
  for (const key of ['m502','m503','m505']) assert.match(list.find(row=>row.key === key).html(), new RegExp('^<p>History fixture ' + key.slice(1)));
  assert.ok(list.find(row=>row.key === target.id).sig.includes('|sarun:done'));
  assert.ok(!list.find(row=>row.key === 'm499').sig.includes('|sarun:done'));
  f.context.activeDockedQuestion = () => null;
  assert.notEqual(f.blocks(session,{}).find(row=>row.key === target.id).sig, list.find(row=>row.key === target.id).sig);
});
test('window retains all three kinds of older live requests with original chronology',()=>{
  const f=historyFixture();for(const [index,key] of [[1,'approvals'],[3,'userInputs'],[5,'interactionRequests']]){f.messages[index].status='streaming';f.messages[index][key]=[{id:key,status:'pending'}];}
  const result=f.window(f.messages,900);assert.equal(result.messages.length,106);assert.equal(result.hidden,894);assert.deepEqual(Array.from(result.messages.slice(0,6),m=>m.id),['m0','m1','m2','m3','m4','m5']);
  f.messages[1].status='completed';assert.equal(f.window(f.messages,900).messages.length,104);
});
test('loading earlier adds 100 messages and never loses a leading user prompt',()=>{
  const f=historyFixture();assert.equal(f.window(f.messages,800).messages.length,200);assert.equal(f.window(f.messages,901).start,900);assert.equal(f.window(f.messages,0).messages.length,1000);
});
test('load-earlier preserves the visible anchor when history grows after an older pending card',()=>{
  const src=read('view-thread.js'),start=src.indexOf("  A['th-load-earlier']"),end=src.indexOf("  A['th-toggle']",start);
  for(const [insertedAbove,patchAlreadyAnchored] of [[0,false],[11419,false],[11419,true]]){
    const scroll={scrollTop:0,scrollHeight:15000,getBoundingClientRect:()=>({top:100,bottom:800})};
    let contentTop=130;
    const anchor={dataset:{block:'history-10'},getBoundingClientRect:()=>({top:contentTop-scroll.scrollTop,bottom:contentTop-scroll.scrollTop+100})};
    const load={dataset:{block:'history:earlier'},getBoundingClientRect:()=>({top:100,bottom:125})};
    const ctx={historyStart:900,historyExpanded:false,scroll,list:{children:[load,anchor]},cache:new Map([['history-10',{el:anchor}]])};
    const context={A:{},ctx,HISTORY_BATCH:100,patch:()=>{scroll.scrollHeight+=11419;contentTop+=insertedAbove;if(patchAlreadyAnchored)scroll.scrollTop+=insertedAbove;}};
    vm.runInNewContext(src.slice(start,end),context);context.A['th-load-earlier']();
    assert.equal(anchor.getBoundingClientRect().top,130,'visible anchor remains fixed without double-applying patch compensation');assert.equal(ctx.historyStart,800);assert.equal(ctx.historyExpanded,true);
  }
});
test('long-history block construction benchmark records 100 versus 1000 generated message cards',()=>{
  const f=historyFixture(),session={id:'s',messages:f.messages};const measurements={fixtureOnly:true,modelCalls:0};
  for(const start of [0,900]){f.context.ctx.historyStart=start;const before=f.rendered();const begin=performance.now();for(let i=0;i<20;i++)f.blocks(session,{}).forEach(b=>b.html());measurements[start?'window100':'all1000']={iterations:20,cards:f.rendered()-before,milliseconds:Number((performance.now()-begin).toFixed(3))};}
  assert.equal(measurements.window100.cards,2000);assert.equal(measurements.all1000.cards,20000);console.log('history-block-benchmark '+JSON.stringify(measurements));
});

test('legacy controlled-tools Pi does not inherit generic full access',()=>{
 const {M}=model(); M.connections=[{id:'pi',capabilities:{restrictionGuarantee:'controlled_tools'}}];
 assert.deepEqual(Array.from(M.executionModes('pi')),['read-only','project']);
 assert.throws(()=>M.checkedExecutionMode('pi','full'),/后端执行器/);
 assert.equal(M.checkedExecutionMode('pi','project'),'project');
});
test('explicit runtime permission list is authoritative; unknown Pi capabilities fail closed',()=>{
 const {M}=model(); M.connections=[{id:'pi',capabilities:{executionModes:['read-only','project','full']}}];
 assert.equal(M.checkedExecutionMode('pi','full'),'full');
 M.connections[0].capabilities={}; assert.deepEqual(Array.from(M.executionModes('pi')),[]);
 assert.throws(()=>M.checkedExecutionMode('pi','read-only'),/尚未确认/);
 M.connections[0].capabilities={restrictionGuarantee:'controlled_tools',executionModes:[]};
 assert.deepEqual(Array.from(M.executionModes('pi')),[]);
});
test('unsupported permission cannot silently become read-only or clear the user draft',async()=>{
 const f=composer({st:{mode:'full'}}); await f.run();
 assert.equal(f.calls.length,0);assert.equal(f.input.value,'do work');assert.equal(f.st.mode,'full');
 assert.match(f.errors.join(' '),/尚未确认|未支持/);
});
test('legacy read-only next turn migrates to project without rewriting frozen model or source',async()=>{
 const f=composer({session:{nativeIds:{pi:'native'},executionMode:'read-only'},st:{mode:'project'}});
 const frozen=JSON.stringify(f.session);await f.run();
 assert.equal(f.calls[0].body.executionMode,'project');assert.equal(f.calls[0].body.model,'m');
 assert.equal(f.calls[0].body.sourceConnectionId,'source');assert.equal(f.calls[0].body.sourceConnectionRevision,7);
 assert.equal(JSON.stringify(f.session),frozen);
});
test('effective readonly migration never bypasses full-access acknowledgement',async()=>{
 const f=composer({session:{nativeIds:{pi:'native'},executionMode:'read-only'},st:{mode:'full'}});
 f.M.connections[0].capabilities.executionModes.push('full');
 await f.run();assert.equal(f.calls.length,0);assert.equal(f.input.value,'do work');assert.match(f.errors.join(' '),/权限尚未确认/);
});
function permissionMenuFixture(caps, locked=false, session=null) {
 const {M}=model(); M.connections=[{id:'pi',capabilities:caps}];
 const st={target:{kind:'agent',id:'pi'},mode:'read-only'}, errors=[];
 let menu,confirmation; const MH={MODE_INFO:{'read-only':{label:'只读'},project:{label:'请求批准'},full:{label:'完全访问'}},icon:()=>'',menu:{open:(_a,opts)=>{menu=opts;}},confirmFullAccess:yes=>{confirmation=yes;}};
 const src=read('composer.js'),start=src.indexOf('    function modeMenu('),end=src.indexOf('    function projectMenu(',start);
 const context={M,MH,st,getSession:()=>session,spaceOf:()=>null,local:false,el:{isConnected:true},sourceLocked:()=>locked,setError:e=>errors.push(e),persistChoice:noop,renderAll:noop,input:{focus:noop},setTimeout:fn=>fn()};
 vm.runInNewContext(src.slice(start,end)+'\nglobalThis.open=modeMenu;',context);
 return {M,st,errors,open:()=>context.open({}),get menu(){return menu;},confirm:()=>confirmation()};
}
test('permission menu exposes real capability limits, not a fake auto-review mode',()=>{
 const f=permissionMenuFixture({restrictionGuarantee:'controlled_tools'});f.open();
 assert.equal(f.menu.items.find(x=>x.id==='full').disabled,true);
 assert.equal(f.menu.items.find(x=>x.id==='project').disabled,false);
 assert.equal(f.menu.items.find(x=>x.id==='__auto-approval').disabled,true);
 f.menu.onSelect({id:'__auto-approval'});assert.equal(f.st.mode,'read-only');assert.equal(f.errors.length,1);
});
test('bound Pi menu opens but cannot falsely change an immutable runtime binding',()=>{
 const f=permissionMenuFixture({executionModes:['read-only','project']},true);f.open();
 assert.equal(f.menu.items.find(x=>x.id==='project').disabled,true);
 f.menu.onSelect({id:'project'});assert.equal(f.st.mode,'read-only');assert.match(f.errors[0],/热切换/);
});
test('full-access confirmation rechecks the current agent before applying a delayed choice',()=>{
 const f=permissionMenuFixture({executionModes:['read-only','project','full']});f.open();
 f.menu.onSelect({id:'full'});f.st.target.id='codex';f.confirm();
 assert.equal(f.st.mode,'read-only');assert.match(f.errors[0],/智能体已变化/);
});

test('live Pi permission chip waits for backend ACK and submits a compare-and-set revision',async()=>{
 const session={id:'s',engine:'pi',executionMode:'read-only',permissionRevision:4};
 const f=permissionMenuFixture({executionModes:['read-only','project','full'],livePermissions:true},true,session);
 let accept,body;f.M.patchSession=(id,patch)=>{assert.equal(id,'s');body=patch;return new Promise(r=>{accept=r;});};
 f.open();const pending=f.menu.onSelect({id:'project'});
 assert.equal(f.st.mode,'read-only');assert.equal(f.st.permissionUpdating,true);
 assert.equal(body.expectedPermissionRevision,4);assert.equal(body.expectedExecutionMode,'read-only');
 accept({...session,executionMode:'project',permissionRevision:5});await pending;
 assert.equal(f.st.mode,'project');assert.equal(f.st.permissionUpdating,false);
});
test('rejected live permission update keeps old chip and unlocks composer',async()=>{
 const session={id:'s',engine:'pi',executionMode:'read-only'};
 const f=permissionMenuFixture({executionModes:['read-only','project','full'],livePermissions:true},true,session);
 f.M.patchSession=async()=>{throw new Error('conflict');};f.open();await f.menu.onSelect({id:'project'});
 assert.equal(f.st.mode,'read-only');assert.equal(f.st.permissionUpdating,false);assert.match(f.errors.join(' '),/conflict/);
});
test('a delayed full-access confirmation cannot overwrite a newer permission revision',async()=>{
 const session={id:'s',engine:'pi',executionMode:'read-only',permissionRevision:0};
 const f=permissionMenuFixture({executionModes:['read-only','project','full'],livePermissions:true},true,session);let writes=0;
 f.M.patchSession=async()=>{writes++;};f.open();f.menu.onSelect({id:'full'});session.permissionRevision++;
 await f.confirm();assert.equal(writes,0);assert.equal(f.st.mode,'read-only');assert.match(f.errors.join(' '),/其他窗口/);
});
