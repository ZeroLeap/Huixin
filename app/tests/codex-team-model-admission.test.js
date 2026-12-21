"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { waitUntil } = require("./helpers");

function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "mh-team-model-"));
  const calls = { turns: [], resumes: [], starts: 0 };
  const relay = createRelay({ dataDir: path.join(project, "data"), libraryHome: project, skillRoots: [], mcpSources: [], modelSourceVault: createMemoryVault(),
    nativeHistory: { home: project, roots: { codex: [] } }, resolveEngines: () => [{ id: "codex", found: true }],
    artifactTimer: false, schedules: { timer: false }, createCodex: () => ({
      async start() {}, async initialize() {}, async close() {},
      async threadStart() { calls.starts++; return { thread: { id: "native-thread" } }; },
      async threadResume(params) { calls.resumes.push(params.model); return { thread: { id: params.threadId } }; },
      async runTurn(params) {
        calls.turns.push(params.model);
        return { status: "completed", text: "done", turnId: "t", completed: {status:"completed"} };
      },
    }),
  });
  createAppServer({relay, publicDir: project, port: 0});
  relay.store.state.settings.autoCollectArtifacts = false;
  relay.registry.modelDiscoveryState = () => ({status:"not_started",canDiscover:true});
  relay.registry.modelResolutionKnown = () => true;
  const member = {id:"m_role01", name:"后端", role:"审核", engine:"codex", model:"rejected", executionMode:"read-only"};
  const {space} = relay.createSpace({name:"合成团队",folders:[project],members:[member]});
  const session = relay.createSession({engine:"codex",project,spaceId:space.id,memberId:member.id});
  const refresh = (rows, extra = {}) => {
    relay.registry.models = async () => ({engineId:"codex", protocol:"codex", models:rows, catalogSource:"codex-model-list-rpc",
      catalogScope:"project", complete:true, error:null, ...extra});
    return relay.refreshModels("codex", {project});
  };
  t.after(async () => {
    await relay.close();
    assert.equal(path.dirname(project),path.resolve(os.tmpdir()));
    fs.rmSync(project,{recursive:true,force:true});
  });
  return {relay,session,member,space,project,calls,refresh};
}
const rejected = code => err => err.statusCode === 409 && err.code === code;

test("complete fresh project RPC list gates frozen team member dispatch and workflow creation before a turn",async t => {
  const {relay,session,member,space,calls,refresh} = fixture(t);
  await refresh([{id:"available",isDefault:true}]);
  assert.throws(() => relay.enqueueTask({sessionId:session.id,text:"hello"}), rejected("TEAM_MODEL_NOT_LISTED"));
  await assert.rejects(relay.send(session.id,"hello"), rejected("TEAM_MODEL_NOT_LISTED"));
  assert.throws(() => relay.createWorkflow({sessionId:session.id,steps:[{memberId:member.id,text:"hello",engine:"codex"}]}), rejected("TEAM_MODEL_NOT_LISTED"));
  assert.deepEqual(calls.turns,[]);
  assert.equal(session.messages.length,0);
  relay.patchSpace(space.id,{members:[{...member,model:"available"}]});
  await relay.send(session.id,"hello");
  assert.deepEqual(calls.turns,["available"]);
});

test("workflows in a personal project enforce team choices without disabling personal custom models",async t => {
  const {relay,project,refresh,calls} = fixture(t);
  const personal = relay.createSession({engine:"codex",project,spaceId:null,model:"custom"});
  await refresh([{id:"listed"}]);
  assert.throws(() => relay.createWorkflow({sessionId:personal.id,steps:[{engine:"codex",model:"custom",text:"team"}]}),rejected("TEAM_MODEL_NOT_LISTED"));
  await relay.send(personal.id,"personal",{model:"custom"});
  assert.deepEqual(calls.turns,["custom"]);
});

test("same-thread rejection can only resume on default with a different declared model",async t => {
  const {relay,space,member,session,calls,refresh} = fixture(t);
  relay.patchSpace(space.id,{members:[{...member,model:null}]});
  session.nativeIds.codex = session.nativeId = "native-thread";
  session.messages.push({id:"legacy",role:"agent",status:"failed",engine:"codex",nativeId:"native-thread",requestedModel:"rejected",
    error:JSON.stringify({error:{code:"model_not_found",subreason:"model_not_in_accessible_catalog"}})});
  session.messages.push({id:"unrelated",role:"agent",status:"interrupted",engine:"codex",nativeId:"native-thread",text:""});
  for (const models of [[],[{id:"rejected",isDefault:true}],[{id:"ok"}],[{id:"a",isDefault:true},{id:"b",isDefault:true}]]) {
    await refresh(models);
    await assert.rejects(relay.send(session.id,"continue"), rejected("MODEL_UNAVAILABLE"));
  }
  assert.equal(session.messages.length,2);
  assert.deepEqual(calls.turns,[]);
  await refresh([{id:"new-default",isDefault:true}]);
  await relay.send(session.id,"continue");
  assert.deepEqual(calls.resumes,["new-default"]);
  assert.deepEqual(calls.turns,["new-default"]);
  assert.equal(session.model,null);
  assert.equal(session.messages.at(-1).requestedModel,null);
});

test("queued team task rechecks model after admission; duplicate receipt never creates a second attempt", async t => {
  const {relay,session,calls,refresh} = fixture(t);
  const canRun = relay.canRunTask;
  relay.canRunTask = () => false;
  await refresh([{id:"rejected"}]);
  const request = {sessionId:session.id,text:"queued",clientRequestId:"fixed"};
  const queued = relay.enqueueTask(request);
  await refresh([{id:"replacement"}]);
  assert.equal(relay.enqueueTask(request).id,queued.id);
  relay.canRunTask = canRun;
  relay._backendServices.scheduler.kick();
  await waitUntil(() => relay.getTask(queued.id).status === "failed");
  assert.equal(relay.getTask(queued.id).errorCode,"TEAM_MODEL_NOT_LISTED");
  assert.deepEqual(calls.turns,[]);
});

test("confirmed empty native list rejects a team pin but a fresh thread still supports native default", async t => {
  const {relay,session,space,member,calls,refresh} = fixture(t);
  const catalog = await refresh([]);
  assert.equal(catalog.discovery.status,"empty");
  assert.equal(catalog.error,null);
  assert.throws(() => relay.enqueueTask({sessionId:session.id,text:"hello"}),rejected("TEAM_MODEL_NOT_LISTED"));
  assert.deepEqual(calls.turns,[]);
  relay.patchSpace(space.id,{members:[{...member,model:null}]});
  await relay.send(session.id,"hello");
  assert.deepEqual(calls.turns,[undefined]);
});

test("workflow dispatch before task creation marks only the unavailable step; completed siblings keep their results",async t => {
  const {relay,session,calls,refresh} = fixture(t);
  const flow = relay.createWorkflow({sessionId:session.id,steps:["finished","removed"].map(model =>
    ({engine:"codex",model,text:model,group:"peers",executionMode:"read-only"}))});
  const stored = relay.store.state.workflows[flow.id];
  stored.steps[0].status = "completed";
  await refresh([{id:"available",isDefault:true}]);
  assert.throws(() => relay.startWorkflow(flow.id),rejected("TEAM_MODEL_NOT_LISTED"));
  const paused = relay.getWorkflow(flow.id);
  assert.equal(paused.status,"paused");
  assert.equal(paused.currentStep,1);
  assert.equal(paused.steps[0].status,"completed");
  assert.equal(paused.steps[1].status,"paused");
  assert.equal(paused.steps[1].errorCode,"TEAM_MODEL_NOT_LISTED");
  assert.equal(paused.steps[1].taskId,null);
  const fixed = relay.patchWorkflowStep(flow.id,1,{model:"available"});
  assert.equal(fixed.steps[1].errorCode,undefined);
  relay.resumeWorkflow(flow.id);
  await waitUntil(() => relay.getWorkflow(flow.id).status === "completed");
  assert.deepEqual(calls.turns,["available"]);
});
