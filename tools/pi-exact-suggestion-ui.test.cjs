'use strict';
// Real settings renderer/planner, synthetic public metadata only. No CLI/API/Key access.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const code=fs.readFileSync(path.join(__dirname,'../v05/js/view-settings.js'),'utf8');
const plain=v=>JSON.parse(JSON.stringify(v));
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function fixture(){
 const modelId='claude-opus-5-5';
 const source={id:'synthetic',revision:1,name:'Synthetic CPA',api:'openai-completions',models:[{id:modelId}]};
 const profiles=[{id:'prefix',modelId:'claude-opus-5',name:'Older prefix',api:'anthropic-messages',adapterSupported:true,levels:['low','high'],defaultEffort:'low'},
 {id:'exact',modelId,name:'Exact model reference',api:'anthropic-messages',adapterSupported:true,levels:['low','high'],defaultEffort:'high'}];
 const catalog={status:'ready',models:[{id:modelId,reasoning:{mode:'auto',match:'unknown',active:true,requiresSave:false,candidates:['prefix','exact']}}]};
 const M={settings:{},modelSourcesLoaded:true,modelSources:[source],reasoningProfiles:profiles,modelCatalog:()=>catalog,modelSource:()=>source};
 const MH={model:M,actions:{},views:{},esc,on(){},toast(){},icon:()=>'',tile:()=>'',engineName:s=>s,effortLabel:s=>s,api:{}};
 const env={window:{MH},console,setTimeout:()=>0,clearTimeout(){},requestAnimationFrame:()=>0,cancelAnimationFrame(){},document:{documentElement:{dataset:{}}}};
 vm.runInNewContext(code.replace(/\}\)\(\);\s*$/,'window.helpers={piReasoningGroups,piBulkReasoningPlan};})();'),env);
 return{source,profiles,catalog,M,MH,h:env.window.helpers};
}
test('row reference prioritizes exact real model ID over the older prefix candidate',()=>{
 const f=fixture(),html=f.h.piReasoningGroups().map(g=>g.html).join('');
 assert.match(html,/data-profile="exact"/);assert.doesNotMatch(html,/data-profile="prefix"/);
 assert.match(html,/建议参考 Exact model reference/);assert.doesNotMatch(html,/建议参考 Older prefix/);
});
test('exact cross-API reference is eligible only after explicit current protocol confirmation',()=>{
 const f=fixture();assert.equal(f.h.piBulkReasoningPlan(f.source).changes.length,0);
 const plan=f.h.piBulkReasoningPlan(f.source,{manualReferences:true,thinkingFormat:'openai',supportsReasoningEffort:'true'});
 assert.deepEqual(plain(plan.changes),[{modelId:'claude-opus-5-5',reasoning:{mode:'manual',profileId:'exact',api:'openai-completions',levels:['low','high'],defaultEffort:'high',protocol:{thinkingFormat:'openai',supportsReasoningEffort:true}}}]);
});
test('genuine multiple exact references stay ambiguous even when only one API is compatible',()=>{
 const f=fixture();f.profiles.push({...f.profiles[1],id:'other-exact',api:'openai-completions'});f.catalog.models[0].reasoning.candidates.push('other-exact');
 const plan=f.h.piBulkReasoningPlan(f.source,{manualReferences:true,thinkingFormat:'openai',supportsReasoningEffort:'true'});
 assert.equal(plan.changes.length,0);assert.match(plan.skips[0].reason,/多个候选/);
});
test('without an exact real ID all candidate ambiguity is retained rather than picking a compatible first match',()=>{
 const f=fixture();f.profiles[1].modelId='another-alias';f.profiles[1].api='openai-completions';
 const plan=f.h.piBulkReasoningPlan(f.source,{manualReferences:true,thinkingFormat:'openai',supportsReasoningEffort:'true'});
 assert.equal(plan.changes.length,0);assert.match(plan.skips[0].reason,/多个候选/);
});
test('explicit profile selection and existing manual or disabled settings remain unchanged',()=>{
 const f=fixture();f.catalog.models[0].reasoning.profileId='prefix';
 const values={manualReferences:true,thinkingFormat:'openai',supportsReasoningEffort:'true'};
 assert.equal(f.h.piBulkReasoningPlan(f.source,values).changes[0].reasoning.profileId,'prefix');
 for(const mode of ['manual','disabled']){f.source.models[0].reasoning={mode};assert.equal(f.h.piBulkReasoningPlan(f.source,values).changes.length,0);}
});
