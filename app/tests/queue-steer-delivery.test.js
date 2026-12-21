"use strict";
const nodeTest = require("node:test");
const test = (name, fn) => nodeTest(name, { timeout: 5000 }, fn);
const assert = require("node:assert/strict");
const { emptyState } = require("../lib/store");
const { createTaskScheduler, publicTask } = require("../lib/tasks");
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
async function flush() { for(let i=0;i<60;i++) await Promise.resolve(); }
function fixture(t) {
 const state=emptyState(); const calls=[]; const delivered=[]; let saves=0;
 const session=state.sessions.s={id:"s",engine:"codex",project:"C:/synthetic",messages:[],busy:true,draftAttachments:[]};
 const jobs=new Map([["s",{sessionId:"s",engine:"codex",nativeId:"native",turnId:"turn-1",consumeEvents:true,model:null,effort:null,executionMode:"read-only",project:session.project}]]);
 const gate=deferred(); const relay={store:{state,save(){saves++;}},jobs,getJob:id=>jobs.get(id),getSession:id=>state.sessions[id],
  async steer(id,body,internal){calls.push(body); const result=await gate.promise; const message={id:"message-1",role:"user",text:body.text,steer:true}; session.messages.push(message); internal?.onAccepted?.(message); delivered.push(message); return {message,...result};},
  async send(id,text,extra){ const s=state.sessions[id]; s.messages.push({id:"run-"+extra.taskId,role:"agent",taskId:extra.taskId,status:"completed"}); return s; }
 };
 const scheduler=createTaskScheduler(relay); t.after(()=>scheduler.close());
 const task=scheduler.enqueue({sessionId:"s",text:"queued synthetic",engine:"codex",executionMode:"read-only"});
 const request={expectedTurnId:"turn-1",clientRequestId:"request-1"};
 return {state,session,jobs,gate,relay,scheduler,task,request,calls,delivered,saves:()=>saves};
}

test("queued steer persists submitting before transport and only consumes after ACK",async t=>{
 const f=fixture(t); const p=f.scheduler.steerQueued(f.task.id,f.request);
 assert.equal(publicTask(f.scheduler.get(f.task.id)).steerDelivery?.state,"submitting");
 assert.equal(f.calls[0].expectedTurnId,"turn-1");
 assert.equal(f.scheduler.get(f.task.id).status,"queued"); assert.ok(f.saves()>0);
 f.gate.resolve(); const result=await p;
 assert.equal(result.task.status,"cancelled"); assert.equal(result.task.steerDelivery.state,"accepted");
 const again=await f.scheduler.steerQueued(f.task.id,f.request); assert.equal(again.message.id,"message-1"); assert.equal(f.calls.length,1);
});

test("unknown steer remains quarantined across refresh, retries, edits, cancellation and priority",async t=>{
 const f=fixture(t); const p=f.scheduler.steerQueued(f.task.id,f.request);
 f.gate.reject(Object.assign(new Error("transport ended"),{code:"STEER_DELIVERY_UNKNOWN",deliveryState:"unknown"}));
 await assert.rejects(p);
 const task=f.scheduler.get(f.task.id); assert.equal(task.status,"queued"); assert.equal(publicTask(task).steerDelivery?.state,"unknown");
 await assert.rejects(f.scheduler.steerQueued(task.id,f.request)); assert.equal(f.calls.length,1);
 assert.throws(()=>f.scheduler.editQueued(task.id,{text:"replacement"}),/核对|引导/);
 await assert.rejects(f.scheduler.cancel(task.id),/核对|引导/);
 assert.throws(()=>f.scheduler.prioritizeQueued(task.id,{}),/核对|引导/);
 assert.throws(()=>f.scheduler.reorderQueue("s",{order:[task.id]}),/核对|引导/);
 f.session.busy=false;f.jobs.clear();f.scheduler.kick();await flush(); assert.equal(task.status,"queued");
 const copy=structuredClone(f.state); const next=createTaskScheduler({...f.relay,store:{state:copy,save(){}}});t.after(()=>next.close());
 next.kick();await flush();assert.equal(next.get(task.id).status,"queued");assert.equal(next.get(task.id).steerDelivery.state,"unknown");
});

test("restart turns a submitting receipt into unknown and never dispatches it",async t=>{
 const f=fixture(t); const task=f.scheduler.get(f.task.id);
 task.steerDelivery={state:"submitting",requestId:"request-1",expectedTurnId:"turn-1"};f.session.busy=false;f.jobs.clear();
 const next=createTaskScheduler({...f.relay,store:{state:structuredClone(f.state),save(){}}});t.after(()=>next.close());
 next.kick();await flush();assert.equal(next.get(task.id).steerDelivery.state,"unknown");assert.equal(next.get(task.id).status,"queued");
});

test("explicit rejection restores queue while preserving a stable rejected receipt",async t=>{
 const f=fixture(t);const p=f.scheduler.steerQueued(f.task.id,f.request);
 f.gate.reject(Object.assign(new Error("rejected"),{deliveryState:"rejected",rpcError:{code:-32602}}));await assert.rejects(p);
 assert.equal(f.scheduler.get(f.task.id).steerDelivery?.state,"rejected");
 assert.equal(f.scheduler.editQueued(f.task.id,{text:"still editable"}).input.text,"still editable");
});

test("queued steering refuses a stale turn and incompatible frozen model before transport",async t=>{
 const f=fixture(t);await assert.rejects(f.scheduler.steerQueued(f.task.id,{...f.request,expectedTurnId:"old-turn"}));assert.equal(f.calls.length,0);
 f.scheduler.get(f.task.id).input.model="other-model";
 await assert.rejects(f.scheduler.steerQueued(f.task.id,f.request),/模型|配置|下一轮/);assert.equal(f.calls.length,0);
});

test("invalid queued edit cannot partially mutate text",t=>{
 const f=fixture(t);const before=structuredClone(f.scheduler.get(f.task.id));
 assert.throws(()=>f.scheduler.editQueued(f.task.id,{text:"changed",priority:"bad"}));assert.deepEqual(f.scheduler.get(f.task.id),before);
});

const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { fileOf } = require("../lib/store");
const { tmpDir, waitUntil } = require("./helpers");
function realFixture(t, options = {}) {
 const dataDir=options.dataDir || tmpDir("steer-receipt"); const adapters=[];
 const relay=createRelay({dataDir,resolveEngines:()=>[],skillRoots:[],mcpSources:[],integrationEnv:{},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},
  nativeHistory:{home:path.join(dataDir,"empty-home"),roots:{codex:[],grok:[],claude:[],kimi:[],pi:[]}},
  harnessScanner:{subscribe:()=>()=>{},peek:()=>[],status:()=>({scanning:false}),async close(){}},
  createCodex(opts){const held=deferred(); const adapter={canSteer:true,async start(){},async initialize(){},async threadStart(){return {thread:{id:"synthetic-native"}};},
   async runTurn(){adapter.started=true;opts.onEvent({type:"notification",method:"turn/started",params:{threadId:"synthetic-native",turn:{id:"synthetic-turn",status:"inProgress"}}});return held.promise;},
   async turnSteer(params){adapter.calls=(adapter.calls||0)+1;adapter.params=params;if(options.steerGate)await options.steerGate.promise;if(options.steerError)throw options.steerError;return Object.hasOwn(options,"steerResponse") ? options.steerResponse : {turnId:params.expectedTurnId};},
   async close(){adapter.finish();},finish(){held.resolve({status:"completed",text:"synthetic reply",completed:{status:"completed"},turnId:"synthetic-turn"});}
  };adapters.push(adapter);return adapter;}
 });
 relay.patchSettings({autoCollectArtifacts:false,maxConcurrentTasks:4,maxConcurrentPerEngine:4});
 t.after(async()=>{for(const a of adapters)a.finish();await relay.close();const abs=path.resolve(dataDir);assert.equal(path.dirname(abs),path.resolve(os.tmpdir()));assert.match(path.basename(abs),/^agent-relay-app-steer-receipt-/);fs.rmSync(abs,{recursive:true,force:true});});
 return {relay,dataDir,adapters,session:()=>relay.createSession({engine:"codex",project:path.join(dataDir,"project"),executionMode:"read-only"})};
}

for (const method of ["item/started", "item/completed", "turn/completed"]) {
 test("Codex finishing turn declines new steering before RPC: " + method, async t => {
  const f = realFixture(t), s = f.session();
  const first = f.relay.send(s.id, "first");
  await waitUntil(() => f.adapters[0]?.started);
  const adapter = f.adapters[0], job = f.relay.getJob(s.id);
  const params = { threadId: job.nativeId, turnId: job.turnId };
  const notify = (method, fields) => f.relay._onAdapterEvent(s.id,
    { type: "notification", method, params: { ...params, ...fields } }, adapter, "codex");
  const final = { type: "agentMessage", phase: "final_answer", id: "end", text: "done" };
  notify("item/completed", { item: final, turnId: "other-turn" });
  notify("item/started", { item: final, threadId: "other-thread" });
  notify("item/completed", { item: { ...final, id: "progress", phase: "commentary", text: "working" } });
  const original = { expectedTurnId: job.turnId, text: "one", clientRequestId: "first-input" };
  const reply = s.messages.find(m => m.id === job.agentMsgId);
  const before = reply.text.length;
  const itemsBefore = reply.execution?.items?.length || 0;
  const accepted = await f.relay.steer(s.id, original);
  notify(method, method === "turn/completed" ? { turn: { id: job.turnId, status: "completed" } } : { item: final });
  assert.equal((await f.relay.steer(s.id, original)).message.id, accepted.message.id);
  await assert.rejects(f.relay.steer(s.id, { ...original, text: "two", clientRequestId: "next-input" }),
    err => err.fallback === "queue" && err.deliveryState === "rejected" && err.delivered === false);
  assert.equal(adapter.calls, 1);
  assert.equal(s.steerDeliveries["next-input"], undefined);
  assert.equal(accepted.message.steerReplyId, reply.id);
  assert.equal(accepted.message.steerReplyChars, before);
  assert.equal(accepted.message.steerReplyBoundary.itemCount, itemsBefore);
  assert.equal(accepted.message.steerReplyBoundary.finalChars, 0);
  adapter.finish(); await first;
 });
}

test("real relay ACK persists input and queue consumption in one save even after original turn ends",async t=>{
 const gate=deferred();t.after(()=>gate.resolve());const f=realFixture(t,{steerGate:gate});const s=f.session();
 const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const task=f.relay.enqueueTask({sessionId:s.id,text:"queued",engine:"codex",executionMode:"read-only"});
 const snapshots=[];const save=f.relay.saveNow;f.relay.saveNow=function(){snapshots.push(structuredClone(this.store.state));return save.call(this);};
 const body={expectedTurnId:"synthetic-turn",clientRequestId:"atomic-request"};
 const pending=f.relay.steerQueuedTask(task.id,body);assert.equal(f.relay.getTask(task.id).steerDelivery.state,"submitting");
 f.adapters[0].finish();await first;assert.equal(f.relay.getTask(task.id).status,"queued");
 gate.resolve();await pending;
 assert.equal(f.relay.getTask(task.id).status,"cancelled");
 for(const snapshot of snapshots){if(snapshot.sessions[s.id].messages.some(m=>m.steerRequestId===body.clientRequestId))assert.equal(snapshot.tasks[task.id].status,"cancelled");}
 await f.relay.steerQueuedTask(task.id,body);assert.equal(f.adapters[0].calls,1);
});

test("ordinary steering unknown is persisted and blocks resend and enqueue until explicit verified resolution",async t=>{
 const f=realFixture(t,{steerError:Object.assign(new Error("synthetic timeout"),{code:"REQUEST_TIMEOUT"})});const s=f.session();
 const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const body={expectedTurnId:"synthetic-turn",clientRequestId:"direct-unknown",text:"synthetic guidance"};
 await assert.rejects(f.relay.steer(s.id,body),err=>err.code==="STEER_DELIVERY_UNKNOWN"&&!err.fallback);
 assert.equal(s.steerDelivery.state,"unknown");
 await assert.rejects(f.relay.steer(s.id,body),err=>err.deliveryState==="unknown");assert.equal(f.adapters[0].calls,1);
 assert.throws(()=>f.relay.enqueueTask({sessionId:s.id,text:body.text}),err=>err.code==="STEER_DELIVERY_UNKNOWN");
 assert.throws(()=>f.relay.resolveSteerDelivery(s.id,{requestId:body.clientRequestId,resolution:"not-delivered"}));
 const result=f.relay.resolveSteerDelivery(s.id,{requestId:body.clientRequestId,resolution:"accepted",confirmedByUser:true});
 assert.equal(result.confirmedBy,"user");assert.equal(s.messages.some(m=>m.steer),false,"manual confirmation cannot invent a transcript message");
 f.adapters[0].finish();await first;
});

for(const resolution of ["not-delivered","accepted"]) {
 const failSave=()=>{throw Object.assign(new Error("synthetic disk failure"),{code:"STORE_DURABILITY_FAILED"});};
 const expected=resolution==="accepted"?"accepted":"rejected";
 for(const source of ["queued","direct"]) test(source+" "+resolution+" confirmation can be retried after a failed save",async t=>{
  const f=realFixture(t,{steerError:new Error("missing acknowledgement")}),s=f.session();
  const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
  const q=source==="queued"?f.relay.enqueueTask({sessionId:s.id,text:"retry",executionMode:"read-only"}):null;
  const request={clientRequestId:"retry-confirmation",expectedTurnId:"synthetic-turn"};
  await assert.rejects(q?f.relay.steerQueuedTask(q.id,request):f.relay.steer(s.id,{...request,text:"retry"}),err=>err.deliveryState==="unknown");
  const body={resolution,requestId:request.clientRequestId,confirmedByUser:true};
  const resolve=()=>q?f.relay.resolveQueuedSteer(q.id,body):f.relay.resolveSteerDelivery(s.id,body);
  const save=f.relay.saveNow,rev=s.rev;
  f.relay.saveNow=failSave;
  try {assert.throws(resolve,{code:"STORE_DURABILITY_FAILED"});} finally {f.relay.saveNow=save;}
  assert.equal(s.steerDelivery.state,"unknown");
  assert.equal(s.steerDeliveries[body.requestId].state,"unknown");
  assert.equal(s.rev,rev);
  if(q){
   assert.equal(f.relay.getTask(q.id).status,"queued");
   assert.equal(f.relay.getTask(q.id).steerDelivery.state,"unknown");
  }
  resolve();
  assert.equal(s.steerDelivery.state,expected);
  if(q)assert.equal(f.relay.getTask(q.id).status,resolution==="accepted"?"cancelled":"queued");
  assert.equal(s.messages.some(m=>m.steer),false);
  assert.equal(f.adapters[0].calls,1);
  f.adapters[0].finish();await first;
 });
 test("task-only "+resolution+" confirmation rolls back all queue fields when saving fails",async t=>{
  const f=fixture(t),id=f.task.id,pending=f.scheduler.steerQueued(id,f.request);
  f.gate.reject(Object.assign(new Error("timeout"),{deliveryState:"unknown"}));await assert.rejects(pending);
  const resolve=()=>f.scheduler.resolveQueuedSteer(id,{requestId:f.request.clientRequestId,resolution,confirmedByUser:true});
  const before=structuredClone(f.scheduler.get(id)),save=f.relay.store.save;
  f.relay.store.save=failSave;
  try {assert.throws(resolve,{code:"STORE_DURABILITY_FAILED"});} finally {f.relay.store.save=save;}
  assert.deepEqual(f.scheduler.get(id),before);
  assert.equal(resolve().task.steerDelivery.state,expected);
  assert.equal(f.calls.length,1);
 });
}

for (const source of ["queued","direct"]) test("pending "+source+" steer cannot quarantine another queued task",async t=>{
 const gate=deferred();t.after(()=>gate.resolve());
 const f=realFixture(t,{steerGate:gate}),s=f.session();
 const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const enqueue=text=>f.relay.enqueueTask({sessionId:s.id,text,executionMode:"read-only"});
 const a=source==="queued"?enqueue("A"):null,b=enqueue("B");
 const requestA={expectedTurnId:"synthetic-turn",clientRequestId:"request-A"};
 const requestB={...requestA,clientRequestId:"request-B"};
 const pending=a?f.relay.steerQueuedTask(a.id,requestA):f.relay.steer(s.id,{...requestA,text:"A"});
 try {
  assert.equal(s.steerDelivery.state,"submitting");
  await assert.rejects(f.relay.steerQueuedTask(b.id,requestB),err=>err.statusCode===409&&err.deliveryState==="rejected"&&err.delivered===false);
  assert.equal(f.relay.getTask(b.id).steerDelivery,undefined);
  assert.equal(f.relay.getTask(b.id).status,"queued");
  assert.equal(s.steerDeliveries[requestB.clientRequestId],undefined);
  assert.equal(s.steerDelivery.requestId,requestA.clientRequestId);
  if(a)await assert.rejects(f.relay.steerQueuedTask(a.id,requestA),err=>err.deliveryState==="unknown");
  assert.equal(f.adapters[0].calls,1);
 } finally {gate.resolve();await pending;}
 const result=await f.relay.steerQueuedTask(b.id,requestB);
 assert.equal(result.message.text,"B");
 assert.equal(f.adapters[0].calls,2);
 f.adapters[0].finish();await first;
});

test("another queued steer stays editable when only the first task has an unresolved receipt",async t=>{
 const f=fixture(t),b=f.scheduler.enqueue({sessionId:"s",text:"B",engine:"codex",executionMode:"read-only"});
 const pending=f.scheduler.steerQueued(f.task.id,f.request);
 f.gate.reject(Object.assign(new Error("transport ended"),{deliveryState:"unknown"}));
 await assert.rejects(pending);
 await assert.rejects(f.scheduler.steerQueued(b.id,{...f.request,clientRequestId:"request-2"}),err=>err.deliveryState==="rejected"&&err.delivered===false);
 assert.equal(f.calls.length,1);
 assert.equal(f.scheduler.editQueued(b.id,{text:"editable"}).input.text,"editable");
});

test("disk restart converts task and session submitting receipts to unknown and supports verified resolution",async t=>{
 const gate=deferred();t.after(()=>gate.resolve());const f=realFixture(t,{steerGate:gate});const s=f.session();
 const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const task=f.relay.enqueueTask({sessionId:s.id,text:"queued",executionMode:"read-only"});
 const body={expectedTurnId:"synthetic-turn",clientRequestId:"restart-request"};
 const pending=f.relay.steerQueuedTask(task.id,body);const copy=tmpDir("steer-receipt");
 fs.writeFileSync(fileOf(copy),JSON.stringify(f.relay.store.state));
 const next=realFixture(t,{dataDir:copy});const restored=next.relay.getSession(s.id);
 assert.equal(next.relay.getTask(task.id).steerDelivery.state,"unknown");
 assert.equal(next.relay.getTask(task.id).status,"queued");
 assert.equal(restored.steerDelivery.state,"unknown");assert.equal(restored.steerDeliveries[body.clientRequestId].state,"unknown");
 const resolved=next.relay.resolveQueuedSteer(task.id,{requestId:body.clientRequestId,resolution:"accepted",confirmedByUser:true});
 assert.equal(resolved.task.status,"cancelled");assert.equal(restored.steerDelivery.state,"accepted");assert.equal(next.adapters.length,0);
 gate.resolve();await pending;f.adapters[0].finish();await first;
});

test("a request id accepted for one queued task cannot consume a different task with identical input",async t=>{
 const f=realFixture(t);const s=f.session();const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const a=f.relay.enqueueTask({sessionId:s.id,text:"identical",executionMode:"read-only"});
 const b=f.relay.enqueueTask({sessionId:s.id,text:"identical",executionMode:"read-only"});
 const body={expectedTurnId:"synthetic-turn",clientRequestId:"task-scoped-request"};
 await f.relay.steerQueuedTask(a.id,body);
 await assert.rejects(f.relay.steerQueuedTask(b.id,body),/不同内容/);
 await assert.rejects(f.relay.steerQueuedTask(b.id,body),err=>err.deliveryState==="rejected");
 assert.throws(()=>f.relay.resolveQueuedSteer(b.id,{requestId:body.clientRequestId,resolution:"accepted",confirmedByUser:true}),err=>err.statusCode===409);
 assert.equal(s.steerDelivery.queuedTaskId,a.id);
 assert.equal(s.steerDelivery.confirmedBy,undefined);
 assert.equal(f.relay.getTask(a.id).status,"cancelled");assert.equal(f.relay.getTask(b.id).status,"queued");assert.equal(f.adapters[0].calls,1);
 f.adapters[0].finish();await first;
});

for (const state of ["rejected","unknown"]) test("queued steer persists both receipts together on "+state,async t=>{
 const steerError=Object.assign(new Error("synthetic failure"),state==="rejected"?{rpcError:{code:-32602}}:{code:"REQUEST_TIMEOUT"});
 const f=realFixture(t,{steerError}),s=f.session();
 const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const task=f.relay.enqueueTask({sessionId:s.id,text:"queued",executionMode:"read-only"});
 const body={expectedTurnId:"synthetic-turn",clientRequestId:"atomic-failure"};
 const pairs=[],save=f.relay.saveNow;
 f.relay.saveNow=function(){
  if(s.steerDelivery?.state===state)pairs.push([s.steerDelivery.state,this.store.state.tasks[task.id].steerDelivery.state]);
  return save.call(this);
 };
 await assert.rejects(f.relay.steerQueuedTask(task.id,body),err=>err.deliveryState===state);
 f.relay.saveNow=save;
 assert.deepEqual(pairs,[[state,state]]);
 if(state==="unknown"){
  const result=f.relay.resolveQueuedSteer(task.id,{requestId:body.clientRequestId,resolution:"not-delivered",confirmedByUser:true});
  assert.equal(result.task.steerDelivery.state,"rejected");
  assert.equal(s.steerDelivery.state,"rejected");
 }
 f.adapters[0].finish();await first;
});

test("restart recovers definitive queued steer results only for the same task, turn and request",async t=>{
 const f=fixture(t);
 const task=f.scheduler.get(f.task.id);
 task.status="paused";task.pausedReason="restart";
 const id=f.request.clientRequestId;
 task.steerDelivery={state:"submitting",requestId:id,expectedTurnId:"turn-1"};
 const receipt={state:"rejected",requestId:id,expectedTurnId:"turn-1",queuedTaskId:task.id,error:"native rejected"};
 for(const [patch,expected] of [
  [{},"rejected"],[{state:"accepted",messageId:"m1"},"accepted"],
  [{queuedTaskId:"other"},"unknown"],[{queuedTaskId:null},"unknown"],
  [{requestId:"other"},"unknown"],[{expectedTurnId:"other"},"unknown"],
 ]){
  const copy=structuredClone(f.state),s=copy.sessions.s;
  s.steerDeliveries={[id]:{...receipt,...patch}};
  s.steerDelivery={...s.steerDeliveries[id]};
  let saved;
  const next=createTaskScheduler({...f.relay,store:{state:copy,save(){saved=structuredClone(copy.tasks[task.id]);}}});t.after(()=>next.close());
  assert.equal(saved.steerDelivery.state,expected);
  assert.equal(saved.status,expected==="accepted"?"cancelled":"queued");
  if(expected==="accepted") assert.equal(saved.steerDelivery.messageId,"m1");
  if(expected==="rejected") assert.equal(next.editQueued(task.id,{text:"editable"}).input.text,"editable");
  if(expected==="unknown") assert.throws(()=>next.editQueued(task.id,{text:"locked"}),/核对|引导/);
 }
});

test("old rejected session receipt repairs an already quarantined task after a disk restart",async t=>{
 const f=realFixture(t,{steerError:Object.assign(new Error("rejected"),{rpcError:{code:-32602}})});
 const s=f.session(),first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const task=f.relay.enqueueTask({sessionId:s.id,text:"pending after rejection",executionMode:"read-only"});
 const body={expectedTurnId:"synthetic-turn",clientRequestId:"rejected-before-crash"};
 await assert.rejects(f.relay.steerQueuedTask(task.id,body),err=>err.deliveryState==="rejected");
 const snapshot=structuredClone(f.relay.store.state),copy=tmpDir("steer-receipt");
 snapshot.tasks[task.id].steerDelivery.state="unknown";
 snapshot.sessions[s.id].steerDelivery={...snapshot.sessions[s.id].steerDelivery,state:"unknown"};
 assert.equal(snapshot.sessions[s.id].steerDeliveries[body.clientRequestId].state,"rejected");
 fs.writeFileSync(fileOf(copy),JSON.stringify(snapshot));
 const next=realFixture(t,{dataDir:copy});
 assert.equal(next.relay.getSession(s.id).steerDelivery.state,"rejected");
 assert.equal(next.relay.getTask(task.id).steerDelivery.state,"rejected");
 assert.equal(next.relay.getTask(task.id).status,"queued");
 await assert.rejects(next.relay.steerQueuedTask(task.id,body),err=>err.deliveryState==="rejected");
 assert.equal(next.adapters.length,0);
 f.adapters[0].finish();await first;
});

test("steering without an exact clicked turn or stable action id never reaches transport",async t=>{
 const f=fixture(t);
 await assert.rejects(f.scheduler.steerQueued(f.task.id,{clientRequestId:"missing-turn"}),err=>err.statusCode===400);
 await assert.rejects(f.scheduler.steerQueued(f.task.id,{expectedTurnId:"turn-1"}),err=>err.statusCode===400);
 for (const clientRequestId of ["__proto__", "constructor", "prototype"]) await assert.rejects(f.scheduler.steerQueued(f.task.id,{expectedTurnId:"turn-1",clientRequestId}),err=>err.statusCode===400);
 assert.equal(f.scheduler.get(f.task.id).steerDelivery,undefined);
 assert.equal(f.calls.length,0);
});

test("execution phase uses preparation, user waits, retry and terminal evidence without new statuses",()=>{
 const { applyMessageToTask }=require("../lib/tasks");
 const task={id:"phase-task",status:"running",input:{},executionEnded:null};const session={id:"s",messages:[]};
 assert.equal(publicTask(task).executionPhase,"preparing");
 const msg={id:"reply",taskId:task.id,role:"agent",status:"streaming",nativeRun:{attemptId:"attempt"},approvals:[{status:"pending"}]};
 applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"waiting-for-user");
 msg.approvals=[];msg.userInputs=[{status:"pending"}];applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"waiting-for-user");
 msg.userInputs=[];msg.interactionRequests=[{status:"pending"}];applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"waiting-for-user");
 msg.interactionRequests=[];msg.errorInfo={retryable:true,retryAt:"2026-11-15T01:00:00Z"};applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"retrying");
 delete msg.errorInfo;applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"running");
 task.status="stopping";assert.equal(publicTask(task).executionPhase,"stop-requested");
 session.stopState="unconfirmed";msg.status="interrupted";msg.nativeId="native";applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"unconfirmed");
 msg.executionEnded=true;delete session.stopState;applyMessageToTask(task,session,msg);assert.equal(publicTask(task).executionPhase,"terminal");
});

for (const [label, steerResponse] of [["missing", {}], ["mismatched", { turnId: "another-turn" }]]) {
 test(`native ${label} turn ACK is unknown and cannot consume queued input`,async t=>{
  const f=realFixture(t,{steerResponse});const s=f.session();const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
  const task=f.relay.enqueueTask({sessionId:s.id,text:"queued",executionMode:"read-only"});
  await assert.rejects(f.relay.steerQueuedTask(task.id,{expectedTurnId:"synthetic-turn",clientRequestId:"invalid-ack"}),err=>err.code==="STEER_DELIVERY_UNKNOWN"&&!err.fallback);
  assert.equal(f.relay.getTask(task.id).status,"queued");assert.equal(f.relay.getTask(task.id).steerDelivery.state,"unknown");
  assert.equal(s.messages.some(m=>m.steer),false);assert.equal(f.adapters[0].calls,1);
  f.adapters[0].finish();await first;await flush();assert.equal(f.relay.getTask(task.id).status,"queued");
 });
}

test("queued tasks expose safe attachmentItems and steering forwards image + text attachments to live turn",async t=>{
 const f=realFixture(t);const s=f.session();const first=f.relay.send(s.id,"first");await waitUntil(()=>f.adapters[0]?.started);
 const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK9sAAAAASUVORK5CYII=","base64");
 const imgMeta=f.relay.files.add({sessionId:s.id,name:"shot.png",mime:"image/png",data:png});
 const txtMeta=f.relay.files.add({sessionId:s.id,name:"notes.md",mime:"text/markdown",data:Buffer.from("check cron")});
 const task=f.relay.enqueueTask({sessionId:s.id,text:"两个定时任务功能",attachments:[imgMeta.id,txtMeta.id],executionMode:"read-only"});
 assert.equal(task.attachmentItems.length,2);
 assert.equal(task.attachmentItems[0].name,"shot.png");assert.equal(task.attachmentItems[0].kind,"image");
 assert.equal(task.attachmentItems[1].name,"notes.md");assert.equal(task.attachmentItems[1].kind,"text");
 assert.equal(f.relay.getTask(task.id).attachmentItems.length,2);
 const steered=await f.relay.steerQueuedTask(task.id,{expectedTurnId:"synthetic-turn",clientRequestId:"steer-with-att"});
 assert.equal(steered.task.status,"cancelled");
 assert.equal(f.adapters[0].calls,1);
 const input=f.adapters[0].params.input;
 assert.equal(input.some(item=>item.type==="text"&&item.text.includes("两个定时任务功能")),true);
 assert.equal(input.some(item=>item.type==="localImage"&&item.path===f.relay.files.absPath(imgMeta.id)),true);
 assert.equal(input.some(item=>item.type==="text"&&item.text.includes("notes.md")&&item.text.includes("check cron")),true);
 assert.equal(steered.message.attachments.length,2);
 assert.deepEqual(steered.message.attachments.map(a=>a.name),["shot.png","notes.md"]);
 f.adapters[0].finish();await first;
});

test("universal checkpoint guide pauses running ACP turn and forwards wrapped continuation prompt + image attachment while keeping user bubble clean",async t=>{
 const dir=tmpDir("acp-checkpoint-guide"),project=path.join(dir,"project");fs.mkdirSync(project);
 const prompts=[];let activeResolve=null,cancelled=0;
 const adapter={
  antigravityTransport:"native-acp",canSteer:false,
  initializeResult:{protocolVersion:1,agentCapabilities:{loadSession:true,promptCapabilities:{image:true,embeddedContext:true}}},
  agentCapabilities(){return this.initializeResult.agentCapabilities;},
  async start(){},async initialize(){return this.initializeResult;},
  async sessionNew(){return {sessionId:"agy-native-1"};},
  async sessionLoad(p){return {sessionId:p.sessionId};},
  async sessionPrompt(p){
   prompts.push(p);
   return new Promise(resolve=>{activeResolve=resolve;});
  },
  sessionCancel(){cancelled++;if(activeResolve){const r=activeResolve;activeResolve=null;r({stopReason:"cancelled",executionEnded:true,text:"partial progress"});}},
  async close(){return {exited:true,processExitConfirmed:true,cleanupVerified:true};},
 };
 const relay=createRelay({dataDir:dir,noModelCalls:false,createGrok:()=>adapter,
  resolveEngines:()=>[{id:"antigravity",name:"Antigravity",protocol:"acp",found:true,enabled:true}],
  skillRoots:[],mcpSources:[],integrationEnv:{},artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},
  nativeHistory:{home:path.join(dir,"empty-home"),roots:{codex:[],grok:[],claude:[],kimi:[],pi:[],antigravity:[]}},
  engineScanner:{peek:()=>[],status:()=>({scanning:false}),subscribe:()=>()=>{},close:async()=>{},isFile:async()=>true},
  harnessScanner:{peek:()=>[],status:()=>({scanning:false}),subscribe:()=>()=>{},close:async()=>{}},
  stopReceiptTimeoutMs:50});
 relay.patchSettings({autoCollectArtifacts:false,maxConcurrentTasks:4,maxConcurrentPerEngine:4});
 relay.store.state.connections.antigravity={id:"antigravity",name:"Antigravity",protocol:"acp",command:"agy",args:["acp"],enabled:true};
 t.after(async()=>{if(activeResolve){const r=activeResolve;activeResolve=null;r({stopReason:"end_turn",executionEnded:true,text:"done"});}await relay.close();fs.rmSync(dir,{recursive:true,force:true});});

 const s=relay.createSession({project,engine:"antigravity",executionMode:"full"});
 const first=relay.enqueueTask({sessionId:s.id,engine:"antigravity",text:"把详情页布局修一下",executionMode:"full"});
 await waitUntil(()=>prompts.length===1);

 const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aK9sAAAAASUVORK5CYII=","base64");
 const imgMeta=relay.files.add({sessionId:s.id,name:"layout.png",mime:"image/png",data:png});
 const prepared=await relay.prepareImageInput(s.id,{engine:"antigravity",text:"还是显示不全，看这张图",attachments:[imgMeta.id],executionMode:"full"});
 const guidedTask=relay.enqueueTask({...prepared,sessionId:s.id,engine:"antigravity",text:"还是显示不全，看这张图",attachments:[imgMeta.id],executionMode:"full"});
 assert.equal(guidedTask.status,"queued");

 const res=await relay.guideQueuedTask(guidedTask.id);
 assert.equal(res.mode,"checkpoint");assert.equal(res.stopped,true);assert.equal(res.interruptedTaskId,first.id);
 await waitUntil(()=>prompts.length===2);
 assert.equal(cancelled,1);

 const secondPrompt=prompts[1].prompt;
 const textBlock=secondPrompt.find(b=>b.type==="text"&&b.text.includes("运行中用户引导"));
 const imgBlock=secondPrompt.find(b=>b.type==="image");
 assert.ok(textBlock,"ACP prompt should include checkpoint continuation instructions");
 assert.match(textBlock.text,/把详情页布局修一下/);
 assert.match(textBlock.text,/还是显示不全，看这张图/);
 assert.ok(imgBlock&&imgBlock.mimeType==="image/png"&&imgBlock.data,"ACP prompt should include the attached image");

 // User-facing message bubble stays clean (exact original text, no wrapper pollution)
 const userBubbles=relay.getSession(s.id).messages.filter(m=>m.role==="user");
 const guidedBubble=userBubbles.at(-1);
 assert.equal(guidedBubble.text,"还是显示不全，看这张图");
 assert.equal(guidedBubble.guideContinuation?.mode,"checkpoint");
 assert.deepEqual(guidedBubble.attachments.map(a=>a.name),["layout.png"]);

 const done=activeResolve;activeResolve=null;done({stopReason:"end_turn",executionEnded:true,text:"已根据截图继续修好"});
 await waitUntil(()=>relay.getTask(guidedTask.id).status==="completed");
});
