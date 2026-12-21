"use strict";
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),{fork}=require("node:child_process");
const {createStore,fileOf,lastGoodOf,loadState,emptyState}=require("../lib/store");
const cleanups=new WeakMap();
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),"mh-store-owner-"));cleanups.set(t,[]);t.after(async()=>{for(const close of cleanups.get(t).reverse())await close();assert.equal(path.dirname(path.resolve(root)),path.resolve(os.tmpdir()));assert.match(path.basename(root),/^mh-store-owner-/);fs.rmSync(root,{recursive:true,force:true});});return root;}
function cleanup(t,store){cleanups.get(t).push(()=>store.close?.());return store;}
function worker(t,root,port=0){const child=fork(path.join(__dirname,"fixtures/store-owned-worker.cjs"),[root,String(port)],{windowsHide:true,execArgv:[],stdio:["ignore","pipe","pipe","ipc"]});const messages=[];let stderr="";child.stderr.on("data",c=>stderr+=c);child.on("message",m=>messages.push(m));cleanups.get(t).push(async()=>{if(child.exitCode===null&&child.signalCode===null){if(child.connected)child.send({op:"close"},()=>{});let timer;try{await Promise.race([new Promise(r=>child.once("exit",r)),new Promise(r=>{timer=setTimeout(()=>{child.kill();child.once("exit",r);},1000);})]);}finally{clearTimeout(timer);}}});return{child,messages,get stderr(){return stderr;},async next(type){const types=Array.isArray(type)?type:[type];for(let i=0;i<600;i++){const at=messages.findIndex(m=>types.includes(m.type));if(at>=0)return messages.splice(at,1)[0];if(child.exitCode!==null||child.signalCode!==null)throw Error(stderr||"worker exited");await new Promise(r=>setTimeout(r,5));}throw Error("fixture worker response timeout: "+types.join("/"));},send(body){child.send(body);}};}

test("ownership is exclusive before state load/migration and closed writers cannot save stale snapshots",t=>{
 const root=fixture(t),first=cleanup(t,createStore(root));first.state.settings.theme="dark";first.save();const raw=fs.readFileSync(fileOf(root),"utf8");
 fs.writeFileSync(fileOf(root),"{ intentionally corrupt after owner loaded");
 assert.throws(()=>createStore(root),error=>error.code==="STORE_ALREADY_OWNED");fs.writeFileSync(fileOf(root),raw);
 first.close();const next=cleanup(t,createStore(root));next.state.settings.theme="light";next.save();
 first.state.settings.theme="stale";assert.throws(()=>first.save(),error=>error.code==="STORE_CLOSED");assert.throws(()=>first.saveAfterDeletion(),error=>error.code==="STORE_CLOSED");assert.equal(loadState(root).settings.theme,"light");
});

test("deferred startup writes nothing until activation and discarded failure cannot overwrite main or last-good",t=>{
 const root=fixture(t);fs.writeFileSync(fileOf(root),JSON.stringify(emptyState()));const initial=fs.readFileSync(fileOf(root));
 const store=cleanup(t,createStore(root,{deferWrites:true}));assert.equal(store.persistenceHealth().status,"initializing");store.state.settings.theme="stale-startup";store.save();
 assert.deepEqual(fs.readFileSync(fileOf(root)),initial);assert.equal(fs.existsSync(lastGoodOf(root)),false);
 store.discardPendingWrites();assert.throws(()=>store.save(),error=>error.code==="STORE_WRITES_DISCARDED");store.close();
 assert.deepEqual(fs.readFileSync(fileOf(root)),initial);assert.equal(fs.existsSync(lastGoodOf(root)),false);
 const fresh=cleanup(t,createStore(root,{deferWrites:true}));fresh.state.settings.theme="dark";fresh.activate();assert.equal(fresh.persistenceHealth().writable,true);assert.equal(loadState(root).settings.theme,"dark");
});

test("write failure suspends acceptance and ordinary writes until an explicit successful retry",t=>{
 const root=fixture(t);let failing=false;const io={...fs,writeFileSync(...args){if(failing)throw Object.assign(new Error("synthetic private path must stay private"),{code:"ENOSPC"});return fs.writeFileSync(...args);}};
 const store=cleanup(t,createStore(root,{persistenceFs:io}));store.state.settings.theme="dark";store.save();failing=true;store.state.settings.theme="light";
 assert.throws(()=>store.save(),error=>error.code==="STORE_DURABILITY_FAILED");assert.equal(store.persistenceHealth().status,"failed");assert.equal(store.persistenceHealth().writable,false);assert.equal(JSON.stringify(store.persistenceHealth()).includes("private path"),false);
 assert.throws(()=>store.assertWritable(),error=>error.code==="STORE_DURABILITY_FAILED");failing=false;assert.throws(()=>store.save(),error=>error.code==="STORE_DURABILITY_FAILED");assert.equal(loadState(root).settings.theme,"dark");
 store.retrySave();assert.equal(store.persistenceHealth().status,"healthy");assert.equal(loadState(root).settings.theme,"light");assert.equal(JSON.parse(fs.readFileSync(lastGoodOf(root))).settings.theme,"dark");
});

test("two processes using one directory on different ports cannot become concurrent writers",async t=>{
 const root=fixture(t),a=worker(t,root),ready=await a.next("ready");assert.notEqual(ready.port,8787);assert.notEqual(ready.port,8809);
 const b=worker(t,root);const blocked=await b.next(["failed","ready"]);assert.equal(blocked.code,"STORE_ALREADY_OWNED");
 a.send({op:"save",marker:"owned-task",theme:"dark"});await a.next("saved");a.send({op:"close"});await a.next("closed");
 const c=worker(t,root),reopened=await c.next("ready");const state=await(await fetch(`http://127.0.0.1:${reopened.port}`)).json();assert.deepEqual(state.sessions,["owned-task"]);assert.equal(state.theme,"dark");
});

test("simultaneous processes reclaim a proven-dead owner once and never steal the replacement",async t=>{
 const root=fixture(t),first=worker(t,root);await first.next("ready");const exit=new Promise(resolve=>first.child.once("exit",resolve));first.child.kill();await exit;
 const b=worker(t,root),c=worker(t,root),out=await Promise.all([b.next(["ready","failed"]),c.next(["ready","failed"])]);
 assert.equal(out.filter(item=>item.type==="ready").length,1);assert.equal(out.filter(item=>item.type==="failed").length,1);assert.ok(["STORE_ALREADY_OWNED","STORE_OWNER_UNCONFIRMED"].includes(out.find(item=>item.type==="failed").code));
 const winner=out[0].type==="ready"?b:c;winner.send({op:"save",marker:"replacement-owner"});await winner.next("saved");assert.ok(loadState(root).sessions["replacement-owner"]);
});

test("owner token replacement disables the old writer and close cannot remove the replacement metadata",t=>{
 const root=fixture(t),store=cleanup(t,createStore(root));store.save();const {LOCK_NAME}=require("../lib/store-ownership"),file=path.join(root,LOCK_NAME),record=JSON.parse(fs.readFileSync(file,"utf8"));record.token="f".repeat(64);fs.writeFileSync(file,JSON.stringify(record));
 store.state.settings.theme="stale";assert.throws(()=>store.save(),error=>error.code==="STORE_OWNERSHIP_LOST");assert.equal(store.persistenceHealth().writable,false);assert.throws(()=>store.close(),error=>error.code==="STORE_OWNERSHIP_LOST");assert.equal(JSON.parse(fs.readFileSync(file)).token,record.token);assert.notEqual(loadState(root).settings.theme,"stale");
});

test("incomplete ownership metadata fails closed and corrupt-state constructor releases its own lock",t=>{
 const root=fixture(t),{LOCK_NAME}=require("../lib/store-ownership"),lock=path.join(root,LOCK_NAME);fs.writeFileSync(lock,"");assert.throws(()=>createStore(root),error=>error.code==="STORE_OWNER_UNCONFIRMED");assert.equal(fs.readFileSync(lock,"utf8"),"");fs.unlinkSync(lock);
 fs.writeFileSync(fileOf(root),"{ bad state");assert.throws(()=>createStore(root),/损坏/);assert.equal(fs.existsSync(lock),false);
 fs.writeFileSync(fileOf(root),JSON.stringify(emptyState()));const recovered=cleanup(t,createStore(root));recovered.save();assert.equal(recovered.persistenceHealth().status,"healthy");
});

test("staging preserves exact UTF-8 snapshot bytes and a short newline write leaves the previous snapshot intact", t => {
  const { saveSnapshot } = require("../lib/store-persistence");
  const root = fixture(t);
  const state = { messages: [{ text: "团队 🧪\n\uD800".repeat(1024) }] };
  const expected = Buffer.from(JSON.stringify(state) + "\n", "utf8");
  saveSnapshot(root, state, false);
  assert.deepEqual(fs.readFileSync(fileOf(root)), expected);

  const shortWrite = { ...fs, writeSync() { return 0; } };
  assert.throws(() => saveSnapshot(root, { messages: [] }, true, shortWrite), { code: "EIO" });
  assert.deepEqual(fs.readdirSync(root), ["state.json"]);
  assert.deepEqual(fs.readFileSync(fileOf(root)), expected);
});

test("failed final rename leaves the previous complete generation recoverable from last-good",t=>{
 const root=fixture(t);let fail=false;const io={...fs,renameSync(from,to){if(fail&&to===fileOf(root))throw Object.assign(new Error("synthetic rename full"),{code:"ENOSPC"});return fs.renameSync(from,to);}};
 const store=cleanup(t,createStore(root,{persistenceFs:io}));store.state.settings.theme="dark";store.save();store.state.settings.theme="light";fail=true;assert.throws(()=>store.save(),error=>error.code==="STORE_DURABILITY_FAILED");assert.equal(fs.existsSync(fileOf(root)),false);assert.equal(loadState(root).settings.theme,"dark");
 store.close();const next=cleanup(t,createStore(root));assert.equal(next.state.settings.theme,"dark");next.save();assert.equal(loadState(root).settings.theme,"dark");
});

test("deletion retry never rotates unsanitized main back over the sanitized recovery copy",t=>{
 const root=fixture(t);let failMain=false;const io={...fs,renameSync(from,to){if(failMain&&to===fileOf(root))throw Object.assign(new Error("synthetic deletion rename"),{code:"ENOSPC"});return fs.renameSync(from,to);}};
 const store=cleanup(t,createStore(root,{persistenceFs:io}));store.state.sessions.deleted={id:"deleted",messages:[]};store.save();delete store.state.sessions.deleted;failMain=true;
 assert.throws(()=>store.saveAfterDeletion());assert.equal(JSON.parse(fs.readFileSync(lastGoodOf(root))).sessions.deleted,undefined);
 assert.throws(()=>store.retrySave());assert.equal(JSON.parse(fs.readFileSync(lastGoodOf(root))).sessions.deleted,undefined);
 fs.unlinkSync(fileOf(root));store.close();assert.equal(loadState(root).sessions.deleted,undefined);
});

test("listen failure after ownership acquisition discards staged startup writes and releases the directory",async t=>{
 const root=fixture(t),first=worker(t,root),ready=await first.next("ready"),secondDir=path.join(root,"second-data");fs.mkdirSync(secondDir);fs.writeFileSync(fileOf(secondDir),JSON.stringify(emptyState()));const baseline=fs.readFileSync(fileOf(secondDir));
 const second=worker(t,secondDir,ready.port);
 const exited=new Promise(resolve=>second.child.once("exit",resolve));
 const failed=await second.next("failed");
 assert.equal(failed.code,"EADDRINUSE");
 assert.equal(await exited,1);
 assert.equal(fs.existsSync(path.join(secondDir,require("../lib/store-ownership").LOCK_NAME)),false);
 assert.deepEqual(fs.readFileSync(fileOf(secondDir)),baseline);assert.equal(fs.existsSync(lastGoodOf(secondDir)),false);
 const reopened=cleanup(t,createStore(secondDir));reopened.save();assert.equal(reopened.persistenceHealth().writable,true);
});

function quietRelay(options){return require("../lib/relay").createRelay({...options,resolveEngines:()=>[],artifactTimer:false,schedules:{timer:false},projectMenu:{timer:false},skillRoots:[],mcpSources:[],integrationEnv:{},nativeHistory:{home:path.join(options.dataDir,"empty-home"),env:{},roots:{}},harnessScanner:{peek:()=>[],subscribe:()=>()=>{},status:()=>({scanning:false}),scanHarnessesAsync:async()=>[],async close(){}}});}

test("actual server entry discards failed listen state and normal activation closes/reopens durably",async t=>{
 const root=fixture(t),http=require("node:http"),blocker=http.createServer();await new Promise(r=>blocker.listen(0,"127.0.0.1",r));cleanups.get(t).push(async()=>{blocker.closeAllConnections();if(blocker.listening)await new Promise(r=>blocker.close(r));});
 fs.writeFileSync(fileOf(root),JSON.stringify(emptyState()));const baseline=fs.readFileSync(fileOf(root));const {startApplication}=require("../server");let rejectedRelay;
 const args={dataDir:root,publicDir:root,port:blocker.address().port,noModelCalls:true};
 await assert.rejects(startApplication(args,{createRelay:options=>(rejectedRelay=quietRelay(options))}),error=>error.code==="EADDRINUSE");assert.deepEqual(fs.readFileSync(fileOf(root)),baseline);assert.equal(fs.existsSync(lastGoodOf(root)),false);assert.equal(rejectedRelay.store.persistenceHealth().status,"closed");
 const service=await startApplication({...args,port:0},{createRelay:quietRelay});cleanups.get(t).push(async()=>{if(service.relay.store.persistenceHealth().status!=="closed")await service.relay.close();service.server.closeAllConnections();if(service.server.listening)await new Promise(r=>service.server.close(r));});
 assert.equal(service.relay.persistenceHealth().writable,true);service.relay.patchSettings({theme:"dark"});await service.relay.close();service.server.closeAllConnections();await new Promise(r=>service.server.close(r));
 const reopened=cleanup(t,createStore(root));assert.equal(reopened.state.settings.theme,"dark");
});

test("local launcher port failure uses discard teardown rather than saving the loaded snapshot",async t=>{
 const root=fixture(t),vm=require("node:vm"),{EventEmitter}=require("node:events"),appRoot=path.join(root,".mh-local-app"),dir=path.join(appRoot,"data");fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(path.join(root,"app/lib"),{recursive:true});fs.writeFileSync(path.join(root,"app/lib/relay.js"),"synthetic path marker");fs.writeFileSync(fileOf(dir),JSON.stringify(emptyState()));const before=fs.readFileSync(fileOf(dir));let relay,stderr="";
 const processFixture={argv:[process.execPath,path.resolve(__dirname,"../../tools/mh-local-app.cjs")],exitCode:undefined,stdout:{write(){}},stderr:{write(value){stderr+=value;}},on(){}};
 const nativeRequire=require;const fakeServer=()=>{const server=new EventEmitter();server.listening=false;server.listen=()=>queueMicrotask(()=>server.emit("error",Object.assign(Error("fixture occupied"),{code:"EADDRINUSE"})));server.closeRemoteControl=async()=>{};server.closeAllConnections=()=>{};return server;};
 const source=fs.readFileSync(path.resolve(__dirname,"../../tools/mh-local-app.cjs"),"utf8");
 vm.runInNewContext(source,{__dirname:path.join(root,"tools"),process:processFixture,require:name=>name===path.join(root,"app/lib/relay")?{createRelay:options=>(relay=quietRelay(options))}:name===path.join(root,"app/lib/http")?{createAppServer:fakeServer}:name===path.join(root,"app/lib/app-updater")?nativeRequire("../lib/app-updater"):nativeRequire(name)});
 for(let i=0;i<500&&processFixture.exitCode!==1;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(processFixture.exitCode,1);assert.match(stderr,/MH_PORT_8809_IN_USE/);assert.equal(relay.store.persistenceHealth().status,"closed");assert.deepEqual(fs.readFileSync(fileOf(dir)),before);assert.equal(fs.existsSync(lastGoodOf(dir)),false);
 cleanup(t,createStore(dir));
});

test("packaged host activation failure closes both ownership mechanisms without saving staged data",async t=>{
 const root=fixture(t),http=require("node:http"),{startHost}=require("../../desktop/packaged-host.cjs"),dir=path.join(root,"data");fs.mkdirSync(dir);fs.writeFileSync(fileOf(dir),JSON.stringify(emptyState()));const baseline=fs.readFileSync(fileOf(dir));let store,discarded=false;
 await assert.rejects(startHost({dataRoot:root,appRoot:root,createService(){store=createStore(dir,{deferWrites:true});store.state.settings.theme="staged-unaccepted";store.save();return{server:http.createServer(),activate(){throw Object.assign(Error("synthetic activation failed"),{code:"SYNTHETIC_ACTIVATION_FAILED"});},async close(options){discarded=options.discardWrites===true;store.discardPendingWrites();store.close();}};}}),error=>error.code==="SYNTHETIC_ACTIVATION_FAILED");
 assert.equal(discarded,true);assert.equal(store.persistenceHealth().status,"closed");assert.deepEqual(fs.readFileSync(fileOf(dir)),baseline);assert.equal(fs.existsSync(lastGoodOf(dir)),false);cleanup(t,createStore(dir));
});
