"use strict";
// Only temporary application data and in-process synthetic adapters/scanners.
// No CLI, prewarm, auth, real sessions, listener, installer, or model network.
const {test}=require("node:test"),assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {Readable}=require("node:stream");
const {createRelay}=require("../lib/relay"),{createMemoryVault}=require("../lib/model-sources");
const {createAppServer}=require("../lib/http");
const {attachDefaultWorkspace}=require("../lib/default-workspace");
const {waitUntil}=require("./helpers");
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mh-default-workspace-")),dataDir=path.join(dir,"data"),configured=path.join(dir,"configured");fs.mkdirSync(configured);
 let relay;
 t.after(async()=>{await relay?.close();assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));assert.match(path.basename(dir),/^mh-default-workspace-/);fs.rmSync(dir,{recursive:true,force:true});assert.equal(scans,0,"No scanner/prewarm invocation");assert.equal(credentialReads,0,"No credential read");});
 const created=[],turns=[];let serial=0,scans=0,credentialReads=0;
 const noScan=async()=>{scans++;throw Error("NO_SCAN");};
 const scanner={peek:()=>[],commandFor:()=>"synthetic-never-executed",status:()=>({}),subscribe:()=>()=>{},close:async()=>{},scan:noScan,scanHarnessesAsync:noScan};
 const vault=createMemoryVault();vault.get=async()=>{credentialReads++;throw Error("NO_CREDENTIAL_READ");};
 relay=createRelay({dataDir,modelSourceVault:vault,engineScanner:scanner,harnessScanner:scanner,resolveEngines:()=>[],skillRoots:[],mcpSources:[],artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},libraryHome:path.join(dir,"empty-home"),nativeHistory:{home:path.join(dir,"empty-home"),roots:{codex:[],grok:[],claude:[],kimi:[],pi:[],kimi2:[],dsh:[]}},
 createCodex(options){created.push(options);const a={id:"synthetic-native-"+(++serial),async start(){},async initialize(){},async threadStart(){return{thread:{id:a.id}};},async threadResume(p){a.id=p.threadId;return{thread:{id:a.id}};},async runTurn(input){turns.push({cwd:options.cwd,mode:options.executionMode,model:options.model,effort:options.effort,input});return{text:"Synthetic completion",status:"completed",completed:{status:"completed"},turnId:"turn-"+turns.length};},async close(){}};return a;}});
 relay.patchSettings({autoCollectArtifacts:false,maxConcurrentTasks:4,maxConcurrentPerEngine:4});
 return {relay,dir,dataDir,configured,created,turns};
}
const projectOf=value=>value&&value.project||value;

test("explicit default-workspace action creates one ordinary shared project only on demand",async t=>{
 const h=fixture(t),cwd=path.join(h.dataDir,"workspaces","default");
 assert.equal(fs.existsSync(cwd),false);assert.deepEqual(Object.keys(h.relay.store.state.projects),[]);
 const a=projectOf(await h.relay.ensureDefaultWorkspace()),b=projectOf(await h.relay.ensureDefaultWorkspace());
 assert.equal(a.path,cwd);assert.equal(b.id,a.id);assert.equal(fs.statSync(cwd).isDirectory(),true);
 assert.equal(Object.keys(h.relay.store.state.projects).length,1);assert.equal(h.relay.store.state.settings.defaultProject,null);
 assert.equal(Object.hasOwn(a,"projectMode"),false);assert.equal(h.created.length,0);
});

test("two concurrent explicit requests return the same registered project and preserve a user label",async t=>{
 const h=fixture(t),cwd=path.join(h.dataDir,"workspaces","default");fs.mkdirSync(cwd,{recursive:true});
 const original=h.relay.createProject({path:cwd,label:"Existing synthetic label"});
 const rows=await Promise.all([h.relay.ensureDefaultWorkspace(),h.relay.ensureDefaultWorkspace()]);
 for(const value of rows){assert.equal(projectOf(value).id,original.id);assert.equal(projectOf(value).label,"Existing synthetic label");}
 assert.equal(Object.keys(h.relay.store.state.projects).length,1);assert.equal(h.created.length,0);
});

test("configured default directory wins exactly and is registered without replacing the setting",async t=>{
 const h=fixture(t);h.relay.patchSettings({defaultProject:h.configured});
 const project=projectOf(await h.relay.ensureDefaultWorkspace());assert.equal(project.path,h.configured);
 assert.equal(h.relay.store.state.settings.defaultProject,h.configured);
 assert.equal(fs.existsSync(path.join(h.dataDir,"workspaces","default")),false);
 assert.equal(h.created.length,0);
});

test("missing or non-directory configured default fails without fallback creation or project registration",async t=>{
 const h=fixture(t),file=path.join(h.dir,"regular-file");fs.writeFileSync(file,"synthetic");
 for(const configured of [path.join(h.dir,"missing"),file]){
  h.relay.patchSettings({defaultProject:configured});
  await assert.rejects(async()=>h.relay.ensureDefaultWorkspace(),error=>[400,404,409].includes(error.statusCode));
  assert.equal(h.relay.store.state.settings.defaultProject,configured);assert.equal(Object.keys(h.relay.store.state.projects).length,0);
  assert.equal(fs.existsSync(path.join(h.dataDir,"workspaces","default")),false);
 }
});

test("choosing the ordinary default project leaves existing sessions, queued attempts, source metadata and permission preferences unchanged",async t=>{
 const h=fixture(t),s=h.relay.createSession({engine:"codex",project:h.configured,model:"synthetic-model",effort:"high",executionMode:"full"});s.busy=true;
 const task=h.relay.enqueueTask({sessionId:s.id,text:"Synthetic queued input",clientRequestId:"synthetic-queued"});
 await waitUntil(()=>h.relay.getTask(task.id).queueReason?.code==="session-busy",1000);
 const before=JSON.stringify({sessions:h.relay.store.state.sessions,tasks:h.relay.store.state.tasks,connections:h.relay.store.state.connections,settings:h.relay.store.state.settings});
 await h.relay.ensureDefaultWorkspace();
 assert.equal(JSON.stringify({sessions:h.relay.store.state.sessions,tasks:h.relay.store.state.tasks,connections:h.relay.store.state.connections,settings:h.relay.store.state.settings}),before);
 assert.equal(h.relay.getTask(task.id).status,"queued");assert.equal(h.created.length,0);
});

test("a normal task in the returned project uses its exact cwd and retains chosen model, effort and permissions",async t=>{
 const h=fixture(t),project=projectOf(await h.relay.ensureDefaultWorkspace());
 const s=h.relay.createSession({engine:"codex",project:project.path,model:"synthetic-model",effort:"high",executionMode:"project"});
 const task=h.relay.enqueueTask({sessionId:s.id,text:"Synthetic new task"});await waitUntil(()=>h.relay.getTask(task.id).status==="completed",2000);
 assert.equal(h.turns.length,1);assert.equal(h.turns[0].cwd,project.path);assert.equal(h.turns[0].model,"synthetic-model");assert.equal(h.turns[0].effort,"high");assert.equal(h.turns[0].mode,"project");
 assert.equal(s.project,project.path);assert.equal(Object.hasOwn(s,"projectMode"),false);
});

function httpFixture(relay){
 const server=createAppServer({relay,port:19999});server.address=()=>({port:19999});const handler=server.listeners("request")[0];
 return async function request(body={},options={}){
  const req=Readable.from([Buffer.from(JSON.stringify(body))]);req.url="/api/projects/default-workspace"+(options.query||"");req.method=options.method||"POST";
  req.headers={host:"127.0.0.1:19999",origin:"http://127.0.0.1:19999","content-type":"application/json",...options.headers};req.socket={remoteAddress:"127.0.0.1"};
  let status,payload;await handler(req,{setHeader(){},writeHead(s){status=s;},end(value){payload=value;}});
  let bodyValue=null;if(payload){try{bodyValue=JSON.parse(String(payload));}catch(_){bodyValue=String(payload);}}
  return {status,body:bodyValue};
 };
}

test("HTTP default-workspace accepts only explicit same-origin POST empty object and cannot inject a path, command or settings",async t=>{
 const h=fixture(t),request=httpFixture(h.relay);
 for(const body of [null,[],"",{project:h.configured},{path:h.configured},{command:"never"},{defaultProject:h.configured},{projectMode:"none"}]){
  assert.equal((await request(body)).status,400);
 }
 assert.equal((await request({}, {method:"GET"})).status,200);
 assert.equal((await request({}, {method:"DELETE"})).status,405);
 assert.equal((await request({}, {query:"?project=untrusted"})).status,400);
 assert.equal((await request({}, {headers:{origin:"https://untrusted.invalid"}})).status,403);
 assert.equal((await request({}, {headers:{origin:undefined}})).status,403);
 assert.equal(Object.keys(h.relay.store.state.projects).length,0);assert.equal(h.created.length,0);
 const [a,b]=await Promise.all([request(),request()]);assert.equal(a.status,200);assert.equal(b.status,200);
 assert.equal(a.body.project.id,b.body.project.id);assert.equal(a.body.project.path,path.join(h.dataDir,"workspaces","default"));
 assert.equal(Object.keys(h.relay.store.state.projects).length,1);assert.equal(h.created.length,0);
});

test("an existing archived default project fails without silently restoring or relabelling it",async t=>{
 const h=fixture(t),cwd=path.join(h.dataDir,"workspaces","default");fs.mkdirSync(cwd,{recursive:true});
 const project=h.relay.createProject({path:cwd,label:"Archived synthetic label"});h.relay.patchProject(project.id,{archived:true});
 const before=JSON.stringify({project:h.relay.store.state.projects[project.id],settings:h.relay.store.state.settings});
 await assert.rejects(async()=>h.relay.ensureDefaultWorkspace(),error=>error.statusCode===409);
 assert.equal(JSON.stringify({project:h.relay.store.state.projects[project.id],settings:h.relay.store.state.settings}),before);
 assert.equal(h.created.length,0);
});

for(const component of ["workspaces","default"])test("fallback rejects a "+component+" junction without writing into its external target",async t=>{
 const h=fixture(t),target=path.join(h.dir,"external-target");fs.mkdirSync(target);fs.writeFileSync(path.join(target,"sentinel.txt"),"Synthetic untouched target");
 const link=component==="workspaces"?path.join(h.dataDir,"workspaces"):path.join(h.dataDir,"workspaces","default");
 fs.mkdirSync(path.dirname(link),{recursive:true});fs.symlinkSync(target,link,"junction");
 await assert.rejects(async()=>h.relay.ensureDefaultWorkspace(),error=>error.statusCode===409);
 assert.deepEqual(fs.readdirSync(target),["sentinel.txt"]);assert.equal(fs.readFileSync(path.join(target,"sentinel.txt"),"utf8"),"Synthetic untouched target");
 assert.equal(Object.keys(h.relay.store.state.projects).length,0);assert.equal(h.relay.store.state.settings.defaultProject,null);
});

test("default-workspace helper accepts a trusted root junction; full Relay junction startup remains an existing unsupported boundary",t=>{
 // Test this helper's root contract independently. Full createRelay(alias) is
 // rejected earlier by existing session-deletion.ensureRoot; its failure TAP
 // is retained as relay-junction-startup-existing-boundary.tap, not hidden.
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mh-default-workspace-")),actual=path.join(dir,"actual"),alias=path.join(dir,"alias");
 t.after(()=>{assert.equal(path.dirname(dir),path.resolve(os.tmpdir()));assert.match(path.basename(dir),/^mh-default-workspace-/);fs.rmSync(dir,{recursive:true,force:true});});
 fs.mkdirSync(actual);fs.symlinkSync(actual,alias,"junction");
 const relay={store:{dataDir:alias,state:{settings:{defaultProject:null},projects:{}}},createProject(body){const project={id:"synthetic-project",...body};this.store.state.projects[project.id]=project;return project;}};
 attachDefaultWorkspace(relay);const project=projectOf(relay.ensureDefaultWorkspace());
 assert.equal(fs.realpathSync(project.path),path.join(fs.realpathSync(actual),"workspaces","default"));
 assert.equal(fs.statSync(project.path).isDirectory(),true);assert.equal(Object.keys(relay.store.state.projects).length,1);
 assert.equal(relay.store.state.settings.defaultProject,null);
});

test("a later explicit action reads the newly configured default instead of retaining an earlier choice",async t=>{
 const h=fixture(t),other=path.join(h.dir,"other-configured");fs.mkdirSync(other);
 h.relay.patchSettings({defaultProject:h.configured});const first=projectOf(await h.relay.ensureDefaultWorkspace());
 h.relay.patchSettings({defaultProject:other});const second=projectOf(await h.relay.ensureDefaultWorkspace());
 assert.equal(first.path,h.configured);assert.equal(second.path,other);assert.notEqual(first.id,second.id);
 assert.equal(h.relay.store.state.settings.defaultProject,other);assert.equal(Object.keys(h.relay.store.state.projects).length,2);
 assert.equal(fs.existsSync(path.join(h.dataDir,"workspaces","default")),false);assert.equal(h.created.length,0);
});


test("read-only default metadata does not create directories, register projects, or mutate defaults",async t=>{
 const h=fixture(t),request=httpFixture(h.relay),before=JSON.stringify(h.relay.store.state);
 const metadata=h.relay.defaultWorkspaceInfo();
 assert.deepEqual(metadata,{workingDirectory:path.join(h.dataDir,"workspaces","default"),configuredDefault:null});
 const response=await request({}, {method:"GET"});assert.equal(response.status,200);assert.deepEqual(response.body,metadata);
 assert.equal(JSON.stringify(h.relay.store.state),before);assert.equal(fs.existsSync(metadata.workingDirectory),false);
 h.relay.patchSettings({defaultProject:h.configured});
 assert.deepEqual(h.relay.defaultWorkspaceInfo(),{workingDirectory:h.configured,configuredDefault:h.configured});
 assert.equal(Object.keys(h.relay.store.state.projects).length,0);assert.equal(h.created.length,0);
 for(const bad of [42,"relative",{}," "]){h.relay.store.state.settings.defaultProject=bad;assert.throws(()=>h.relay.defaultWorkspaceInfo(),error=>error.statusCode===400);}
 assert.equal(fs.existsSync(metadata.workingDirectory),false);
});
