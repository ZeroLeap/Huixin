"use strict";
// Real pinned SDK serialization against an injected synthetic HTTP stream.
// No external provider, no real credential, no ambient auth/resource discovery.
const {test}=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs/promises"),os=require("node:os"),path=require("node:path");
const {PiSdkAdapter,detectPiRuntime}=require("../adapters/pi-sdk");
const {resolvePiContext}=require("../../app/lib/pi-context-policy");
const runtimePath=path.resolve(__dirname,"../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const installed=detectPiRuntime(runtimePath).compatible;
if(process.env.MH_REQUIRE_PI_SDK === "1") assert.equal(installed,true,"CI requires pinned Pi SDK 1.4.0 installed");
const IMAGE={type:"image",mimeType:"image/png",data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=="};
function sse(api, model, text = "synthetic complete", truncated = false) {
  let rows;
  if (api === "openai-completions") rows = [
    { id: "wire", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { id: "wire", choices: [{ index: 0, delta: {}, finish_reason: truncated ? "length" : "stop" }] },
  ];
  if (api === "openai-responses") {
    const item = { id: "msg_wire", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    rows = [
      { type: "response.created", response: { id: "resp_wire", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: text },
      { type: "response.output_item.done", output_index: 0, item },
      { type: truncated ? "response.incomplete" : "response.completed", response: { id: "resp_wire", status: truncated ? "incomplete" : "completed", output: [item],
        ...(truncated ? { incomplete_details: { reason: "max_output_tokens" } } : {}), usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
  }
  if (api === "anthropic-messages") rows = [
    { type: "message_start", message: { id: "msg_wire", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: truncated ? "max_tokens" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  return new Response(rows.map(row => `${api === "openai-completions" ? "" : "event: " + row.type + "\n"}data: ${JSON.stringify(row)}\n\n`).join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : ""),
    { headers: { "content-type": "text/event-stream" } });
}

for(const api of ["openai-completions","openai-responses","anthropic-messages"]) for(const known of [false,true]) test(`pinned SDK ${api} serializes actual image bytes (${known?"declared":"unknown"} capability)`,{skip:!installed},async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"mh-permission-wire-")),project=path.join(root,"project"),sessions=path.join(root,"sessions");await fs.mkdir(project);await fs.mkdir(sessions);
 const model={id:"synthetic-vision-model",reasoning:{mode:"disabled"},outputBudget:{mode:"explicit",maxTokens:4096},...(known?{input:["text","image"]}:{})};
 const source={id:"synthetic",revision:1,api,baseUrl:"https://synthetic.invalid/v1",apiKey:"synthetic-key",models:[model]};
 const payloads=[];const adapter=new PiSdkAdapter({cwd:project,projectRoot:project,sessionRoot:sessions,runtimePath,modelSource:source,model:model.id,executionMode:"project",
 piContextSnapshot:resolvePiContext(model,api,null,source),recoveryTransport:{fetch:async(_url,init)=>{payloads.push(JSON.parse(init.body));return sse(api,model.id);}}});
 t.after(async()=>{await adapter.close();await fs.rm(root,{recursive:true,force:true});});
 await adapter.start();const {sessionId}=await adapter.sessionNew();adapter.setExecutionMode({executionMode:"full"});
 const result=await adapter.sessionPrompt({sessionId,text:"synthetic image request",images:[IMAGE]});assert.equal(result.status,"completed");assert.equal(payloads.length,1);
 const body=JSON.stringify(payloads[0]);assert.ok(body.includes(IMAGE.data),"image was not silently stripped by serializer");
 assert.ok(body.includes("image/png"));assert.ok(body.includes("mh_run_command"));
 assert.equal(adapter.sessionId,sessionId);assert.equal(adapter.executionPolicy().mode,"full");
 adapter.setExecutionMode({executionMode:"project"});assert.equal(adapter.sessionId,sessionId);
});
