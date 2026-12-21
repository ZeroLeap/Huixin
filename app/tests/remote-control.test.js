"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs/promises"),path=require("node:path"),os=require("node:os"),http=require("node:http");
const {createRemoteControl}=require("../lib/remote-control");
test("concurrent connects and disconnect drain the old bridge before replacement, reject stale result",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mh-manager-race-"));
  const server=http.createServer(async(req,res)=>{for await(const p of req){}res.setHeader('Content-Type','application/json');res.end('{}');});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin=`http://127.0.0.1:${server.address().port}`;
  let active=0,maxActive=0,created=0,release;
  const manager=createRemoteControl({dataDir:dir,localUrl:()=>origin,insecureLocalTest:true,getSession:()=>({}),pollMs:100000,
    createBridge(){created++;active++;maxActive=Math.max(maxActive,active);let stopped=false;const first=created===1;let pending;
      return {tick(){if(first&&!stopped){pending=new Promise(r=>{release=r;});return pending;}return Promise.resolve();},async stop(){if(stopped)return;stopped=true;if(release)release();await pending;active--;}};
    }});
  t.after(async()=>{await manager.close();server.closeAllConnections();await new Promise(r=>server.close(r));assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('mh-manager-race-'));await fs.rm(dir,{recursive:true,force:true});});
  const config={serverUrl:origin,deviceToken:'X'.repeat(48),sessionIds:['s']};
  const first=manager.connect(config);const firstResult=first.catch(e=>e.message);
  while(!release)await new Promise(r=>setTimeout(r,1));
  const second=manager.connect(config);assert.equal(await firstResult,'remote_operation_superseded');assert.equal((await second).state,'connected');assert.equal(maxActive,1);assert.equal(created,2);
  await manager.disconnect();assert.equal(active,0);assert.equal(manager.status().online,false);
});
test("closing is idempotent and never persists device credentials",async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"mh-manager-close-"));
  const manager=createRemoteControl({dataDir:dir,localUrl:()=>"http://127.0.0.1:1",createBridge(){throw Error('unused');},getSession(){}});
  t.after(()=>{assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('mh-manager-close-'));return fs.rm(dir,{recursive:true,force:true});});await manager.close();await manager.close();
  await assert.rejects(manager.connect({serverUrl:'https://example.invalid',deviceToken:'x'.repeat(48),sessionIds:['s']}),/remote_control_closed/);
  assert.equal(manager.status().credentialRequired,true);assert.equal((await fs.readdir(dir)).length,0);
});
