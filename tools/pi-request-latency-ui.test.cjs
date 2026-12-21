'use strict';
// Actual backend projection with synthetic request observations, plus real chat
// renderer to verify that diagnostics are retained as facts, never chat blocks.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {executionFromEvents}=require('../app/lib/turn-view');
const scope={sessionId:'native',turnId:'turn',ownerSessionId:'owner'};
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const latency=extra=>({version:1,basis:'actual_fetch',purpose:'model_turn',requestPreparationMs:0,responseHeadersMs:123,firstByteMs:125,
  firstModelEventMs:130,firstModelEventKind:'reasoning',firstReasoningMs:130,firstToolCallMs:null,firstOutputTextMs:456,totalMs:900,...extra});
const record=extra=>({version:1,requestId:'request-one',sequence:1,attempt:1,bodyState:'ended',bindingMatches:true,
  identity:{ownerSessionId:'owner',turnId:'turn',sourceId:'source',revision:1,api:'openai-completions',model:'synthetic'},
  policy:{cacheWarming:'off'},usage:{ttft:{clientFirstTextMs:456}},...extra});
const project=rows=>executionFromEvents('pi',rows.map(observation=>({type:'notification',method:'pi/event',params:{sessionId:'native',turnId:'turn',normalized:{kind:'request_observation',observation}}})),scope,'pi-sdk');
function render(execution) {
  const MH={esc,rich:esc,icon:()=>'',tile:()=>'',sym:()=>'',engineName:String,effortLabel:String,modeLabel:String,tokens:String,basename:String,
    model:{settings:{},task:()=>null,modelInfo:()=>null,modelSource:()=>null}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/agent-view.js'),'utf8'),{window:{MH}});
  return MH.msg.agentHtml({id:'m',role:'agent',engine:'pi',status:'completed',text:'unchanged answer',execution},
    {session:{id:'owner',engine:'pi'},ui:{'m:cache-observations':true,'m:cache-diagnostics':true,'m:request-latency:request-one':true}});
}
test('all exact nullable request milestones survive projection without becoming turn TTFT',()=>{
  const fact=project([record({latency:latency()})]).cacheObservations[0];
  assert.deepEqual(fact.latency,latency());assert.equal(fact.latency.turnFirstTextMs,undefined);assert.equal(fact.usage.cacheHitRatio,null);
});
test('known zero and fractional durations stay distinct from missing observations',()=>{
  const fact=project([record({latency:latency({responseHeadersMs:0,firstByteMs:0.125,firstModelEventMs:null,firstModelEventKind:null,firstReasoningMs:null,firstOutputTextMs:null,totalMs:null})})]).cacheObservations[0];
  assert.equal(fact.latency.responseHeadersMs,0);assert.equal(fact.latency.firstByteMs,0.125);assert.equal(fact.latency.firstOutputTextMs,null);assert.equal(fact.latency.totalMs,null);
});
test('compaction and unknown purposes remain request evidence rather than public turn first text',()=>{
  for(const purpose of ['compaction','unknown']) {const fact=project([record({latency:latency({purpose})})]).cacheObservations[0];assert.equal(fact.latency.purpose,purpose);assert.equal(fact.latency.firstPublicTextMs,undefined);}
});
test('legacy first text remains request scoped and never gains synthesized latency',()=>{
  const fact=project([record({usage:{ttft:{clientFirstTextMs:0}}})]).cacheObservations[0];
  assert.equal(fact.usage.ttft.clientFirstTextMs,0);assert.equal(fact.latency,undefined);
});
test('malformed timing and raw fields are excluded without erasing unrelated safe facts',()=>{
  const fact=project([record({latency:latency({purpose:'PRIVATE',firstModelEventKind:'PRIVATE',firstByteMs:Infinity,firstReasoningMs:NaN,responseHeadersMs:-1,rawBody:'PRIVATE'})})]).cacheObservations[0];
  assert.equal(fact.latency.purpose,'unknown');assert.equal(fact.latency.firstModelEventKind,null);
  for(const key of ['firstByteMs','firstReasoningMs','responseHeadersMs'])assert.equal(fact.latency[key],null);
  assert.doesNotMatch(JSON.stringify(fact),/PRIVATE|Infinity|NaN/);
});
test('milestones update one owned request and foreign observations never replace it',()=>{
  const first=record({latency:latency({firstOutputTextMs:null})}),second=record({latency:latency()}),foreign=record({identity:{ownerSessionId:'foreign',turnId:'turn'}});
  const facts=project([first,second,foreign]).cacheObservations;assert.equal(facts.length,1);assert.equal(facts[0].latency.firstOutputTextMs,456);
});
test('chat never renders retained request timings or diagnostics even with every former open flag set',()=>{
  const execution=project([record({latency:latency()})]),before=JSON.stringify(execution),html=render(execution);
  assert.match(html,/unchanged answer/);assert.doesNotMatch(html,/data-request-latency|cache-diagnostics|分段耗时|响应头|HMAC|am-cache/);assert.equal(JSON.stringify(execution),before);
});
