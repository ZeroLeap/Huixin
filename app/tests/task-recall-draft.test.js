"use strict";
// Actual scheduler with synthetic state/metadata only; no filesystem, provider or process.
const {test}=require("node:test"),assert=require("node:assert/strict");
const {createTaskScheduler}=require("../lib/tasks");
const clone=value=>JSON.parse(JSON.stringify(value));
function fixture(){
 const session={id:"s1",project:"C:/synthetic",engine:"pi",draft:"old",draftAttachments:[],messages:[],rev:1};
 const task={id:"t1",sessionId:"s1",status:"queued",engine:"pi",createdAt:"2026-11-15T00:00:00Z",input:{text:"queued",attachments:["a_image","a_text","a_ref"],references:["a_ref"],skillNames:["skill"],mcpServerNames:["mcp"]}};
 const state={sessions:{s1:session},tasks:{t1:task},settings:{},workflows:{}};
 const files=new Map([
  ["a_image",{id:"a_image",sessionId:"s1",name:"image.png",mime:"image/png",kind:"image",bytes:123}],
  ["a_text",{id:"a_text",sessionId:"s1",name:"notes.txt",mime:"text/plain",kind:"text",bytes:20}],
  ["a_ref",{id:"a_ref",sessionId:"s1",name:"src.js",mime:"text/javascript",kind:"text",bytes:21,sourcePath:"src.js",hash:"b".repeat(64)}]
 ]);
 let writes=0,fail=false,writeFail=false,durable=clone(state),emits=0,stops=0;
 const store={state,save(){writes++;if(fail||writeFail)throw Object.assign(Error("synthetic failure"),{code:"STORE_DURABILITY_FAILED"});durable=clone(state);},assertWritable(){if(fail)throw Object.assign(Error("synthetic failure"),{code:"STORE_DURABILITY_FAILED"});}};
 const relay={store,files,closing:true,jobs:new Map(),saveNow:()=>store.save(),emitGlobal(){emits++;},emitSession(){emits++;},persistenceHealth:()=>({writable:!fail}),assertPersistenceWritable:()=>store.assertWritable(),stop(){stops++;}};
 const scheduler=createTaskScheduler(relay,{now:()=>Date.parse("2026-11-15T01:00:00Z")});
 return{scheduler,session,task,files,writes:()=>writes,durable:()=>durable,emits:()=>emits,stops:()=>stops,setFail:value=>{fail=value;},setWriteFail:value=>{writeFail=value;}};
}
test("recall atomically preserves original image, file, references and selections in the owner draft",()=>{
 const f=fixture(),r=f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"new draft"});
 assert.equal(r.task.status,"cancelled");assert.equal(r.draft.sessionId,"s1");assert.equal(r.draft.text,"queued");
 assert.equal(f.session.draft,"queued\nnew draft");assert.deepEqual(r.draft.attachments.map(a=>a.id),["a_image","a_text","a_ref"]);
 assert.equal(r.draft.attachments[0].kind,"image");assert.equal(r.draft.attachments[2].sourcePath,"src.js");
 assert.deepEqual(r.draft.references,["a_ref"]);assert.deepEqual(r.draft.skillNames,["skill"]);assert.deepEqual(r.draft.mcpServerNames,["mcp"]);
 assert.equal(f.durable().tasks.t1.status,"cancelled");assert.equal(f.durable().sessions.s1.draft,"queued\nnew draft");
 assert.deepEqual(f.durable().sessions.s1.draftAttachments.map(a=>a.id),["a_image","a_text","a_ref"]);
});
test("recall cannot stop a task which began running, or recall another session's content",()=>{
 for(const scenario of ["running","starting","executed-paused","foreign"]){const f=fixture();if(scenario==="running"||scenario==="starting")f.task.status=scenario;if(scenario==="executed-paused"){f.task.status="paused";f.task.startedAt="2026-11-15T00:00:01Z";}
 assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:scenario==="foreign"?"s2":"s1"}),e=>e.statusCode===409);
 assert.equal(f.writes(),0);assert.equal(f.stops(),0);assert.equal(f.session.draft,"old");}
});
test("missing or foreign attachment metadata is rejected before cancellation",()=>{
 for(const scenario of ["missing","foreign"]){const f=fixture();if(scenario==="missing")f.files.delete("a_ref");else f.files.get("a_ref").sessionId="s2";
 assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:"s1"}),e=>e.statusCode===409);assert.equal(f.task.status,"queued");assert.equal(f.writes(),0);assert.equal(f.emits(),0);}
});
test("a failed durable recall keeps the queued task and old draft and never emits success",()=>{
 const f=fixture();f.setFail(true);assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"new draft"}),e=>e.code==="STORE_DURABILITY_FAILED");
 assert.equal(f.task.status,"queued");assert.equal(f.session.draft,"old");assert.deepEqual(f.session.draftAttachments,[]);assert.equal(f.emits(),0);
 assert.equal(f.durable().tasks.t1.status,"queued");f.setFail(false);const r=f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"new draft"});assert.equal(r.task.status,"cancelled");
});
test("a lost response can be retried using the precise recall marker without appending text or cancelling again",()=>{
 const f=fixture();f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"existing"});const writes=f.writes();
 const r=f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"later text"});assert.equal(r.task.status,"cancelled");assert.equal(f.session.draft,"queued\nexisting");assert.equal(f.writes(),writes);
 const other=fixture();other.task.status="cancelled";assert.throws(()=>other.scheduler.recallQueued("t1",{sessionId:"s1"}),e=>e.statusCode===409);
});
test("a real save failure rolls back and a later durable recall clears only its old failure receipt",()=>{
 const f=fixture();f.setWriteFail(true);assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"existing"}),e=>e.code==="STORE_DURABILITY_FAILED");
 assert.equal(f.writes(),1);assert.equal(f.task.status,"queued");assert.equal(f.task.durability.persisted,false);assert.equal(f.session.draft,"old");assert.equal(f.emits(),0);
 f.setWriteFail(false);const r=f.scheduler.recallQueued("t1",{sessionId:"s1",draftText:"existing"});assert.equal(r.task.status,"cancelled");assert.equal(r.task.durability,undefined);
 assert.equal(f.durable().tasks.t1.durability,undefined);assert.equal(f.scheduler.recallQueued("t1",{sessionId:"s1"}).task.durability,undefined);
});
test("recall refuses an oversized merged draft before cancellation, and deduplicates existing uploaded IDs",()=>{
 const f=fixture();f.session.draftAttachments=[{id:"a_image",name:"image.png",kind:"image",bytes:123}];
 assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:"s1",pendingFileCount:3,pendingFileBytes:1024*1024*1024}),e=>e.statusCode===400);
 assert.equal(f.task.status,"queued");assert.equal(f.writes(),0);
 const r=f.scheduler.recallQueued("t1",{sessionId:"s1"});assert.equal(r.draft.attachments.length,3);assert.equal(f.session.draftAttachments.length,3);
});
test("recall rejects a ninth native image before cancelling the queued message even below the general file cap",()=>{
 const f=fixture();
 for(let n=0;n<8;n++){
  const entry={...f.files.get("a_image"),id:"a_draft"+n};
  f.files.set(entry.id,entry);f.session.draftAttachments.push(entry);
 }
 assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:"s1"}),/8 个图片/);
 assert.equal(f.task.status,"queued");assert.equal(f.writes(),0);assert.equal(f.session.draftAttachments.length,8);
});
test("recall preserves a frozen original image hash and refuses changed metadata without reading or replacing bytes",()=>{
 for(const changed of [false,true]){const f=fixture(),sha="a".repeat(64);f.files.get("a_image").sha256=changed?"b".repeat(64):sha;
 f.task.input.imageEvidence={version:1,ownerSessionId:"s1",images:[{id:"a_image",sha256:sha,bytes:123,mime:"image/png"}]};
 if(changed){assert.throws(()=>f.scheduler.recallQueued("t1",{sessionId:"s1"}),e=>e.statusCode===409);assert.equal(f.task.status,"queued");assert.equal(f.writes(),0);}
 else{const r=f.scheduler.recallQueued("t1",{sessionId:"s1"});assert.equal(r.draft.attachments[0].sha256,sha);assert.equal(f.session.draftAttachments[0].sha256,sha);}}
});
