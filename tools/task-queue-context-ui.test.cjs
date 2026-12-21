'use strict';
// Pure production projections (overview task list, context meter budget fallback,
// Pi compaction ratio parsing). Synthetic data only; no server or model call.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const read=f=>fs.readFileSync(path.join(__dirname,'../v05/js',f),'utf8');
const esc=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');

function overview(tasks,extra={}){
  const MH={esc,engineName:e=>e,icon:n=>'<i '+n+'>',tile:()=>'',on:()=>{},actions:{},
    model:{tasks,childrenOf:()=>extra.children||[],sessionWorkflows:()=>[],queuedTasks:()=>tasks.filter(t=>t.status==='queued'),sessionStatus:()=>({key:'idle'}),session:()=>null}};
  vm.runInNewContext(read('overview.js'),{MH,window:{MH},localStorage:{getItem:()=>null},setInterval:()=>0,requestAnimationFrame:()=>0,document:{},console});
  return MH.overview;
}
const session={id:'s1',engine:'pi',messages:[]};
test('right panel task tab lists running, queued and recent tasks with cancel only for queued',()=>{
  const tasks=[{id:'a',sessionId:'s1',status:'running',input:{text:'build it'},engine:'pi',startedAt:'2026-11-07T08:00:00Z'},
    {id:'b',sessionId:'s1',status:'queued',input:{text:'then <test>'},queueReason:{code:'session-busy'},createdAt:'2026-11-07T08:01:00Z'},
    {id:'c',sessionId:'s1',status:'failed',input:{text:'old'},error:{message:'boom'},finishedAt:'2026-11-07T07:00:00Z'},
    {id:'x',sessionId:'other',status:'queued',input:{text:'foreign'}}];
  const o=overview(tasks),html=o.tasksHtml(session);
  assert.equal(o.activeCount(session),2);
  assert.match(html,/进行中/);assert.match(html,/排队中/);assert.match(html,/最近任务/);
  assert.match(html,/等当前这一轮完成后自动发送/);assert.match(html,/boom/);assert.match(html,/then &lt;test>/);
  assert.equal((html.match(/data-action="pn-task-cancel"/g)||[]).length,1);assert.match(html,/data-task="b"/);
  assert.doesNotMatch(html,/foreign/);
});
test('empty session explains the task tab instead of a blank plan',()=>{
  const o=overview([]);assert.match(o.tasksHtml(session),/还没有任务/);assert.equal(o.activeCount(session),0);
});
test('task signature changes when a queued task starts',()=>{
  const tasks=[{id:'b',sessionId:'s1',status:'queued',input:{text:'x'}}],o=overview(tasks),before=o.taskSig(session);
  tasks[0].status='running';assert.notEqual(o.taskSig(session),before);
});
test('the overview does not duplicate delivery progress, the explicit task tab retains management',()=>{
  const tasks=[{id:'q',sessionId:'s1',status:'queued',input:{text:'next job'},queueReason:{code:'session-busy'}},
    {id:'r',sessionId:'s1',status:'running',input:{text:'current job'},startedAt:'2026-11-07T08:00:00Z'},
    ...[1,2,3,4,5].map(i=>({id:'d'+i,sessionId:'s1',status:'completed',input:{text:'done '+i},finishedAt:'2026-11-07T0'+i+':00:00Z'}))];
  const o=overview(tasks),d=o.data(session),html=o.cardHtml(d);
  assert.doesNotMatch(html,/消息队列|ov-task |current job|next job|done 1|pn-task-cancel/);
  assert.match(html,/data-action="ov-open" data-tab="plan"/);
  const tab=o.tasksHtml(session);
  assert.match(tab,/消息队列/);assert.match(tab,/current job/);assert.match(tab,/next job/);
  assert.match(tab,/等当前这一轮完成后自动发送/);assert.match(tab,/done 1/);
  assert.equal((tab.match(/data-action="pn-task-cancel"/g)||[]).length,1);
  assert.doesNotMatch(o.cardHtml(d,{demo:true}),/ov-tasks/);
});
test('icon rule: task rows carry no status icon; only completed plan steps get a check; running text shimmers',()=>{
  const tasks=[{id:'r',sessionId:'s1',status:'running',input:{text:'run'}},{id:'f',sessionId:'s1',status:'failed',input:{text:'bad'},error:'x'},{id:'i',sessionId:'s1',status:'interrupted',input:{text:'stop'}}];
  const o=overview(tasks),card=o.cardHtml(o.data(session)),tab=o.tasksHtml(session);
  for(const html of [card,tab]){assert.doesNotMatch(html,/<i (check-circle|x-circle|stop-circle|circle-dashed)>|ov-st|spinner/);}
  assert.doesNotMatch(card,/ov-txt shimmer[^>]*>run</);assert.match(tab,/pl-task-text shimmer[^>]*>run</);
  const planned={...session,messages:[{role:'agent',execution:{plan:{steps:[{step:'a',status:'completed'},{step:'b',status:'inProgress'},{step:'c',status:'pending'}]}}}]};
  const plan=overview([]).cardHtml(overview([]).data(planned));
  if(/ov-plan/.test(plan)){assert.equal((plan.match(/<i check>/g)||[]).length,1);assert.match(plan,/shimmer[^>]*>b</);}
});
test('child sessions of a parallel group contribute tasks',()=>{
  const o=overview([{id:'k',sessionId:'child',status:'running',input:{text:'member work'}}],{children:[{id:'child'}]});
  assert.match(o.tasksHtml(session),/member work/);
});

function meter(){const MH={esc,model:{}};vm.runInNewContext(read('context-meter.js'),{window:{MH},Number,Date,Set,Map,console});return MH.contextMeter;}
const binding={engine:'pi',nativeSessionId:'n',model:'m',sourceConnectionId:'src',sourceConnectionRevision:4,accountConnectionId:null,project:'C:/p'};
function args(msg){return{engine:'pi',model:'m',sourceConnectionId:'src',sourceConnectionRevision:4,project:'C:/p',session:{id:'s',engine:'pi',model:'m',project:'C:/p',accountConnectionId:null,nativeIds:{pi:'n'},messages:[msg]}};}
const snapshot={effective:{contextWindow:1048576,compaction:{enabled:true,reserveTokens:16384,triggerTokens:1032192}}};
test('budget-less Pi sample derives buffer, free space and trigger from the same turn snapshot',()=>{
  const ctx={...binding,usedTokens:802131,capacityTokens:1048576,source:'pi_sdk_estimate',estimated:true,capacitySource:'model_catalog',observedAt:'2026-11-05T10:31:37.737Z'};
  const api=meter(),r=api.project(args({id:'m1',role:'agent',engine:'pi',model:'m',sourceConnectionId:'src',sourceConnectionRevision:4,contextUsage:ctx,piContextSnapshot:snapshot}));
  assert.equal(r.context.budget.availableReserveTokens,16384);assert.equal(r.context.budget.freeTokens,1048576-802131-16384);assert.equal(r.context.budget.fromSnapshot,true);
  const html=api.body(r);assert.match(html,/距自动压缩还剩/);assert.match(html,/按本轮提交时的上下文配置推算/);assert.doesNotMatch(html,/data-category="systemPrompt"/);assert.match(html,/已占用上下文/);assert.match(html,/仅上报总占用/);assert.doesNotMatch(html,/未分类/);
  const mismatch=api.project(args({id:'m1',role:'agent',engine:'pi',model:'m',sourceConnectionId:'src',sourceConnectionRevision:4,contextUsage:{...ctx,capacityTokens:200000},piContextSnapshot:snapshot}));
  assert.equal(mismatch.context.budget.freeTokens,null);
});

test('scaled usage-anchor classification from the backend contract is displayed per category',()=>{
  const ctx={...binding,usedTokens:10000,capacityTokens:100000,source:'pi_sdk_estimate',estimated:true,capacitySource:'model_catalog',observedAt:'2026-11-08T00:00:00Z',
    components:{basis:'pi_sdk_projection',estimated:true,complete:false,method:'usage_anchor_scaled',categories:{messages:{tokens:7000,status:'estimated'},systemTools:{tokens:2000,status:'estimated'},systemPrompt:{tokens:1000,status:'estimated'},skills:{tokens:null,status:'unsupported'},memoryFiles:{tokens:null,status:'not_loaded'},unclassified:{tokens:0,status:'reported'}}}};
  const api=meter(),r=api.project(args({id:'m1',role:'agent',engine:'pi',model:'m',sourceConnectionId:'src',sourceConnectionRevision:4,contextUsage:ctx}));
  assert.equal(r.context.components.provided,true);assert.equal(r.context.components.categories.messages.tokens,7000);
  assert.match(api.body(r),/data-category="messages" data-tokens="7000"/);
});
function settings(policy,models){
  const src=read('view-settings.js'),a=src.indexOf('  /* Pi context policy settings:'),b=src.indexOf('  /* Pi capabilities are local',a);
  const env={M:{settings:{}},ctx:null,esc,A:{},sched:{run(){}},serial:f=>f(),MH:{api:{get:async()=>({policy,limits:{minContextWindow:2048,maxContextWindow:16777216,minAutoCompactTokens:1024},models})},toast(){},icon:()=>''},
    K:{compact:String,num:String,errText:e=>e.message,skeletonRows:()=>''},card:(k,o)=>o,row:(k,l,d,c)=>l+d+c,sw:()=>'',btn:t=>t};
  vm.runInNewContext(src.slice(a,b)+'\nthis.ui={load:loadPiContextPolicy,parse:parsePiContextPolicy,preview:piContextTriggerPreview,group:piContextPolicyGroup};',env);
  return env.ui;
}
const auto={contextWindow:null,autoCompactTokens:null,autoCompactEnabled:true};
const model=size=>({modelId:'m'+size,effective:{contextWindow:size,compaction:{enabled:true}}});
test('ratio converts to a fixed threshold when the backend lacks per-model ratio and the window is unique',async()=>{
  const ui=settings(auto,[model(200000)]);await ui.load();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.parse({contextWindow:'',autoCompactTokens:'',autoCompactEnabled:true,autoCompactPercent:'80'}))),{contextWindow:null,autoCompactTokens:160000,autoCompactEnabled:true});
  assert.match(ui.preview({autoCompactEnabled:true,autoCompactPercent:'80'}),/160000 \/ 200000（80%）/);
  assert.throws(()=>ui.parse({...auto,autoCompactTokens:'150000',autoCompactPercent:'80'}),/只能填一个/);
  assert.throws(()=>ui.parse({...auto,autoCompactPercent:'99'}),/触发比例/);
  assert.throws(()=>ui.parse({...auto,keepRecentTokens:'5000'}),/还不支持自定义保留/);
});
test('ratio with differing model windows requires backend support or a unified window',async()=>{
  const ui=settings(auto,[model(200000),model(1048576)]);await ui.load();
  assert.throws(()=>ui.parse({...auto,autoCompactTokens:'',autoCompactPercent:'80'}),/各模型窗口不同/);
  assert.equal(ui.parse({...auto,contextWindow:'500000',autoCompactTokens:'',autoCompactPercent:'80'}).autoCompactTokens,400000);
});
test('a backend that reports autoCompactRatio receives the ratio itself',async()=>{
  const ui=settings({...auto,autoCompactRatio:null,keepRecentTokens:null},[model(200000),model(1048576)]);await ui.load();
  const p=ui.parse({...auto,autoCompactTokens:'',autoCompactPercent:'75',keepRecentTokens:'30000'});
  assert.equal(p.autoCompactRatio,0.75);assert.equal(p.autoCompactTokens,null);assert.equal(p.keepRecentTokens,30000);
  assert.match(ui.preview({autoCompactEnabled:true,autoCompactPercent:'75'}),/按各模型窗口分别触发/);
});
