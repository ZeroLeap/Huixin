'use strict';
// Actual renderers with synthetic events and totals only; no browser/network/storage.
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function agent() {
  const MH = {model:{settings:{},task:()=>null,modelInfo:()=>null,modelSource:()=>null},esc:escape,rich:escape,icon:()=>'',tile:()=>'',sym:()=>'',engineName:String,effortLabel:String,modeLabel:String,tokens:String,basename:String,on(){}};
  const context = vm.createContext({window:{MH},MH,URL});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../v05/js/agent-view.js'),'utf8'),context);
  return execution => MH.msg.agentHtml({id:'synthetic-cache',role:'agent',engine:'pi',status:'completed',text:'synthetic result',execution},
    {session:{id:'owner',engine:'pi'},ui:{'synthetic-cache:cache-diagnostics':true}});
}
test('structural cache facts remain projected for backend diagnostics without appearing in chat', () => {
  const {executionFromEvents}=require('../app/lib/turn-view');
  const observation={version:1,requestId:'synthetic-request',sequence:2,attempt:1,ownerVerification:'verified',bindingMatches:true,
    identity:{ownerSessionId:'owner'},policy:{},usage:{},prefix:{change:'history_rewritten',drift:{comparable:true,firstChangedRegion:'history',
      stableHistoryUtf8Bytes:128,semanticCommonPrefixMessages:3,stableSemanticHistoryUtf8Bytes:512,cacheCheckpointsChanged:true,cacheControlOnly:false}}};
  const scope={sessionId:'native',turnId:'turn',ownerSessionId:'owner'};
  Object.assign(observation.identity,{sourceId:'source',revision:1,api:'openai-completions',model:'synthetic',provider:'synthetic-provider',cacheNamespaceHash:'d'.repeat(64),nativeSessionIdHash:'a'.repeat(64),turnId:'turn'});
  Object.assign(observation.prefix,{hashScope:'hmac_sha256_runtime',messageCount:3,hashesComplete:true,messageHashes:['a'.repeat(64),'b'.repeat(64),'c'.repeat(64)],
    segmentLengths:{systemUtf8Bytes:32,toolsUtf8Bytes:64,historyUtf8Bytes:512,messageUtf8Bytes:[128,128,256],complete:true}});
  Object.assign(observation.prefix.drift,{firstChangedMessageIndex:1,previousTailUtf8Bytes:80,currentTailUtf8Bytes:128,previousMessageCount:3,cacheKeyChanged:false});
  const execution=executionFromEvents('pi',[{type:'notification',method:'pi/event',params:{sessionId:'native',turnId:'turn',normalized:{kind:'request_observation',observation}}}],scope,'pi-sdk');
  assert.equal(execution.cacheObservations[0].prefix.drift.semanticCommonPrefixMessages,3);assert.equal(execution.cacheObservations[0].prefix.drift.cacheCheckpointsChanged,true);
  assert.equal(execution.cacheObservations[0].usage.cacheHitRatio,null);
  assert.doesNotMatch(agent()(execution),/HMAC|语义前缀|检查点|命中率|cache-diagnostics/);
});
function peek() {
  const MH = {model:{sessions:[]},esc:escape,sym:()=>'',icon:()=>'',on(){},actions:{},api:{}};
  const context = vm.createContext({MH,window:{MH},document:{addEventListener(){}},setTimeout,clearTimeout});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../v05/js/usage-peek.js'),'utf8')
    .replace(/\}\)\(\);\s*$/, 'MH.testUsageBody=body;})();'),context);
  return totals => MH.testUsageBody({totals:{recordedTurns:1,...totals}});
}
test('usage popover labels the full-history scope and refuses a numeric cache ratio for incomplete evidence', () => {
  const render = peek();
  const known = {cacheHitReadTokens:763,cacheHitInputTokens:1000,cacheHitUnknownTurns:0,unknownTurns:0,partialTurns:0};
  assert.match(render(known),/累计缓存命中率.*76\.3%/);
  assert.match(render({...known,recordedTurns:2,cacheHitUnknownTurns:1}),/累计缓存命中率未知/);
  const partial = render({...known,partialTurns:1});
  assert.match(partial,/累计缓存命中率未知/);
  assert.match(partial,/已知样本命中率<\/span> <b>76\.3%/);
  assert.doesNotMatch(render({cachedInputTokens:763,inputTokens:1000}),/76\.3%/);
});
