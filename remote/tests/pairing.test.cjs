'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const {createRemoteServer}=require('../server.cjs');
const {createBridge}=require('../bridge.cjs');
const relayRoot=process.env.MH_RELAY_TEST_ROOT || path.resolve(__dirname,'../..'); // the backend lives in this repository's app/
const {createRemoteControl}=require(path.join(relayRoot,'app/lib/remote-control.js'));
const mobileToken='mobile_'+ 'M'.repeat(48),deviceToken='device_'+ 'D'.repeat(48);
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));
const close=s=>new Promise(r=>{s.closeAllConnections();s.close(r);});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function setup(t,extra={}) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'mh-pairing-'));
  const state={id:'share',engine:'codex',messages:[{id:'a',role:'agent',status:'completed',text:'shared result'}]};
  const posts=[];
  const local=http.createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.method==='GET'&&req.url==='/api/sessions/share'){res.end(JSON.stringify(state));return;}
    if(req.method==='POST'&&req.url==='/api/sessions/share/messages') {let body='';for await(const p of req)body+=p;posts.push(JSON.parse(body));res.statusCode=202;res.end('{"task":{"id":"task_1"}}');return;}
    res.statusCode=404;res.end('{}');
  });
  await listen(local);
  const remote=createRemoteServer({mobileToken,deviceToken,publicOrigin:'http://127.0.0.1:0',insecureLocalTest:true,dataDir:path.join(dir,'server'),...extra});
  await listen(remote);const origin=remote.remote.publicOrigin;
  const opts={dataDir:path.join(dir,'desktop'),localUrl:()=>`http://127.0.0.1:${local.address().port}`,createBridge,getSession:id=>{assert.equal(id,'share');return state;},insecureLocalTest:true,pollMs:20};
  const manager=createRemoteControl(opts);
  const config={serverUrl:origin,deviceToken,sessionIds:['share']};
  async function request(route,method='GET',body,headers={}) {
    const r=await fetch(origin+route,{method,headers:{...(method==='POST'?{Origin:origin,'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
    return {status:r.status,data:await r.json(),cookie:r.headers.get('set-cookie')?.split(';')[0]};
  }
  t.after(async()=>{await manager.close();await close(local);await close(remote);assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));assert.ok(path.basename(dir).startsWith('mh-pairing-'));await fs.rm(dir,{recursive:true,force:true});});
  return {dir,local,remote,origin,manager,opts,config,request,posts};
}
test('desktop manager connects, one-time phone pairing executes through actual HTTP bridge, no credentials persisted',async t=>{
  const f=await setup(t);assert.equal(f.manager.status().credentialRequired,true);
  const connected=await f.manager.connect(f.config);assert.equal(connected.online,true);assert.equal(connected.state,'connected');
  const pair=await f.manager.pairing();assert.match(pair.code,/^[A-HJ-NP-Z2-9]{10}$/);
  const login=await f.request('/remote/pairing/redeem','POST',{code:pair.code.toLowerCase()});assert.equal(login.status,200);assert.equal(login.data.authenticated,true);
  assert.equal((await f.request('/remote/pairing/redeem','POST',{code:pair.code})).status,401);
  const headers={cookie:login.cookie,'X-CSRF-Token':login.data.csrf};
  const snapshot=(await f.request('/remote/snapshot','GET',undefined,headers)).data;
  const submitted=await f.request('/remote/commands','POST',{clientRequestId:'phone_pair',type:'send',sessionId:'share',generation:snapshot.sessions[0].generation,text:'phone task'},headers);
  assert.equal(submitted.status,202);
  let status;
  for(let i=0;i<80;i++){await delay(20);status=(await f.request('/remote/commands/'+submitted.data.command.id,'GET',undefined,headers)).data.command.status;if(status==='succeeded')break;}
  assert.equal(status,'succeeded');assert.equal(f.posts.length,1);
  const configText=await fs.readFile(path.join(f.dir,'desktop','connection.json'),'utf8');assert.deepEqual(JSON.parse(configText),{serverUrl:f.origin,sessionIds:['share']});
  for(const sub of ['desktop','server'])for(const name of await fs.readdir(path.join(f.dir,sub))){const contents=await fs.readFile(path.join(f.dir,sub,name),'utf8');for(const secret of [mobileToken,deviceToken,pair.code])assert.ok(!contents.includes(secret));}
  assert.ok(!JSON.stringify(f.manager.status()).includes(pair.code));
  await f.manager.disconnect();assert.equal(f.manager.status().credentialRequired,true);assert.equal((await f.request('/remote/session','GET',undefined,headers)).data.authenticated,false);
});
test('pairing requires Origin, rotates previous code, expires and is rate limited',async t=>{
  const f=await setup(t,{pairingTtlMs:100});await f.manager.connect(f.config);
  const first=await f.manager.pairing(),second=await f.manager.pairing();
  assert.equal((await f.request('/remote/pairing/redeem','POST',{code:first.code})).status,401);
  assert.equal((await f.request('/remote/pairing/redeem','POST',{code:second.code},{Origin:'https://evil.invalid'})).status,403);
  await delay(130);assert.equal((await f.request('/remote/pairing/redeem','POST',{code:second.code})).status,401);
  let last;for(let i=0;i<12;i++)last=await f.request('/remote/pairing/redeem','POST',{code:'AAAAAAAAAA'});assert.equal(last.status,429);
});
test('restart restores only non-secret preferences, performs no network or automatic bridge start',async t=>{
  const f=await setup(t);await f.manager.connect(f.config);await f.manager.disconnect();
  let created=0;const restored=createRemoteControl({...f.opts,createBridge(){created++;throw Error('must_not_start');}});t.after(()=>restored.close());
  assert.equal(restored.status().state,'disconnected');assert.equal(restored.status().online,false);assert.equal(restored.status().credentialRequired,true);assert.equal(restored.status().serverUrl,f.origin);assert.deepEqual(restored.status().sessionIds,['share']);assert.equal(created,0);
  await assert.rejects(restored.connect({serverUrl:f.origin,sessionIds:['share']}),/invalid_device_token/);
});
test('disconnect invalidates unused pairing codes and a revoked cookie cannot finish a slow command after reconnect',async t=>{
  const f=await setup(t);await f.manager.connect(f.config);let pair=await f.manager.pairing();const login=await f.request('/remote/pairing/redeem','POST',{code:pair.code});const headers={cookie:login.cookie,'X-CSRF-Token':login.data.csrf};
  const snapshot=(await f.request('/remote/snapshot','GET',undefined,headers)).data;
  const payload=JSON.stringify({clientRequestId:'slow_revoked',type:'send',sessionId:'share',generation:snapshot.sessions[0].generation,text:'must not run'});
  let finish;
  const response=new Promise((resolve,reject)=>{
    const req=http.request(f.origin+'/remote/commands',{method:'POST',headers:{Origin:f.origin,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),...headers}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});
    req.on('error',reject);req.write(payload.slice(0,20));finish=()=>req.end(payload.slice(20));
  });
  await delay(20);pair=await f.manager.pairing();await f.manager.disconnect();await f.manager.connect(f.config);
  assert.equal((await f.request('/remote/pairing/redeem','POST',{code:pair.code})).status,401);
  finish();assert.equal(await response,401);await delay(60);assert.equal(f.posts.length,0);
});
