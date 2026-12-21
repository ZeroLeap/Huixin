"use strict";
// Protocol/HTTP fixtures and real SDK construction are offline controls, not
// evidence that a provider-backed compaction has been executed.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay"), { createAppServer } = require("../lib/http");
async function fixture(t, extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-native-commands-")); let starts = 0;
  const relay = createRelay({ dataDir: path.join(root, "data"), noModelCalls: true, resolveEngines: () => [],
    integrationEnv: {}, skillRoots: [], mcpSources: [], nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: path.join(root, "home") },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, createCodex: () => { starts++; throw Error("must not start"); }, ...extra });
  const server = createAppServer({ relay, port: 0, publicDir: root, noModelCalls: true }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await relay.close(); await fs.rm(root, { recursive: true, force: true }); });
  return { relay, base, root, starts: () => starts };
}
test("slash command directory is available without starting an engine", async t => {
  const f = await fixture(t), response = await fetch(f.base + "/api/commands?engine=codex");
  assert.equal(response.status, 200); const body = await response.json();
  assert.ok(body.commands.some(command => command.name === "compact")); assert.equal(f.starts(), 0);
});
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { PiSdkAdapter } = require("../../probes/adapters/pi-sdk");
async function post(f, session, body, origin = f.base) {
  const response = await fetch(f.base + "/api/sessions/" + session.id + "/commands", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await response.text(); let bodyResult;
  try { bodyResult = JSON.parse(text); } catch (_) { bodyResult = { error: text }; }
  return { status: response.status, body: bodyResult };
}
function bind(session, engine = session.engine) { session.nativeIds = { [engine]: "native-existing" }; session.nativeId = "native-existing"; }
test("HTTP compaction follows the selected group member and detects concurrent preparation", async t => {
  const calls = [];
  const f = await fixture(t, { noModelCalls: false, createCodex: () => ({
    client: { closed: false }, async start() {}, async initialize() {},
    async threadResume({ threadId }) { return { thread: { id: threadId } }; },
    async executeCommand({ name, nativeId }) { calls.push({ name, nativeId }); return { status: "completed", confirmed: true }; },
    async close() { return { exited: true, processExitConfirmed: true }; },
  }) });
  const parent = f.relay.createSession({ engine: "codex", project: f.root });
  function member(memberId) {
    const lane = f.relay.createSession({ engine: "codex", project: f.root, parentSessionId: parent.id });
    lane.groupLane = { parentSessionId: parent.id, memberId };
    lane.nativeId = "thread-" + memberId;
    lane.nativeIds = { codex: lane.nativeId };
    return lane;
  }
  const a = member("a"), b = member("b");
  parent.groupLanes = { a: a.id, b: b.id };
  parent.busy = a.busy = true;
  async function directory(lane) {
    const response = await fetch(f.base + "/api/commands?engine=codex&sessionId=" + lane.id);
    assert.equal(response.status, 200);
    const { commands, binding } = await response.json();
    return { command: commands.find(row => row.name === "compact"), binding };
  }
  assert.equal((await directory(a)).command.enabled, false);
  const initial = await directory(b);
  assert.equal(initial.command.enabled, true);
  assert.equal(initial.binding.nativeSessionId, "thread-b");
  const body = { engine: "codex", command: "compact", expectedBinding: initial.binding };
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const preparing = new Promise(resolve => { entered = resolve; });
  f.relay.healLegacyNativeHistoryBinding = async () => { entered(); await gate; };
  const operation = post(f, b, body);
  try {
    await Promise.race([preparing, operation.then(result => assert.fail("unexpected response before preparation: " + result.status))]);
    const during = await directory(b);
    assert.equal(during.command.enabled, false);
    assert.match(during.command.reason, /准备/);
    const duplicate = await post(f, b, body);
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.code, "COMMAND_BUSY");
  } finally {
    release();
    await operation;
  }
  const result = await operation;
  assert.equal(result.status, 200);
  assert.equal(result.body.command.status, "completed");
  assert.deepEqual(calls, [{ name: "compact", nativeId: "thread-b" }]);
  assert.equal((await directory(b)).command.enabled, true);
  assert.equal(a.messages.length, 0);
});
test("a legacy parent's native thread can compact while only its sibling lane is busy", async t => {
  const calls = [];
  const f = await fixture(t, { noModelCalls: false, createCodex: () => ({
    client: { closed: false }, async start() {}, async initialize() {},
    async threadResume({ threadId }) { return { thread: { id: threadId } }; },
    async executeCommand({ nativeId }) { calls.push(nativeId); return { status: "completed", confirmed: true }; },
    async close() { return { exited: true, processExitConfirmed: true }; },
  }) });
  const space = f.relay.createSpace({ name: "legacy", mode: "mention", folders: [f.root],
    members: ["A", "B"].map(name => ({ name, engine: "codex", executionMode: "project" })) }).space;
  const [owner, sibling] = space.members;
  const parent = f.relay.createSession({ spaceId: space.id, memberId: owner.id, project: f.root, engine: "codex" });
  bind(parent);
  const b = f.relay.createSession({ spaceId: space.id, memberId: sibling.id, project: f.root, engine: "codex", parentSessionId: parent.id });
  b.groupLane = { memberId: sibling.id, parentSessionId: parent.id };
  parent.groupParentMemberId = owner.id;
  parent.memberId = sibling.id;
  parent.groupLanes = { [sibling.id]: b.id };
  b.busy = true;
  f.relay._syncGroupParentBusy(parent);
  assert.equal(parent.busy, true);
  const catalog = f.relay.listNativeCommands({ sessionId: parent.id, engine: "codex" });
  assert.equal(catalog.commands.find(row => row.name === "compact").enabled, true);
  const result = await post(f, parent, { engine: "codex", command: "compact", expectedBinding: catalog.binding });
  assert.equal(result.status, 200, result.body.error);
  assert.deepEqual(calls, ["native-existing"]);
  assert.equal(parent.messages.find(m => m.role === "agent" && m.nativeCommand === "compact").memberId, owner.id);
  assert.equal(parent.busy, true, "group still has a busy sibling after compaction");
  assert.equal(b.messages.length, 0);
});
test("HTTP requires existing native identity, exact binding, explicit support and model-call authorization", async t => {
  const f = await fixture(t), s = f.relay.createSession({ engine: "codex", project: f.root });
  let body = { engine: "codex", command: "compact", expectedBinding: null };
  let result = await post(f, s, body); assert.equal(result.status, 409); assert.equal(result.body.code, "COMMAND_NATIVE_SESSION_REQUIRED");
  bind(s); body.expectedBinding = f.relay.listNativeCommands({ engine: "codex", sessionId: s.id }).binding;
  result = await post(f, s, body); assert.equal(result.status, 403); assert.equal(result.body.code, "COMMAND_MODEL_CALLS_DISABLED");
  result = await post(f, s, { ...body, expectedBinding: { ...body.expectedBinding, project: "foreign" } }); assert.equal(result.status, 409); assert.equal(result.body.code, "COMMAND_BINDING_CHANGED");
  for (const field of ["engineInput", "args", "nativeId"]) assert.equal((await post(f, s, { ...body, [field]: "injected" })).status, 400);
  assert.equal((await post(f, s, body, "https://foreign.invalid")).status, 403);
  s.busy = true; assert.equal((await post(f, s, body)).body.code, "COMMAND_BUSY"); s.busy = false;
  f.relay.store.state.tasks.synthetic = { sessionId: s.id, status: "queued" }; assert.equal((await post(f, s, body)).body.code, "COMMAND_BUSY"); delete f.relay.store.state.tasks.synthetic;
  f.relay.cliIsUpdating = () => true; assert.equal((await post(f, s, body)).body.code, "COMMAND_ENGINE_MAINTENANCE");
  const grok = f.relay.createSession({ engine: "grok", project: f.root }); bind(grok);
  const catalog = f.relay.listNativeCommands({ engine: "grok", sessionId: grok.id });
  assert.equal((await post(f, grok, { engine: "grok", command: "compact", expectedBinding: catalog.binding })).status, 501); assert.equal(f.starts(), 0);
});
function codexClient(request) {
  const adapter = new CodexAppServerAdapter({ command: "synthetic-no-process" }); adapter.currentThreadId = "thread-existing";
  adapter.client = { closed: false, request }; return adapter;
}
const notify = (adapter, method, params) => adapter._record({ type: "notification", method, params });
function compactEvents(adapter, threadId = "thread-existing", turnId = "compact-turn", terminal = "completed") {
  const params = { threadId, turnId, item: { id: "compaction-item", type: "contextCompaction" } };
  notify(adapter, "item/started", params); notify(adapter, "item/completed", params);
  notify(adapter, "turn/completed", { threadId, turn: { id: turnId, status: terminal } });
}
test("Codex empty acknowledgement and deprecated event alone never confirm compaction", async () => {
  let adapter = codexClient(async (method, params) => { assert.equal(method, "thread/compact/start"); assert.deepEqual(params, { threadId: "thread-existing" }); return {}; });
  await assert.rejects(adapter.executeCommand({ name: "compact", nativeId: "thread-existing", timeoutMs: 10 }), { code: "COMMAND_UNCONFIRMED" }); assert.equal(adapter.waiters.size, 0);
  adapter = codexClient(async () => { notify(adapter, "thread/compacted", { threadId: "thread-existing" }); return {}; });
  await assert.rejects(adapter.executeCommand({ name: "compact", nativeId: "thread-existing", timeoutMs: 10 }), { code: "COMMAND_UNCONFIRMED" });
});
test("Codex waits for exact item and turn terminal even when events arrive before RPC acknowledgement", async () => {
  let adapter = codexClient(async () => { compactEvents(adapter, "foreign"); compactEvents(adapter); return {}; });
  assert.deepEqual(await adapter.executeCommand({ name: "compact", nativeId: "thread-existing", timeoutMs: 100 }), { status: "completed", confirmed: true, turnId: "compact-turn" });
  adapter = codexClient(async () => { compactEvents(adapter, "foreign"); return {}; });
  await assert.rejects(adapter.executeCommand({ name: "compact", nativeId: "thread-existing", timeoutMs: 10 }), { code: "COMMAND_UNCONFIRMED" });
  adapter = codexClient(async () => { compactEvents(adapter, "thread-existing", "compact-turn", "interrupted"); return {}; });
  assert.equal((await adapter.executeCommand({ name: "compact", nativeId: "thread-existing", timeoutMs: 100 })).status, "interrupted");
});
test("Codex unsupported RPC and missing identity are explicit failures without alternate prompts", async () => {
  let calls = 0; const adapter = codexClient(async () => { calls++; throw Object.assign(Error("method not found"), { rpcError: { code: -32601 } }); });
  await assert.rejects(adapter.executeCommand({ name: "compact", nativeId: "other", timeoutMs: 10 }), { code: "COMMAND_BINDING_CHANGED" }); assert.equal(calls, 0);
  await assert.rejects(adapter.executeCommand({ name: "compact", nativeId: "thread-existing", timeoutMs: 10 }), { code: "COMMAND_UNSUPPORTED" });
  assert.equal(calls, 1); assert.equal(adapter.nativeCapabilities.compact, false); assert.equal(adapter.waiters.size, 0);
});
test("Pi manual cancellation aborts actual compaction path and waits for operation settlement", async () => {
  const a = new PiSdkAdapter(); a.sessionId = "pi-existing"; let reject, aborted = 0, settled = false;
  a.session = { compact: () => new Promise((_resolve, no) => { reject = no; }), abortCompaction: () => { aborted++; }, clearQueue() {}, async abort() {} };
  const running = a.executeCommand({ name: "compact", nativeId: a.sessionId, timeoutMs: 1000 });
  const cancelling = a.sessionCancel(a.sessionId).then(() => { settled = true; }); await Promise.resolve();
  assert.equal(aborted, 1); assert.equal(settled, false);
  reject(Error("synthetic SDK abort")); assert.equal((await running).status, "interrupted"); await cancelling; assert.equal(settled, true);
});
test("later ordinary context projection preserves normal history and excludes native control records across engines", () => {
  const { canonicalMessages, unseenMessages, planTransfer } = require("../lib/context");
  const session = { messages: [{ id: "u1", role: "user", text: "normal goal", status: "completed" }, { id: "a1", role: "agent", engine: "codex", text: "normal result", status: "completed" },
    { id: "u2", role: "user", kind: "native_command", text: "/compact", status: "completed" }, { id: "a2", role: "agent", kind: "native_command", text: "native command complete", status: "completed" }] };
  assert.deepEqual(canonicalMessages(session).map(message => message.id), ["u1", "a1"]);
  const unseen = unseenMessages(session, "grok"); assert.deepEqual(unseen.map(message => message.id), ["u1", "a1"]);
  const plan = planTransfer({ session, engine: "grok", currentText: "next question", unseen, shareContext: true, maxChars: 64000 });
  assert.match(plan.text, /normal goal/); assert.match(plan.text, /normal result/); assert.doesNotMatch(plan.text, /compact|native command complete/);
});
test("native commands share global, engine, account and source admission limits", async t => {
  const source = { id: "synthetic-source", revision: 1, api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "synthetic-model" }] };
  const f = await fixture(t, { noModelCalls: false, modelSources: { get: () => source, resolve: async () => { throw Error("must not resolve credential"); } } });
  const session = f.relay.createSession({ engine: "codex", project: f.root }); bind(session);
  const settings = f.relay.store.state.settings;
  const request = () => f.relay.executeNativeCommand(session.id, { engine: "codex", command: "compact", expectedBinding: f.relay.listNativeCommands({ engine: "codex", sessionId: session.id }).binding });
  const blocker = { sessionId: "other-session", engine: "grok", accountConnectionId: "local-native", pendingApprovals: new Map() };
  f.relay.jobs.set("other-session", blocker);
  settings.maxConcurrentTasks = 1; await assert.rejects(request(), { statusCode: 409 });
  settings.maxConcurrentTasks = 4; settings.engineConcurrencyLimits = { codex: 1 }; blocker.engine = "codex"; await assert.rejects(request(), { statusCode: 409 });
  settings.engineConcurrencyLimits = {}; blocker.engine = "grok"; settings.accountConcurrencyLimits = { "local-native": 1 }; await assert.rejects(request(), { statusCode: 409 });
  settings.accountConcurrencyLimits = {}; settings.sourceConcurrencyLimits = { [source.id]: 1 };
  const pi = f.relay.createSession({ engine: "pi", project: f.root, model: "synthetic-model", sourceConnectionId: source.id }); bind(pi);
  pi.piBinding = { sourceConnectionId: source.id, sourceConnectionRevision: 1, model: "synthetic-model", executionMode: pi.executionMode, project: f.root };
  blocker.engine = "pi"; blocker.sourceConnectionId = source.id; blocker.accountConnectionId = null;
  await assert.rejects(f.relay.executeNativeCommand(pi.id, { engine: "pi", command: "compact", expectedBinding: f.relay.listNativeCommands({ engine: "pi", sessionId: pi.id }).binding }), { statusCode: 409 });
  assert.equal(f.starts(), 0); f.relay.jobs.delete("other-session");
});
test("Relay stop learns the exact compaction turn from item/started without requiring turn/started", async t => {
  let release, interrupts = 0;
  const f = await fixture(t, { noModelCalls: false, createCodex: options => ({ client: { closed: false }, async start() {}, async initialize() {},
    async threadResume({ threadId }) { return { thread: { id: threadId } }; },
    async executeCommand({ nativeId }) {
      options.onEvent({ type: "notification", method: "item/started", params: { threadId: nativeId, turnId: "compact-only-turn", item: { type: "contextCompaction", id: "compact-item" } } });
      return new Promise(resolve => { release = resolve; });
    }, async turnInterrupt(params) { interrupts++; assert.deepEqual(params, { threadId: "native-existing", turnId: "compact-only-turn" }); release({ status: "interrupted", confirmed: true }); }, async close() { return { exited: true, processExitConfirmed: true }; } }) });
  const session = f.relay.createSession({ engine: "codex", project: f.root }); bind(session);
  const operation = f.relay.executeNativeCommand(session.id, { engine: "codex", command: "compact", expectedBinding: f.relay.listNativeCommands({ engine: "codex", sessionId: session.id }).binding });
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal(session.busy, true); assert.equal(f.relay.getJob(session.id).turnId, "compact-only-turn");
  await f.relay.stop(session.id); assert.equal((await operation).command.status, "interrupted"); assert.equal(interrupts, 1);
  assert.equal(session.busy, false); assert.equal(f.relay.getJob(session.id), null);
});
test("confirmed method-not-found remains unsupported after close for this binding and CLI identity only", async t => {
  let calls = 0;
  const f = await fixture(t, { noModelCalls: false, createCodex: () => ({ client: { closed: false }, async start() {}, async initialize() {},
    async threadResume({ threadId }) { return { thread: { id: threadId } }; }, async executeCommand() { calls++; throw Object.assign(Error("synthetic unsupported RPC"), { code: "COMMAND_UNSUPPORTED" }); },
    async close() { return { exited: true, processExitConfirmed: true }; } }) });
  let identity = "cli-version-one"; f.relay._modelMetadataBinding = () => identity;
  const session = f.relay.createSession({ engine: "codex", project: f.root }); bind(session);
  const request = () => f.relay.executeNativeCommand(session.id, { engine: "codex", command: "compact", expectedBinding: f.relay.listNativeCommands({ engine: "codex", sessionId: session.id }).binding });
  await assert.rejects(request(), { statusCode: 501, code: "COMMAND_UNSUPPORTED" });
  assert.equal(f.relay.runtimes.has(session.id), false);
  assert.equal(f.relay.listNativeCommands({ engine: "codex", sessionId: session.id }).commands.find(value => value.name === "compact").supported, false);
  await assert.rejects(request(), { statusCode: 501 }); assert.equal(calls, 1);
  const another = f.relay.createSession({ engine: "codex", project: f.root }); bind(another);
  assert.equal(f.relay.listNativeCommands({ engine: "codex", sessionId: another.id }).commands.find(value => value.name === "compact").supported, true);
  identity = "cli-version-two";
  assert.equal(f.relay.listNativeCommands({ engine: "codex", sessionId: session.id }).commands.find(value => value.name === "compact").supported, true);
});
test("HTTP native-command jobs reject ordinary steering with queue fallback; ordinary turn steering remains unchanged", async t => {
  const f = await fixture(t), session = f.relay.createSession({ engine: "codex", project: f.root }); bind(session);
  let steers = 0;
  const job = { sessionId: session.id, engine: "codex", nativeId: session.nativeId, turnId: "synthetic-turn", consumeEvents: true,
    adapter: { canSteer: true, async turnSteer(params) { steers++; return { turnId: params.expectedTurnId }; } } };
  session.busy = true; f.relay.jobs.set(session.id, job);
  const steer = async () => {
    const response = await fetch(f.base + "/api/sessions/" + session.id + "/steer", { method: "POST", headers: { origin: f.base, "content-type": "application/json" }, body: JSON.stringify({ text: "queued user goal", expectedTurnId: "synthetic-turn", clientRequestId: "compact-guide-guard" }) });
    return { status: response.status, body: await response.json() };
  };
  for (const name of ["compact", "review", "fork"]) {
    job.nativeCommand = { name };
    const result = await steer(); assert.equal(result.status, 409); assert.equal(result.body.fallback, "queue"); assert.equal(steers, 0); assert.equal(session.messages.length, 0);
  }
  delete job.nativeCommand;
  assert.equal((await steer()).status, 200); assert.equal(steers, 1); assert.equal(session.messages.at(-1).steer, true);
  f.relay.jobs.delete(session.id); session.busy = false;
});

test("unconfirmed native compaction keeps its reservation until exact late compaction terminal", async t => {
  let emit, adapter;
  const f = await fixture(t, { noModelCalls: false, createCodex: options => {
    emit = event => options.onEvent(event);
    adapter = { client: { closed: false }, async start() {}, async initialize() {},
      async threadResume({threadId}) { return {thread:{id:threadId}}; },
      async executeCommand({nativeId}) {
        emit({type:"notification",method:"item/started",params:{threadId:nativeId,turnId:"late-compact",item:{type:"contextCompaction",id:"exact-item"}}});
        throw Object.assign(Error("uncertain compaction"),{code:"COMMAND_UNCONFIRMED"});
      }, async close() { return {exited:true,processExitConfirmed:true}; } };
    return adapter;
  }});
  const session = f.relay.createSession({engine:"codex",project:f.root}); bind(session); session.draft="preserve me";
  const result = await f.relay.executeNativeCommand(session.id,{engine:"codex",command:"compact",expectedBinding:f.relay.listNativeCommands({engine:"codex",sessionId:session.id}).binding});
  assert.equal(result.command.status,"failed"); assert.equal(result.command.code,"COMMAND_UNCONFIRMED");
  assert.equal(session.busy,true); assert.equal(session.stopState,"unconfirmed");
  assert.equal(f.relay.getJob(session.id).awaitingConfirmation,true);
  await assert.rejects(f.relay.send(session.id,"a new goal",{engine:"codex"}),{statusCode:409});
  const {canonicalMessages,unseenMessages}=require("../lib/context");
  assert.deepEqual(canonicalMessages(session),[]);assert.deepEqual(unseenMessages(session,"grok"),[]);
  assert.equal(session.draft,"preserve me");assert.notEqual(session.originalTask,"/compact");
  emit({type:"notification",method:"turn/completed",params:{threadId:"native-existing",turn:{id:"late-compact",status:"completed"}}});
  assert.equal(session.busy,true,"turn completion without the matching item is insufficient");
  emit({type:"notification",method:"item/completed",params:{threadId:"native-existing",turnId:"late-compact",item:{type:"contextCompaction",id:"exact-item"}}});
  assert.equal(session.busy,false);assert.equal(session.stopState,null);assert.equal(f.relay.getJob(session.id),null);
  const message=session.messages.at(-1);assert.equal(message.status,"completed");assert.equal(message.executionEnded,true);
  assert.equal(message.text,"原生上下文压缩已完成");
  assert.equal(message.answer,undefined,"compaction needs no final_answer message");
  assert.equal(message.error,"");assert.equal(message.errorCode,null);
});

test("native compaction notices cannot become original task, follow-up notes or selected handoff output", async t => {
  const {firstUserTask,followUpUserNotes}=require("../lib/handoff");
  const f=await fixture(t),session=f.relay.createSession({engine:"codex",project:f.root});
  session.messages=[{id:"control-in",role:"user",kind:"native_command",text:"/compact"},
    {id:"goal",role:"user",text:"real goal"},{id:"control-out",role:"agent",engine:"codex",kind:"native_command",text:"done",status:"completed"},
    {id:"note",role:"user",text:"real note"},{id:"answer",role:"agent",engine:"codex",text:"answer",status:"completed"}];
  assert.equal(firstUserTask(session),"real goal");assert.deepEqual(followUpUserNotes(session,"answer"),["real note"]);
  assert.throws(()=>f.relay.previewHandoff(session.id,{sourceMessageId:"control-out",toEngine:"grok"}),{statusCode:400});
});

test("Pi compaction timeout retains SDK operation and emits its own settled terminal", async () => {
  let resolve,aborts=0;const events=[],a=new PiSdkAdapter({onEvent:e=>events.push(e)});a.sessionId="pi-existing";
  a.session={compact:()=>new Promise(done=>{resolve=done;}),abortCompaction(){aborts++;},clearQueue(){},async abort(){}};
  await assert.rejects(a.executeCommand({name:"compact",nativeId:a.sessionId,timeoutMs:5,attemptId:"test-attempt"}),{code:"COMMAND_UNCONFIRMED"});
  assert.equal(aborts,1);assert.ok(a.compactionPromise);
  await assert.rejects(a.sessionPrompt({sessionId:a.sessionId,text:"no overlap"}),{code:"PI_BUSY"});
  resolve({summary:"real SDK summary-shaped result",tokensBefore:100});await a.compactionPromise;await Promise.resolve();
  const terminal=events.find(e=>e.type==="native_terminal");assert.equal(terminal.params.attemptId,"test-attempt");
  assert.equal(terminal.outcome.status,"completed");assert.equal(terminal.outcome.executionEnded,true);
});

test("Codex protocol validation refusal ends only a compaction that has not started", async () => {
  for (const code of [-32600,-32602]) {
    const a=codexClient(async()=>{throw Object.assign(Error("request rejected"),{rpcError:{code}});});
    await assert.rejects(a.executeCommand({name:"compact",nativeId:"thread-existing",timeoutMs:100}),e=>e.errorInfo.executionEnded===true);
  }
  for (const started of [false,true]) {
    let a;a=codexClient(async()=>{
      if(started)notify(a,"item/started",{threadId:"thread-existing",turnId:"started",item:{type:"contextCompaction",id:"started-item"}});
      throw Object.assign(Error("cannot confirm non-execution"),{rpcError:{code:started?-32602:-32603}});
    });
    await assert.rejects(a.executeCommand({name:"compact",nativeId:"thread-existing",timeoutMs:100}),e=>e.errorInfo?.executionEnded!==true);
  }
});

test("Relay frees a validation-rejected compaction and permits a later command on the same session", async t => {
  let calls=0;
  const f=await fixture(t,{noModelCalls:false,createCodex:options=>{
    const a=codexClient(async()=>{
      calls++;
      if(calls===1)throw Object.assign(Error("invalid compact params"),{rpcError:{code:-32602}});
      compactEvents(a,"native-existing","second-compact");return {};
    });
    a.start=async()=>{};a.initialize=async()=>{};a.threadResume=async({threadId})=>{a.currentThreadId=threadId;return {thread:{id:threadId}};};
    a.onEvent=options.onEvent;a.close=async()=>({exited:true,processExitConfirmed:true});return a;
  }});
  const session=f.relay.createSession({engine:"codex",project:f.root});bind(session);
  const request=()=>f.relay.executeNativeCommand(session.id,{engine:"codex",command:"compact",expectedBinding:f.relay.listNativeCommands({engine:"codex",sessionId:session.id}).binding});
  const rejected=await request();assert.equal(rejected.command.status,"failed");
  assert.equal(session.messages.at(-1).executionEnded,true);assert.equal(session.busy,false);assert.equal(f.relay.getJob(session.id),null);assert.equal(session.stopState,null);
  assert.equal((await request()).command.status,"completed");assert.equal(calls,2);
});
