"use strict";
// Context metadata projection only. Synthetic protocol data is not inference.
const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {contextUsageFromEvent,usageFromNative}=require("../lib/turn-view");
const {PiSdkAdapter}=require("../../probes/adapters/pi-sdk");
const scope={engine:"grok",protocol:"acp",nativeId:"native-a",turnId:"turn-a",model:"synthetic-model",project:"C:/synthetic/project",sourceConnectionId:null,sourceConnectionRevision:null,accountConnectionId:"local-native",observedAt:"2026-10-31T00:00:00.000Z"};
const acp=(used=0,size=1000)=>({type:"notification",method:"session/update",params:{sessionId:"native-a",update:{sessionUpdate:"usage_update",used,size}}});

test("ACP context snapshot preserves known zero and does not become billing usage",()=>{
 const event=acp(),context=contextUsageFromEvent(event,scope);
 assert.equal(context.usedTokens,0);assert.equal(context.capacityTokens,1000);assert.equal(context.source,"acp_usage_update");assert.equal(context.estimated,false);assert.equal(context.turnScoped,false);
 assert.equal(context.accountConnectionId,"local-native");assert.equal(context.project,scope.project);assert.equal(usageFromNative(null,[event],scope),null);
});
test("context projection rejects transport foreign sessions conflicting turns and malformed counters",()=>{
 for(const event of [{...acp(),type:"rpc_in"},{...acp(),params:{...acp().params,sessionId:"other"}},{...acp(),params:{...acp().params,threadId:"other"}},{...acp(),params:{...acp().params,turnId:"other"}},acp(-1),acp(1.2),acp("1"),acp(Number.MAX_SAFE_INTEGER+1),acp(1,-10)])assert.equal(contextUsageFromEvent(event,scope),null);
 assert.equal(contextUsageFromEvent(acp(),{...scope,nativeId:null}),null);
 assert.equal(contextUsageFromEvent(acp(),{...scope,observedAt:"not-a-date"}),null);
 assert.equal(contextUsageFromEvent(acp(null,0),scope).capacityTokens,null);
});
test("Codex uses last-call totalTokens for occupancy (never cumulative total) and falls back to capacity-only when last is absent",()=>{
 const event={type:"notification",method:"thread/tokenUsage/updated",params:{threadId:"native-a",turnId:"turn-a",tokenUsage:{modelContextWindow:200000,last:{inputTokens:100,outputTokens:20,totalTokens:120},total:{inputTokens:900000,totalTokens:999999}}}};
 const context=contextUsageFromEvent(event,{...scope,engine:"codex",protocol:"codex"});
 assert.equal(context.capacityTokens,200000);assert.equal(context.usedTokens,120);assert.equal(context.source,"codex_last_usage");
 const capOnly={type:"notification",method:"thread/tokenUsage/updated",params:{threadId:"native-a",turnId:"turn-a",tokenUsage:{modelContextWindow:200000,total:{inputTokens:900000,totalTokens:999999}}}};
 const capCtx=contextUsageFromEvent(capOnly,{...scope,engine:"codex",protocol:"codex"});
 assert.equal(capCtx.capacityTokens,200000);assert.equal(capCtx.usedTokens,null);assert.equal(capCtx.source,"codex_context_capacity");
 assert.equal(contextUsageFromEvent({...event,params:{...event.params,tokenId:undefined,turnId:undefined}},{...scope,engine:"codex",protocol:"codex"}),null);
});
test("Pi estimate keeps configured capacity distinct from provider verification and supports compaction unknown",()=>{
 const event={type:"notification",method:"pi/event",params:{sessionId:"native-a",turnId:"turn-a",normalized:{kind:"context_usage",usedTokens:0,capacityTokens:32768,capacitySource:"mh_fallback",providerCapacityTokens:null}}};
 const binding={...scope,engine:"pi",protocol:"pi-sdk",sourceConnectionId:"source-a",sourceConnectionRevision:7,accountConnectionId:null};
 let context=contextUsageFromEvent(event,binding);assert.equal(context.usedTokens,0);assert.equal(context.estimated,true);assert.equal(context.capacitySource,"mh_fallback");assert.equal(context.capacityVerified,false);assert.equal(context.providerCapacityTokens,null);assert.equal(context.sourceConnectionRevision,7);
 event.params.normalized.usedTokens=null;context=contextUsageFromEvent(event,binding);assert.equal(context.usedTokens,null);assert.equal(context.capacityTokens,32768);
 assert.equal(contextUsageFromEvent({...event,params:{...event.params,turnId:"foreign"}},binding),null);
});

function piDetailsEvent() {
 return {type:"notification",method:"pi/event",params:{sessionId:"native-a",turnId:"turn-a",normalized:{kind:"context_usage",usedTokens:10000,capacityTokens:100000,
  components:{basis:"pi_sdk_projection",estimated:true,complete:false,method:"usage_anchor_scaled",categories:{
   messages:{tokens:6000,status:"estimated"},systemTools:{tokens:3000,status:"estimated"},systemPrompt:{tokens:1000,status:"estimated"},
   skills:{tokens:null,status:"unsupported"},memoryFiles:{tokens:null,status:"not_loaded"},unclassified:{tokens:0,status:"reported"}}},
  budget:{source:"pi_sdk_settings",autoCompactEnabled:true,configuredReserveTokens:20000,availableReserveTokens:1,freeTokens:1,triggerTokens:1},
  privateText:"must not be retained"}}};
}
const piScope={...scope,engine:"pi",protocol:"pi-sdk"};
test("Pi classification survives turn projection and budget is recomputed from the measured occupancy",()=>{
 const event=piDetailsEvent(),context=contextUsageFromEvent(event,piScope);
 assert.equal(context.components.method,"usage_anchor_scaled");assert.equal(context.components.complete,false);
 assert.deepEqual(context.components.categories,event.params.normalized.components.categories);
 assert.deepEqual(context.budget,{source:"pi_sdk_settings",autoCompactEnabled:true,configuredReserveTokens:20000,availableReserveTokens:20000,freeTokens:70000,triggerTokens:80000});
 assert.equal(JSON.stringify(context).includes("must not be retained"),false);
 assert.equal(usageFromNative(null,[event],piScope),null,"classification is not billable usage");
});
test("Pi category totals, statuses and provenance cannot smuggle invalid classifications",()=>{
 for(const change of [
  c=>{c.categories.messages.tokens=5999;},c=>{c.categories.systemTools.tokens=-1;},c=>{c.categories.systemPrompt.tokens="1000";},
  c=>{c.categories.messages.status="reported";},c=>{c.estimated=false;},c=>{c.basis="foreign_projection";},c=>{c.method="made_up";}
 ]){
  const event=piDetailsEvent();change(event.params.normalized.components);
  const context=contextUsageFromEvent(event,piScope);
  assert.equal(context.usedTokens,10000);assert.equal(context.components.method,"unavailable");
  assert.equal(context.components.categories.unclassified.tokens,10000);assert.equal(context.components.categories.messages.tokens,null);
 }
 const event=piDetailsEvent();event.params.sessionId="foreign";assert.equal(contextUsageFromEvent(event,piScope),null);
 const native=acp(10000,100000);native.params.update.components=piDetailsEvent().params.normalized.components;
 assert.equal(contextUsageFromEvent(native,scope).components,undefined,"native engine cannot donate Pi-only components");
});
test("Pi unavailable or over-capacity samples retain honest counts and never create negative free space",()=>{
 const unavailable=piDetailsEvent();unavailable.params.normalized.unavailable=true;
 const unknown=contextUsageFromEvent(unavailable,piScope);assert.equal(unknown.usedTokens,null);assert.equal(unknown.components.method,"unavailable");
 assert.equal(unknown.budget.availableReserveTokens,null);assert.equal(unknown.budget.freeTokens,null);
 const excess=piDetailsEvent();excess.params.normalized.capacityTokens=9000;
 const over=contextUsageFromEvent(excess,piScope);assert.equal(over.usedTokens,10000);assert.equal(over.budget.availableReserveTokens,0);assert.equal(over.budget.freeTokens,0);
 const disabled=piDetailsEvent();disabled.params.normalized.budget.autoCompactEnabled=false;
 const off=contextUsageFromEvent(disabled,piScope);assert.equal(off.budget.availableReserveTokens,0);assert.equal(off.budget.freeTokens,90000);assert.equal(off.budget.triggerTokens,null);
});
test("adapter emits the existing in-memory SDK context estimate and clears it on compaction",()=>{
 const events=[],adapter=new PiSdkAdapter({onEvent:e=>events.push(e)});adapter.sessionId="native-a";adapter.turnId="turn-a";adapter.reasoning={match:"inferred"};let tokens=0;
 adapter.session={getContextUsage:()=>({tokens,contextWindow:32768,percent:99})};adapter._emitContext();let projected=events.at(-1).params.normalized;assert.equal(projected.usedTokens,0);assert.equal(projected.capacitySource,"mh_fallback");assert.equal(projected.capacityTokens,32768);assert.equal(projected.percent,undefined);
 tokens=200;adapter._sdkEvent({type:"compaction_start",reason:"threshold"});assert.equal(events.at(-1).params.normalized.usedTokens,null);
 tokens=null;adapter._sdkEvent({type:"compaction_end",reason:"threshold",aborted:false});assert.equal(events.at(-1).params.normalized.usedTokens,null);
 adapter.options.piContextSnapshot={effective:{capacitySource:"user_override"}};adapter._emitContext();assert.equal(events.at(-1).params.normalized.capacitySource,"user_override");
 tokens=500;adapter._emitContext();assert.equal(events.at(-1).params.normalized.usedTokens,500);
 adapter.model={contextWindow:32768};adapter.session.getContextUsage=()=>{throw Error("synthetic unsupported context");};
 assert.doesNotThrow(()=>adapter._sdkEvent({type:"compaction_start",reason:"threshold"}));
 assert.equal(events.at(-1).params.normalized.usedTokens,null);assert.equal(events.at(-1).params.normalized.unavailable,true);assert.equal(events.at(-1).params.normalized.capacityTokens,32768);
 delete adapter.session.getContextUsage;adapter._emitContext();assert.equal(events.at(-1).params.normalized.usedTokens,null);assert.equal(events.at(-1).params.normalized.unavailable,true);
});
test("Pi reasoning is an output subset and uncached input is labelled without double counting",()=>{
 const adapter=new PiSdkAdapter();adapter.sessionId="native-a";adapter.turnId="turn-a";
 adapter._sdkEvent({type:"message_end",message:{role:"assistant",usage:{input:10,output:20,totalTokens:60,cacheRead:30,cacheWrite:0,reasoning:7}}});
 const result=usageFromNative(null,adapter.events,{...scope,engine:"pi",protocol:"pi-sdk"});assert.equal(result.inputTokens,10);assert.equal(result.outputTokens,20);assert.equal(result.totalTokens,60);assert.equal(result.cachedInputTokens,30);assert.equal(result.reasoningOutputTokens,7);assert.equal(result.inputIncludesCached,false);
});
test("real SDK compaction event names account supplied summary usage once and flag absent summaries incomplete",()=>{
 const adapter=new PiSdkAdapter();adapter.sessionId="native-a";adapter.turnId="turn-a";
 const regular={input:10,output:20,cacheRead:30,cacheWrite:0,totalTokens:60,reasoning:7},summary={input:5,output:10,cacheRead:15,cacheWrite:0,totalTokens:30,reasoning:2};
 adapter._sdkEvent({type:"message_end",message:{role:"assistant",usage:regular}});
 adapter._sdkEvent({type:"compaction_start",reason:"threshold"});adapter._sdkEvent({type:"compaction_end",reason:"threshold",result:{usage:summary},aborted:false});
 let usage=usageFromNative(null,adapter.events,{...scope,engine:"pi",protocol:"pi-sdk"});assert.equal(usage.totalTokens,90);assert.equal(usage.outputTokens,30);assert.equal(usage.reasoningOutputTokens,9);assert.equal(usage.usageComplete,true);assert.equal(usage.compactionUsageIncluded,true);
 adapter._sdkEvent({type:"compaction_end",result:{usage:summary}});usage=usageFromNative(null,adapter.events,{...scope,engine:"pi",protocol:"pi-sdk"});assert.equal(usage.totalTokens,90);
 adapter._sdkEvent({type:"compaction_start",reason:"overflow"});adapter._sdkEvent({type:"compaction_end",reason:"overflow",aborted:true});
 usage=usageFromNative(null,adapter.events,{...scope,engine:"pi",protocol:"pi-sdk"});assert.equal(usage.totalTokens,90);assert.equal(usage.usageComplete,false);assert.equal(usage.compactionUsageIncluded,false);
});
test("real Relay event projection owns adapter/native binding and publishes context without a model call",async t=>{
 const {createRelay}=require("../lib/relay"),{migrateSession}=require("../lib/store");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"mh-context-events-"));let engines=0;
 const relay=createRelay({dataDir:path.join(root,"data"),noModelCalls:true,resolveEngines:()=>[],integrationEnv:{},skillRoots:[],mcpSources:[],nativeHistory:{roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]},home:path.join(root,"home")},createPi:()=>{engines++;throw Error("NO_MODELS");},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false}});
 t.after(async()=>{relay.jobs.clear();await relay.close();const target=fs.realpathSync(root),base=fs.realpathSync(os.tmpdir());assert.ok(path.relative(base,target).startsWith("mh-context-events-"));fs.rmSync(target,{recursive:true});});
 const session=migrateSession({id:"synthetic",project:root,engine:"grok",messages:[{id:"agent-a",role:"agent",engine:"grok",status:"streaming",text:"",tools:[],approvals:[]}]});relay.store.state.sessions[session.id]=session;
 const adapter={currentModel:"resolved-model"},job={sessionId:session.id,adapter,engine:"grok",protocol:"acp",nativeId:"native-a",turnId:"turn-a",agentMsgId:"agent-a",consumeEvents:true,events:[],project:root,model:null,sourceConnectionId:null,sourceConnectionRevision:null,accountConnectionId:"local-native"};relay.jobs.set(session.id,job);
 relay._onAdapterEvent(session.id,acp(200,1000),{},"grok");assert.equal(session.messages[0].contextUsage,undefined);
 relay._onAdapterEvent(session.id,acp(200,1000),adapter,"claude");assert.equal(session.messages[0].contextUsage,undefined);
 relay._onAdapterEvent(session.id,acp(200,1000),adapter,"grok");const first=session.messages[0].contextUsage;assert.equal(first.usedTokens,200);assert.equal(first.nativeSessionId,"native-a");assert.equal(first.model,"resolved-model");
 relay._onAdapterEvent(session.id,{...acp(999,1000),params:{...acp().params,sessionId:"other"}},adapter,"grok");assert.equal(session.messages[0].contextUsage,first);
 adapter.currentModel=null;job.model="requested-A";relay._onAdapterEvent(session.id,acp(300,1000),adapter,"grok");const unconfirmed=session.messages[0].contextUsage;assert.equal(unconfirmed.model,null);assert.notEqual(unconfirmed.model,"requested-A");
 job.consumeEvents=false;relay._onAdapterEvent(session.id,acp(500,1000),adapter,"grok");assert.equal(session.messages[0].contextUsage,unconfirmed);assert.equal(engines,0);
});
test("native context measured for reported A is not attached to requested A after final model B confirmation",async t=>{
 const {createRelay}=require("../lib/relay"),root=fs.mkdtempSync(path.join(os.tmpdir(),"mh-context-model-binding-"));
 const relay=createRelay({dataDir:path.join(root,"data"),noModelCalls:false,resolveEngines:()=>[],integrationEnv:{},skillRoots:[],mcpSources:[],nativeHistory:{roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]},home:path.join(root,"home")},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},createGrok:options=>{
  const adapter={currentModel:"reported-A",client:{closed:false},async start(){},async initialize(){},async sessionNew(){return{sessionId:"native-model",currentModel:"reported-A"};},async setModel(){return{currentModel:"reported-A"};},async sessionPrompt(){options.onEvent({type:"notification",method:"session/update",params:{sessionId:"native-model",update:{sessionUpdate:"usage_update",used:200,size:1000}}});adapter.currentModel="reported-B";return{sessionId:"native-model",status:"completed",text:"synthetic metadata fixture",currentModel:"reported-B"};},async close(){adapter.client.closed=true;}};return adapter;
 }});
 t.after(async()=>{await relay.close();const target=fs.realpathSync(root),base=fs.realpathSync(os.tmpdir());assert.ok(path.relative(base,target).startsWith("mh-context-model-binding-"));fs.rmSync(target,{recursive:true});});
 const session=relay.createSession({engine:"grok",project:root,model:"requested-A"});await relay.send(session.id,"synthetic metadata fixture");const message=session.messages.at(-1);
 assert.equal(message.status,"completed",message.error);assert.equal(message.confirmedModel,"reported-B");assert.equal(message.contextUsage.model,null);assert.equal(message.contextUsage.usedTokens,null);assert.equal(message.contextUsage.capacityTokens,null);assert.equal(message.contextUsage.unavailable,true);assert.equal(message.contextUsage.bindingConflict,true);
});
test("Relay reuses identical Pi context snapshots and retires runtime for a newly frozen policy",async t=>{
 const {createRelay}=require("../lib/relay"),{PI_CONTEXT_SNAPSHOT,resolvePiContext}=require("../lib/pi-context-policy");
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"mh-context-policy-wire-")),source={id:"synthetic-source",revision:1,api:"openai-completions",baseUrl:"https://context-policy.test/v1",models:[{id:"synthetic-model"}],apiKey:"synthetic-only"},created=[];
 const modelSources={get:()=>({...source,apiKey:undefined}),resolve:async()=>({...source}),getModels:async()=>source.models,list:async()=>[]};
 const relay=createRelay({dataDir:path.join(root,"data"),noModelCalls:false,modelSources,resolveEngines:()=>[],integrationEnv:{},skillRoots:[],mcpSources:[],nativeHistory:{roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]},home:path.join(root,"home")},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},createPi:options=>{
  const adapter={currentModel:"synthetic-model",client:{closed:false},async start(){},async initialize(){},async sessionNew(){return{sessionId:"native-policy"};},async sessionLoad(){return{sessionId:"native-policy"};},async sessionPrompt(){options.onEvent({type:"notification",method:"pi/event",params:{sessionId:"native-policy",turnId:"synthetic-turn",normalized:{kind:"turn_started"}}});return{status:"completed",text:"synthetic metadata fixture",currentModel:"synthetic-model"};},async close(){adapter.client.closed=true;}};
  created.push({options,adapter});return adapter;
 }});
 t.after(async()=>{await relay.close();const target=fs.realpathSync(root),base=fs.realpathSync(os.tmpdir());assert.ok(path.relative(base,target).startsWith("mh-context-policy-wire-"));fs.rmSync(target,{recursive:true});});
 const session=relay.createSession({engine:"pi",project:root,sourceConnectionId:source.id,model:"synthetic-model"}),frozen=resolvePiContext(source.models[0],source.api,{},source);
 await relay.send(session.id,"synthetic one",{[PI_CONTEXT_SNAPSHOT]:frozen});assert.equal(created.length,1);assert.deepEqual(created[0].options.piContextSnapshot,frozen);
 relay.store.state.settings.piContextPolicy={contextWindow:65536,autoCompactTokens:48000,autoCompactEnabled:true};
 await relay.send(session.id,"synthetic frozen",{[PI_CONTEXT_SNAPSHOT]:frozen});assert.equal(created.length,1);assert.equal(session.messages.at(-1).piContextSnapshot.effective.contextWindow,32768);
 await relay.send(session.id,"synthetic existing session");assert.equal(created.length,1,"global settings do not overwrite the session's frozen configuration");
 const ratio=resolvePiContext(source.models[0],source.api,{contextWindow:65536,autoCompactRatio:0.75,keepRecentTokens:12000},source);
 await relay.send(session.id,"synthetic trusted ratio policy",{[PI_CONTEXT_SNAPSHOT]:ratio});assert.equal(created.length,2);assert.equal(created[0].adapter.client.closed,true);
 assert.equal(created[1].options.piContextSnapshot.effective.contextWindow,65536);assert.equal(created[1].options.piContextSnapshot.effective.compaction.triggerTokens,49152);
 assert.equal(created[1].options.piContextSnapshot.effective.compaction.keepRecentTokens,12000);
 await relay.send(session.id,"synthetic same ratio policy",{[PI_CONTEXT_SNAPSHOT]:ratio});assert.equal(created.length,2);
 const retention=resolvePiContext(source.models[0],source.api,{contextWindow:65536,autoCompactRatio:0.75,keepRecentTokens:15000},source);
 await relay.send(session.id,"synthetic changed retention",{[PI_CONTEXT_SNAPSHOT]:retention});assert.equal(created.length,3);assert.equal(created[1].adapter.client.closed,true);
 assert.equal(created[2].options.piContextSnapshot.effective.compaction.keepRecentTokens,15000);
 const mismatched=JSON.parse(JSON.stringify(frozen));mismatched.binding.sourceConnectionRevision=2;
 await assert.rejects(relay.send(session.id,"must reject",{[PI_CONTEXT_SNAPSHOT]:mismatched}),{statusCode:409});assert.equal(created.length,3);
});

test("queued Pi ratio and retained tail remain frozen through settings changes and exact resume",t=>{
 const {emptyState}=require("../lib/store"),{createTaskScheduler}=require("../lib/tasks");
 const state=emptyState(),source={id:"synthetic-ratio-queue",revision:1,api:"openai-completions",models:[{id:"synthetic-model"}]};
 state.sessions.s={id:"s",engine:"pi",project:path.resolve(os.tmpdir(),"synthetic-ratio-queue-project"),sourceConnectionId:source.id,sourceConnectionRevision:1,model:"synthetic-model",messages:[],draftAttachments:[]};
 state.settings.piContextPolicy={contextWindow:200000,autoCompactRatio:0.8,keepRecentTokens:30000};
 const relay={store:{state,save(){}},jobs:new Map(),getSession:id=>state.sessions[id],modelSources:{get:()=>source},canRunTask:()=>false,send(){throw Error("NO_ENGINE");}};
 const scheduler=createTaskScheduler(relay);t.after(()=>scheduler.close());
 const first=scheduler.enqueue({sessionId:"s",text:"synthetic ratio queue"}),frozen=structuredClone(first.input.piContextSnapshot);
 assert.equal(frozen.policy.autoCompactRatio,0.8);assert.equal(frozen.effective.compaction.triggerTokens,160000);assert.equal(frozen.effective.compaction.keepRecentTokens,30000);
 state.settings.piContextPolicy={contextWindow:200000,autoCompactRatio:0.7,keepRecentTokens:15000};
 assert.deepEqual(scheduler.get(first.id).input.piContextSnapshot,frozen);
 Object.assign(state.tasks[first.id],{status:"cancelled",startedAt:"2026-11-08T00:00:00.000Z",nativeId:"synthetic-ratio-native",executionEnded:true});
 state.sessions.s.nativeIds={pi:"synthetic-ratio-native"};
 const resumed=scheduler.resume(first.id,{text:"synthetic exact resume"});assert.deepEqual(resumed.input.piContextSnapshot,frozen);
 assert.equal(resumed.input.piContextPolicy.autoCompactRatio,0.8);assert.equal(resumed.input.piContextPolicy.keepRecentTokens,30000);
 const next=scheduler.enqueue({sessionId:"s",text:"synthetic existing session"});assert.deepEqual(next.input.piContextSnapshot,frozen);
 state.sessions.new_session={...state.sessions.s,id:"new_session",messages:[],nativeIds:{}};delete state.sessions.new_session.piContextSnapshot;
 const fresh=scheduler.enqueue({sessionId:"new_session",text:"synthetic fresh session"});
 assert.equal(fresh.input.piContextSnapshot.policy.autoCompactRatio,0.7);assert.equal(fresh.input.piContextSnapshot.effective.compaction.triggerTokens,140000);assert.equal(fresh.input.piContextSnapshot.effective.compaction.keepRecentTokens,15000);
});
