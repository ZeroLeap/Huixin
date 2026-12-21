"use strict";
const {test}=require("node:test"), assert=require("node:assert/strict");
const {executionFromEvents}=require("../lib/turn-view");
const scope={sessionId:"latency-native",turnId:"latency-turn",ownerSessionId:"latency-owner"};
function observation() {
 return {version:1,requestId:"latency-request",sequence:1,identity:{ownerSessionId:scope.ownerSessionId,turnId:scope.turnId,
  sourceId:"latency-source",revision:1,api:"openai-completions",model:"synthetic-latency"},
  bodyState:"reading",usage:{ttft:{clientFirstTextMs:35.5}},
  latency:{version:1,basis:"actual_fetch",purpose:"model_turn",requestPreparationMs:2.25,responseHeadersMs:10,firstByteMs:12,
   firstModelEventMs:20,firstModelEventKind:"reasoning",firstReasoningMs:20,firstToolCallMs:null,firstOutputTextMs:35.5,totalMs:null}};
}
const event=value=>({type:"notification",method:"pi/event",params:{sessionId:scope.sessionId,turnId:scope.turnId,
 normalized:{kind:"request_observation",observation:value}}});
const project=values=>executionFromEvents("pi",values.map(event),scope,"pi-sdk");

test("request latency remains per-request, distinguishes reasoning from text and never invents turn TTFT or cache benefit",()=>{
 const row=project([observation()]).cacheObservations[0];
 assert.deepEqual(row.latency,observation().latency);
 assert.equal(row.usage.ttft.clientFirstTextMs,35.5);
 assert.equal(row.usage.cacheHitRatio,null);
 assert.equal(row.latency.firstPublicTextMs,undefined);
 assert.equal(row.latency.turnFirstTextMs,undefined);
 const compact=observation();compact.latency.purpose="compaction";
 assert.equal(project([compact]).cacheObservations[0].latency.purpose,"compaction");
});

test("latency projection accepts only finite nonnegative numeric facts and fixed enums, never raw transport data",()=>{
 const value=observation(), marker="PRIVATE_LATENCY_RAW_MARKER";
 Object.assign(value.latency,{purpose:marker,firstModelEventKind:marker,requestPreparationMs:NaN,responseHeadersMs:-1,
  firstByteMs:Infinity,firstReasoningMs:marker,firstToolCallMs:{raw:marker},totalMs:Number.MAX_VALUE,
  firstOutputTextMs:0,rawBody:marker,headers:{authorization:marker},firstPublicTextMs:marker});
 const row=project([value]).cacheObservations[0];
 assert.equal(row.latency.purpose,"unknown");assert.equal(row.latency.firstModelEventKind,null);
 for(const key of ["requestPreparationMs","responseHeadersMs","firstByteMs","firstReasoningMs","firstToolCallMs","totalMs"])assert.equal(row.latency[key],null,key);
 assert.equal(row.latency.firstOutputTextMs,0);
 assert.equal(JSON.stringify(row).includes(marker),false);
});

test("legacy and unrecognized latency schemas remain unknown rather than deriving timing from totals",()=>{
 for(const replacement of [undefined,{version:2,basis:"actual_fetch",firstOutputTextMs:0},{version:1,basis:"server_decode",firstOutputTextMs:0}]) {
  const value=observation();value.latency=replacement;
  const row=project([value]).cacheObservations[0];
  assert.equal(row.latency,undefined);assert.equal(row.usage.ttft.clientFirstTextMs,35.5);
 }
});

test("first-response milestone upserts one owned request without borrowing another owner or inventing completion",()=>{
 const a=observation(),b=observation();a.latency.firstOutputTextMs=null;a.usage.ttft.clientFirstTextMs=null;
 const foreign=observation();foreign.identity.ownerSessionId="foreign-owner";
 const rows=project([a,b,foreign]).cacheObservations;
 assert.equal(rows.length,1);assert.equal(rows[0].latency.firstOutputTextMs,35.5);
 assert.equal(rows[0].usage.complete,false);assert.equal(rows[0].usage.cacheHitRatio,null);
});

