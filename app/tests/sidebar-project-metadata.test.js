"use strict";
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const appRoot=process.env.MH_PROJECT_EDIT_BACKEND_ROOT||path.resolve(__dirname,'..');
const {createRelay}=require(path.join(appRoot,'lib/relay')),{createAppServer}=require(path.join(appRoot,'lib/http'));
test('project edit metadata preserves cwd and prevents canonical duplicate registration without touching directories or engines',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mh-project-edit-')),project=path.join(dir,'NotCreated');let factories=0;
 const scanner={peek:()=>[],status:()=>({scanning:false}),subscribe:()=>()=>{},close:async()=>{},scan:async()=>[]};
 const relay=createRelay({dataDir:path.join(dir,'state'),noModelCalls:true,engineScanner:scanner,harnessScanner:scanner,skillRoots:[],mcpSources:[],artifactTimer:false,schedules:{timer:false},createCodex:()=>{factories++;throw Error('NO_ENGINE');}});
 const server=createAppServer({relay,publicDir:dir,port:0});await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 const request=async(method,route,body)=>{const r=await fetch(base+route,{method,headers:{'Content-Type':'application/json',Origin:base},...(body===undefined?{}:{body:JSON.stringify(body)})});return{status:r.status,body:await r.json()};};
 t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));await relay.close();assert.equal(factories,0);assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.match(path.basename(dir),/^mh-project-edit-/);fs.rmSync(dir,{recursive:true});});
 const first=await request('POST','/api/projects',{path:project,label:'Display'});assert.equal(first.status,201);assert.equal(fs.existsSync(project),false);
 const duplicate=await request('POST','/api/projects',{path:project+path.sep,label:'Duplicate'});assert.equal(duplicate.status,409);
 if(process.platform==='win32')assert.equal((await request('POST','/api/projects',{path:project.toUpperCase(),label:'Case duplicate'})).status,409);
 const updated=await request('PATCH','/api/projects/'+first.body.id,{label:'Edited'});assert.equal(updated.status,200);assert.equal(updated.body.path,project);assert.equal(updated.body.label,'Edited');
 assert.equal((await request('GET','/api/projects')).body.projects.length,1);assert.equal(Object.keys(relay.store.state.sessions).length,0);assert.equal(Object.keys(relay.store.state.tasks).length,0);assert.equal(fs.existsSync(project),false);
});
