'use strict';
// Production Pi policy UI functions with synthetic metadata; not model or OS UI acceptance.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-settings.js'),'utf8');
const clone=value=>JSON.parse(JSON.stringify(value));
const auto=()=>({contextWindow:null,autoCompactTokens:null,autoCompactEnabled:true});
const catalog=()=>({policy:auto(),limits:{minContextWindow:2048,maxContextWindow:2000000,minAutoCompactTokens:1024,minReserveTokens:1024},models:[{sourceConnectionId:'synthetic-source',sourceConnectionRevision:3,sourceName:'Synthetic',modelId:'synthetic-model',modelName:'Synthetic model',recommendation:{match:'exact',contextWindow:200000,maxTokens:32000,docs:['https://docs.example.invalid/context'],providerValidated:false},effective:{contextWindow:200000,maxTokens:32000,capacitySource:'model_catalog',providerValidated:false,compaction:{enabled:true,triggerTokens:183616}}}]});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
function fixture(options={}){
 const a=source.indexOf('  /* Pi context policy settings:'),b=source.indexOf('  /* Pi capabilities are local',a);assert.ok(a>=0&&b>a,'Pi context policy UI must be implemented as a distinct settings card');
 const calls={get:[],patch:[],toast:[]};let response=catalog();
 const owner={alive:true,id:'agents',sub:'pi'},M={settings:{piContextPolicy:auto()},patchSettings:async body=>{calls.patch.push(clone(body));if(options.patch)return options.patch(body,M);M.settings.piContextPolicy=clone(body.piContextPolicy);response={...response,policy:clone(body.piContextPolicy)};return M.settings;}};
 const env={M,ctx:owner,esc:text=>String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),A:{},sched:{run(){}},serial:run=>Promise.resolve().then(run),
  MH:{api:{get:async url=>{calls.get.push(url);return options.get?options.get(url,response):clone(response);}},toast:text=>calls.toast.push(text),icon:()=>''},
  K:{compact:String,num:String,errText:e=>e?.message||String(e),errorBlock:(title,error)=>title+':'+error,skeletonRows:()=>'<loading>'},
  card:(key,opts)=>({key,html:JSON.stringify(opts)}),row:(key,label,desc,control)=>label+desc+control,sw:(key,on,o)=>'<switch '+key+' '+on+'>',btn:(title,action,o)=>'<button '+action+' '+(o?.disabled?'disabled':'')+'>'+title+'</button>'};
 vm.runInNewContext(source.slice(a,b)+'\nthis.policyUI={state:piContextSettings,load:loadPiContextPolicy,group:piContextPolicyGroup,parse:parsePiContextPolicy,save:savePiContextPolicy,readDraft:readPiContextDraft};',env);
 return{env,M,calls,owner,ui:env.policyUI,setResponse:value=>{response=value;},async ready(){await env.policyUI.load();}};
}

test('Pi detail includes a separate context policy card alongside reasoning controls',()=>{
 const f=fixture();assert.ok(f.ui.group());assert.match(source,/g\.push\(piContextPolicyGroup\(\)\)/);assert.match(source,/loadPiContextPolicy\(\)/);assert.match(f.ui.group().html,/上下文与自动压缩/);
});
test('opening the policy card reads local metadata once and never saves configuration',async()=>{
 const gate=deferred(),f=fixture({get:()=>gate.promise});const a=f.ui.load(),b=f.ui.load();await Promise.resolve();assert.equal(f.calls.get.length,1);gate.resolve(catalog());await Promise.all([a,b]);assert.deepEqual(f.calls.patch,[]);assert.equal(f.ui.state.status,'ready');assert.equal(f.ui.state.draft.contextWindow,'');
});
test('null numeric values restore automatic behavior and integer values remain exact',()=>{
 const f=fixture();assert.deepEqual(clone(f.ui.parse({contextWindow:'',autoCompactTokens:'',autoCompactEnabled:true})),auto());assert.deepEqual(clone(f.ui.parse({contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:false})),{contextWindow:200000,autoCompactTokens:150000,autoCompactEnabled:false});
 for(const value of ['0','-1','1.5','2e5','Infinity','abc','2000001'])assert.throws(()=>f.ui.parse({contextWindow:value,autoCompactTokens:'',autoCompactEnabled:true}),/上下文/);
 for(const value of ['0','-1','1.5','2e5','Infinity'])assert.throws(()=>f.ui.parse({contextWindow:'200000',autoCompactTokens:value,autoCompactEnabled:true}),/压缩/);
 assert.throws(()=>f.ui.parse({contextWindow:'200000',autoCompactTokens:'200000',autoCompactEnabled:true}),/小于/);
});
test('disabled auto compaction preserves an inactive threshold larger than the new window',()=>{
 const f=fixture(),draft={contextWindow:'16000',autoCompactTokens:'100000',autoCompactEnabled:false};
 assert.deepEqual(clone(f.ui.parse(draft)),{contextWindow:16000,autoCompactTokens:100000,autoCompactEnabled:false});
 assert.throws(()=>f.ui.parse({...draft,autoCompactEnabled:true}),/小于/);
 assert.throws(()=>f.ui.parse({...draft,contextWindow:'1024'}),/上下文/);
 assert.throws(()=>f.ui.parse({...draft,autoCompactTokens:'512'}),/压缩/);
});
test('successful save is confirmed by a real metadata read-back before the success state',async()=>{
 const f=fixture();await f.ready();f.ui.state.draft={contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:true};await f.ui.save();assert.deepEqual(f.calls.patch,[{piContextPolicy:{contextWindow:200000,autoCompactTokens:150000,autoCompactEnabled:true}}]);assert.equal(f.calls.get.length,3);assert.equal(f.ui.state.saved,true);assert.ok(f.calls.toast.some(text=>/已保存/.test(text)));
});
test('failed writes and failed read-back retain the exact edit without claiming success',async()=>{
 for(const mode of ['write','readback']){
  let gets=0;const f=fixture({get:(url,value)=>{gets++;if(mode==='readback'&&gets===3)throw Error('synthetic readback failure');return clone(value);},patch:mode==='write'?async()=>{throw Error('synthetic write failure');}:undefined});await f.ready();const draft={contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:true};f.ui.state.draft=clone(draft);await f.ui.save();assert.deepEqual(clone(f.ui.state.draft),draft);assert.equal(f.ui.state.saved,false);assert.ok(f.ui.state.error);assert.ok(!f.calls.toast.some(text=>/已保存/.test(text)));
 }
});
test('metadata refresh preserves unsaved edits and rejects a concurrently changed policy',async()=>{
 const f=fixture();await f.ready();const draft={contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:true};f.ui.state.draft=clone(draft);f.setResponse({...catalog(),policy:{...auto(),contextWindow:300000}});await f.ui.save();assert.deepEqual(f.calls.patch,[]);assert.deepEqual(clone(f.ui.state.draft),draft);assert.match(f.ui.state.error,/变化/);
});
test('refresh updates clean policy fields but preserves actual unsaved edits',async()=>{
 const f=fixture();await f.ready();f.setResponse({...catalog(),policy:{...auto(),contextWindow:300000}});await f.ui.load();assert.equal(f.ui.state.draft.contextWindow,'300000');
 f.ui.readDraft({dataset:{piContextField:'contextWindow'},value:'400000'});f.setResponse({...catalog(),policy:{...auto(),contextWindow:500000}});await f.ui.load();assert.equal(f.ui.state.draft.contextWindow,'400000');assert.equal(f.ui.state.data.policy.contextWindow,500000);
});
test('an older metadata request cannot overwrite a confirmed save',async()=>{
 const gate=deferred();let gets=0;const f=fixture({get:(url,value)=>++gets===2?gate.promise:clone(value)});await f.ready();f.ui.state.draft={contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:true};f.ui.state.dirty=true;
 const old=f.ui.load();await Promise.resolve();await f.ui.save();assert.equal(f.ui.state.saved,true);gate.resolve(catalog());await old;assert.equal(f.ui.state.data.policy.contextWindow,200000);assert.equal(f.ui.state.draft.contextWindow,'200000');
});
test('leaving Pi settings while preflight is pending prevents the queued settings write',async()=>{
 const gate=deferred();let calls=0;const f=fixture({get:(url,value)=>++calls===2?gate.promise:clone(value)});await f.ready();f.ui.state.draft={contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:true};const pending=f.ui.save();f.owner.alive=false;f.env.ctx=null;gate.resolve(catalog());await pending;assert.deepEqual(f.calls.patch,[]);assert.equal(f.ui.state.saving,false);
});
test('a save is single-flight and a synchronous failure permits another explicit attempt',async()=>{
 let fail=true;const f=fixture({patch:body=>{if(fail){fail=false;throw Error('synthetic sync save failure');}f.M.settings.piContextPolicy=clone(body.piContextPolicy);f.setResponse({...catalog(),policy:clone(body.piContextPolicy)});}});await f.ready();f.ui.state.draft={contextWindow:'200000',autoCompactTokens:'150000',autoCompactEnabled:true};await f.ui.save();await f.ui.save();assert.equal(f.calls.patch.length,2);assert.equal(f.ui.state.saved,true);
});
test('fallback and ambiguous capacity remain explicit and malicious metadata is escaped',async()=>{
 const value=catalog();value.models[0]={...value.models[0],sourceName:'<img src=x>',recommendation:{match:'ambiguous',contextWindow:null},effective:{contextWindow:32768,capacitySource:'mh_fallback',compaction:{enabled:true,triggerTokens:16384}},error:'<script>not trusted</script>'};const f=fixture({get:()=>clone(value)});await f.ready();const html=f.ui.group().html;assert.match(html,/兼容配置/);assert.match(html,/未验证/);assert.match(html,/暂无唯一/);assert.match(html,/&lt;img/);assert.doesNotMatch(html,/<script>/);
});
test('effective output and retained-tail adjustments are visible with compression cost disclosure',async()=>{
 const value=catalog();value.models[0].effective={contextWindow:100000,maxTokens:20000,outputLimitAdjusted:true,capacitySource:'user_override',compaction:{enabled:true,triggerTokens:80000,keepRecentTokens:10000,retentionLimitAdjusted:true}};
 const f=fixture({get:()=>clone(value)});await f.ready();const html=f.ui.group().html;assert.match(html,/有效输出预算 20000/);assert.match(html,/按统一窗口或压缩预留空间调整/);assert.match(html,/保留最近 10000/);assert.match(html,/尾文预算/);assert.match(html,/额外 token/);assert.match(html,/非厂商硬限制/);
});
