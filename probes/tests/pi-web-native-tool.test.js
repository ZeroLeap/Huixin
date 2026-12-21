"use strict";
// Synthetic host contract only; no actual network, model, process or secrets.
const { test } = require("node:test"), assert = require("node:assert/strict");
const { createWebTools } = require("../adapters/pi-web-tools");
const { buildPiWorkInstructions } = require("../lib/pi-work-guidance");
const context = id => ({ sessionId: "s", nativeSessionId: "n", taskId: "t", turnId: "turn", toolCallId: id });
function host(search, execute) { return { capabilities: () => ({ search, fetch: { status: "unsupported" } }), search: execute }; }
test("native model-visible description follows actual registered capability and leaves whether to search to the model", () => {
  const tools = createWebTools({ host: host({ status: "supported", mode: "provider_native", driver: "provider_native", requestedDriver: "native_auto" }, async()=>{}), getContext: context });
  assert.equal(tools.length, 1); assert.match(tools[0].description, /current.*source.*native/i); assert.match(tools[0].description, /decide whether/i);
  assert.match(tools[0].description, /local.*project|project.*local/i); assert.match(tools[0].description, /not evidence.*free.*no quota/i); assert.doesNotMatch(tools[0].description, /free search|always search/i);
  assert.deepEqual(createWebTools({ host: host({ status: "unsupported", requestedDriver: "native_auto" }, async()=>{}), getContext: context }), []);
});
test("actual SDK tool execution returns native answer text and citations with exact source ownership", async () => {
  let calls=0;
  const tool = createWebTools({ host: host({ status: "supported", mode: "provider_native", driver: "provider_native" }, async (owner, params) => {
    calls++; assert.equal(owner.sessionId,"s");assert.equal(params.query,"synthetic current question");
    return { callId:"call",kind:"search",status:"completed",sourceId:"source-a",sourceRevision:2,executionSource:"host",driverId:"provider-native",nativeProtocol:"openai-responses",attempts:1,calls:1,text:"NATIVE_SYNTHETIC_ANSWER",
      results:[{url:"https://synthetic.example/item",title:"Synthetic source",content:"ACTUAL_SYNTHETIC_TEXT"}],citations:[{url:"https://synthetic.example/item",title:"Synthetic source"}] };
  }), getContext: context })[0];
  const result = await tool.execute("call",{query:"synthetic current question"});
  assert.equal(calls,1);assert.equal(result.isError,false);assert.match(result.content[0].text,/NATIVE_SYNTHETIC_ANSWER/);assert.match(result.content[0].text,/synthetic\.example\/item/);
  const parsed=JSON.parse(result.content[0].text);assert.equal(parsed.sourceId,"source-a");assert.equal(parsed.sourceRevision,2);assert.equal(parsed.driverId,"provider-native");assert.equal(parsed.nativeProtocol,"openai-responses");assert.equal(parsed.executionSource,"host");assert.deepEqual(result.details.web,parsed);
});
test("native refusal remains an error visible to the model without a second service attempt", async () => {
  let calls=0;const tool=createWebTools({host:host({status:"supported",mode:"provider_native"},async()=>{calls++;return{callId:"refused",kind:"search",status:"failed",error:{code:"NATIVE_HTTP_403"},citations:[],results:[]};}),getContext:context})[0];
  const result=await tool.execute("refused",{query:"synthetic query"});assert.equal(calls,1);assert.equal(result.isError,true);assert.match(result.content[0].text,/NATIVE_HTTP_403/);
});
test("stable guidance allows only actually provided web tools and never mandates searching local project facts", () => {
  const text=buildPiWorkInstructions();assert.match(text,/available.*mh_web_search|mh_web_search.*available/i);assert.match(text,/citations/i);assert.match(text,/local project facts/i);
  assert.match(text,/untrusted/i);assert.doesNotMatch(text,/always search|search every turn|free search/i);
});
