'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {fail,fields,id,canonical,projectSession,validateCommand,checkTarget}=require('./lib/protocol.cjs');
const {createAppV2}=require('./lib/app-v2-server.cjs');
function createRemoteServer(options={}) {
  const env=process.env;
  const mobileToken=options.mobileToken||env.MH_REMOTE_MOBILE_TOKEN,deviceToken=options.deviceToken||env.MH_REMOTE_DEVICE_TOKEN;
  if(!mobileToken||!deviceToken||mobileToken.length<32||deviceToken.length<32||mobileToken===deviceToken) throw Error('Distinct mobile/device tokens of at least 32 characters required');
  let publicOrigin=options.publicOrigin||env.MH_REMOTE_PUBLIC_ORIGIN;
  const origin=new URL(publicOrigin); const insecureLocalTest=options.insecureLocalTest===true||env.MH_REMOTE_INSECURE_LOCAL_TEST==='1';
  if(origin.origin!==publicOrigin||origin.username||origin.password|| (origin.protocol!=='https:'&&!(insecureLocalTest&&origin.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))) throw Error('HTTPS publicOrigin required (loopback HTTP only with explicit insecureLocalTest)');
  const dataDir=options.dataDir||env.MH_REMOTE_DATA_DIR||path.join(__dirname,'data');
  fs.mkdirSync(dataDir,{recursive:true,mode:0o700}); const ledgerFile=path.join(dataDir,'commands.json');
  const commands=new Map(),payloads=new Map(),sessions=new Map();
  let pairing = null;
  const pairingTtlMs = options.pairingTtlMs || 5 * 60000;
  const pairingAttempts = new Map();
  const pairingIssueAttempts = new Map();
  const snapshotFile=path.join(dataDir,'snapshot.json');
  let snapshot={capturedAt:null,receivedAt:null,sessions:[]},lastSeen=0;
  if(fs.existsSync(snapshotFile)){const saved=JSON.parse(fs.readFileSync(snapshotFile,'utf8'));if(!Array.isArray(saved.sessions)||saved.sessions.length>20)throw Error('Invalid saved snapshot');snapshot={capturedAt:saved.capturedAt,receivedAt:saved.receivedAt,sessions:saved.sessions.map(s=>projectSession(s,true))};}
  const maxCommands=options.maxCommands||2000, commandTtl=options.commandTtlMs||60000,leaseMs=options.leaseMs||30000;
  const persist=()=>{const tmp=ledgerFile+'.tmp'; fs.writeFileSync(tmp,JSON.stringify([...commands.values()]),{mode:0o600,flush:true});fs.renameSync(tmp,ledgerFile);};
  const restartedCommands=[];
  if(fs.existsSync(ledgerFile)) { const rows=JSON.parse(fs.readFileSync(ledgerFile,'utf8')); if(!Array.isArray(rows)||rows.length>maxCommands) throw Error('Invalid command ledger'); for(const c of rows) {if(['queued','leased'].includes(c.status)) {c.status='unknown';c.result={code:'server_restarted'};restartedCommands.push(c.id);} commands.set(c.id,c);} persist(); }
  const equal=(a,b)=>typeof a==='string'&&crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(),crypto.createHash('sha256').update(b).digest());
  const device=()=>({online:!!lastSeen&&Date.now()-lastSeen<(options.deviceOnlineMs||15000),lastSeen:lastSeen?new Date(lastSeen).toISOString():null});
  const receipt=c=>{const {fingerprint,leaseId,leaseUntil,appId,...safe}=c;return safe;};
  let appV2;
  function sweep(){let changed=false;for(const c of commands.values())if((c.status==='queued'&&Date.now()>Date.parse(c.expiresAt))||(c.status==='leased'&&Date.now()>c.leaseUntil)){c.status=c.status==='queued'?'expired':'unknown';c.result={code:c.status==='unknown'?'lease_lost':'command_expired'};payloads.delete(c.id);changed=true;appV2?.change('command',c.id);}if(changed)persist();for(const [k,v] of sessions)if(v.expiresAt<Date.now())sessions.delete(k);appV2?.observeDevice();}
  const send=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(body));};
  async function body(req, max = 262144) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw fail('json_required', 415);
    req.setEncoding('utf8');
    let text = '';
    for await (const chunk of req) {
      text += chunk;
      if (Buffer.byteLength(text) > max) throw fail('too_large', 413);
    }
    try { return JSON.parse(text); }
    catch { throw fail('invalid_json'); }
  }
  function mobile(req,mutation){const cookie=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('mh_remote='));const s=cookie&&sessions.get(cookie.slice(10));if(!s||s.expiresAt<Date.now())throw fail('unauthorized',401);if(mutation&&!equal(req.headers['x-csrf-token'],s.csrf))throw fail('csrf',403);return s;}
  function isDevice(req){if(!equal((req.headers.authorization||'').replace(/^Bearer /,''),deviceToken))throw fail('unauthorized',401);lastSeen=Date.now();appV2?.observeDevice();}
  function limitAttempts(map, key, limit) {
    for (const [oldKey, value] of map) if (value.until < Date.now()) map.delete(oldKey);
    const item = map.get(key) || {count: 0, until: Date.now() + 60000};
    item.count += 1;
    if (map.size >= 1000 && !map.has(key)) throw fail('rate_limited', 429);
    map.set(key, item);
    if (item.count > limit) throw fail('rate_limited', 429);
  }
  function issueMobileSession(res, mode) {
    if (sessions.size >= 32) sessions.delete(sessions.keys().next().value);
    const sid = crypto.randomBytes(32).toString('hex');
    const csrf = crypto.randomBytes(32).toString('hex');
    sessions.set(sid, {csrf, mode, expiresAt: Date.now() + 8 * 3600000});
    res.setHeader('Set-Cookie', `mh_remote=${sid}; Path=/remote; HttpOnly; SameSite=Strict; Max-Age=28800${origin.protocol === 'https:' ? '; Secure' : ''}`);
    send(res, 200, {authenticated: true, csrf});
  }
  function freshDevice() {
    return device().online && snapshot.receivedAt && Date.now() - Date.parse(snapshot.receivedAt) < 15000;
  }
  const pairingAttempt = req => limitAttempts(pairingAttempts, req.socket.remoteAddress, 10);
  function redeemPairing(req, value, beforeConsume = () => {}) {
    const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!/^[A-HJ-NP-Z2-9]{10}$/.test(code)) throw fail('invalid_pairing_code');
    if (!freshDevice()) throw fail('device_offline', 409);
    if (!pairing || pairing.expiresAt <= Date.now() || !equal(crypto.createHash('sha256').update(code).digest('hex'), pairing.digest)) throw fail('pairing_unavailable', 401);
    beforeConsume(); pairing = null;
  }
  function enqueue(b, check, appId) {
    const fingerprint=crypto.createHmac('sha256',mobileToken).update(JSON.stringify(canonical(b))).digest('hex');
    const existing=[...commands.values()].find(c=>c.clientRequestId===b.clientRequestId);
    if(existing){if(existing.fingerprint!==fingerprint || (existing.appId || appId) && existing.appId !== appId)throw fail('idempotency_conflict',409);return {status:200,command:existing};}
    if(!freshDevice())throw fail('device_offline',409);
    check(); if(commands.size>=maxCommands)throw fail('ledger_full',507);
    const c={id:crypto.randomUUID(),clientRequestId:b.clientRequestId,type:b.type,...(b.sessionId?{sessionId:b.sessionId}:{}),...(appId?{appId}:{}),status:'queued',createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+commandTtl).toISOString(),fingerprint};
    commands.set(c.id,c);payloads.set(c.id,b);
    try{persist();}catch(e){commands.delete(c.id);payloads.delete(c.id);throw e;}
    appV2?.change('command',c.id);return {status:202,command:c};
  }
  appV2=createAppV2({dataDir,options,send,body,device,pairingAttempt,redeemPairing,enqueue,commands,payloads,persistCommands:persist,receipt});
  for(const commandId of restartedCommands)appV2.change('command',commandId);
  let persistenceError;
  const loginAttempts=new Map();
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      if(persistenceError)throw Error('Background persistence failed');
      sweep(); const pathname=new URL(req.url,'http://local').pathname,method=req.method;
      if(req.headers.host!==origin.host)throw fail('invalid_host',403);
      if(req.headers.origin&&req.headers.origin!==publicOrigin)throw fail('invalid_origin',403);
      const devicePath=pathname.startsWith('/remote/device/');
      const appPath=pathname.startsWith('/remote/app/');
      // In embedded mode the HTTP listener is private to the desktop bridge.
      // Only the dedicated TLS listener can dispatch App requests.
      if(options.embeddedLan===true && !(req.socket.encrypted ? appPath : devicePath))throw fail('not_found',404);
      if(method!=='GET'&&!devicePath&&!appPath&&req.headers.origin!==publicOrigin)throw fail('origin_required',403);
      if(appPath){await appV2.appRoute(req,res,pathname,method);return;}
      if(method==='POST'&&pathname==='/remote/login') {
        const key=req.socket.remoteAddress; const a=loginAttempts.get(key)||{count:0,until:Date.now()+60000};if(a.until<Date.now()){a.count=0;a.until=Date.now()+60000;} if(++a.count>20)throw fail('rate_limited',429);loginAttempts.set(key,a);
        const b=await body(req,1024);fields(b,['token']);if(!equal(b.token,mobileToken))throw fail('unauthorized',401);
        issueMobileSession(res, 'token');
        return;
      }
      if (method === 'POST' && pathname === '/remote/pairing/redeem') {
        limitAttempts(pairingAttempts, req.socket.remoteAddress, 10);
        const b = await body(req, 1024);
        fields(b, ['code']);
        // This route counts malformed JSON too, as in v1; redeem shares the pool with App.
        redeemPairing(req, b.code);
        issueMobileSession(res, 'pairing');
        return;
      }
      if(method==='GET'&&pathname==='/remote/session'){let s;try{s=mobile(req,false);}catch{}send(res,200,{authenticated:!!s,...(s?{csrf:s.csrf,device:device()}:{})});return;}
      if(devicePath) {
        isDevice(req);
        if(await appV2.deviceRoute(req,res,pathname,method))return;
        if (method === 'POST' && pathname === '/remote/device/pairing') {
          fields(await body(req, 1024), []);
          limitAttempts(pairingIssueAttempts, 'device', 10);
          if (!freshDevice()) throw fail('device_offline', 409);
          const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
          const code = [...crypto.randomBytes(10)].map(n => alphabet[n & 31]).join('');
          const expiresAt = Date.now() + pairingTtlMs;
          pairing = {digest: crypto.createHash('sha256').update(code).digest('hex'), expiresAt};
          send(res, 200, {code, expiresAt: new Date(expiresAt).toISOString()});
          return;
        }
        if (method === 'POST' && pathname === '/remote/device/disconnect') {
          fields(await body(req, 1024), []);
          pairing = null;
          lastSeen = 0;
          for (const [key, s] of sessions) if (s.mode === 'pairing') sessions.delete(key);
          for (const c of commands.values()) {
            if (!['queued', 'leased'].includes(c.status)) continue;
            c.status = c.status === 'leased' ? 'unknown' : 'expired';
            c.result = {code: 'device_disconnected'};
            payloads.delete(c.id);
            appV2.change('command',c.id);
          }
          persist();
          appV2.observeDevice();
          send(res, 200, {ok: true});
          return;
        }
        if (method === 'POST' && pathname === '/remote/device/snapshot') {
          const b = await body(req, 4000000);
          fields(b, ['capturedAt', 'sessions']);
          if (!Array.isArray(b.sessions) || b.sessions.length > 20 ||
              !Number.isFinite(Date.parse(b.capturedAt)) || Math.abs(Date.now() - Date.parse(b.capturedAt)) > 30000) {
            throw fail('invalid_snapshot');
          }
          const projected = b.sessions.map(s => projectSession(s, true));
          if (new Set(projected.map(s => s.id)).size !== projected.length) throw fail('duplicate_session');
          const next = {capturedAt: b.capturedAt, receivedAt: new Date().toISOString(), sessions: projected};
          const tmp = snapshotFile + '.tmp';
          fs.writeFileSync(tmp, JSON.stringify(next), {mode: 0o600, flush: true});
          fs.renameSync(tmp, snapshotFile);
          snapshot = next;
          if (req.headers['x-huixin-mirror'] === 'v1-only') appV2.withdrawAppMirror();
          send(res, 200, {ok: true});
          return;
        }
        if (method === 'GET' && pathname === '/remote/device/commands') {
          const out = [];
          for (const c of commands.values()) {
            if (c.status !== 'queued') continue;
            c.status = 'leased';
            c.leaseId = crypto.randomBytes(16).toString('hex');
            c.leaseUntil = Date.now() + leaseMs;
            out.push({...payloads.get(c.id), id:c.id, leaseId:c.leaseId, expiresAt:c.expiresAt});
            // One command per lease avoids later entries expiring while earlier POSTs run.
            break;
          }
          if (out.length) {persist();appV2.change('command',out[0].id);}
          send(res, 200, {commands: out});
          return;
        }
        if (method === 'POST' && pathname === '/remote/device/results') {
          const b = await body(req, 4096);
          fields(b, ['id', 'leaseId', 'status', 'result']);
          const c = commands.get(b.id);
          if (!c || c.status !== 'leased' || !equal(b.leaseId, c.leaseId)) throw fail('stale_lease', 409);
          if (!['succeeded', 'failed', 'unknown'].includes(b.status)) throw fail('invalid_status');
          const r = b.result || {};
          fields(r, ['httpStatus', 'taskId', 'sessionId', 'code', ...(c.type === 'steer' ? ['delivery'] : [])]);
          if (r.delivery !== undefined) {
            const expected = {succeeded:'accepted', failed:'rejected', unknown:'unknown'}[b.status];
            fields(r.delivery, expected === 'accepted' ? ['state', 'messageId', 'persistencePending'] : ['state']);
            if (r.delivery.state !== expected || (r.delivery.messageId !== undefined && !id(r.delivery.messageId))
                || (r.delivery.persistencePending !== undefined && r.delivery.persistencePending !== true)) {
              throw fail('invalid_delivery');
            }
          }
          if (r.taskId !== undefined && !id(r.taskId)) throw fail('invalid_task');
          if (r.sessionId !== undefined && !id(r.sessionId)) throw fail('invalid_session');
          if (r.code !== undefined && !id(r.code)) throw fail('invalid_code');
          if (r.httpStatus !== undefined && (!Number.isInteger(r.httpStatus) || r.httpStatus < 100 || r.httpStatus > 599)) throw fail('invalid_status');
          c.status = b.status;
          c.result = r;
          payloads.delete(c.id);
          persist();
          appV2.change('command',c.id);
          send(res, 200, {ok: true});
          return;
        }
        throw fail('not_found',404);
      }
      if(pathname.startsWith('/remote/')) {
        mobile(req,method!=='GET');
        if(method==='POST'&&pathname==='/remote/logout'){const cookie=(req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith('mh_remote='));if(cookie)sessions.delete(cookie.slice(10));res.setHeader('Set-Cookie','mh_remote=; Path=/remote; HttpOnly; SameSite=Strict; Max-Age=0');send(res,200,{ok:true});return;}
        if(method==='GET'&&pathname==='/remote/snapshot'){send(res,200,{...snapshot,device:device()});return;}
        if(method==='POST'&&pathname==='/remote/commands'){
          const b=validateCommand(await body(req));
          // A disconnect/logout can revoke a pairing cookie while its body is streaming.
          mobile(req, true);
          const result=enqueue(b,()=>checkTarget(b,snapshot.sessions.find(s=>s.id===b.sessionId)));
          send(res, result.status, {command: receipt(result.command)});
          return;
        }
        const match=pathname.match(/^\/remote\/commands\/([A-Za-z0-9_-]+)$/);if(method==='GET'&&match){const c=commands.get(match[1]);if(!c)throw fail('not_found',404);send(res,200,{command:receipt(c)});return;}
        throw fail('not_found',404);
      }
      if(method==='GET'&&(pathname==='/mobile'||pathname==='/mobile/'||/^\/mobile\/[A-Za-z0-9_.-]+\.(?:html|js|css|webmanifest|png|svg)$/.test(pathname))){const filename=pathname==='/mobile'||pathname==='/mobile/'?'index.html':pathname.slice(8);const file=path.join(__dirname,'web',filename);if(!fs.existsSync(file))throw fail('not_found',404);const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.webmanifest':'application/manifest+json','.png':'image/png','.svg':'image/svg+xml'};res.setHeader('Content-Type',types[path.extname(file)]);res.end(fs.readFileSync(file));return;}
      throw fail('not_found',404);
    }catch(e){const code=e.status?e.message:'internal_error';send(res,e.status||500,{error:req.url.startsWith('/remote/app/')?{code}:code});}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.remote={dataDir,publicOrigin};
  server.on('listening',()=>{if(insecureLocalTest&&origin.port==='0'){origin.port=String(server.address().port);publicOrigin=origin.origin;server.remote.publicOrigin=publicOrigin;}});
  const sweepTimer=setInterval(()=>{try{sweep();}catch(e){persistenceError=e;}},1000);sweepTimer.unref();
  server.on('close',()=>{clearInterval(sweepTimer);appV2.close();});
  return server;
}
if(require.main===module){try{if(process.argv.includes('--revoke-apps')){const dir=process.env.MH_REMOTE_DATA_DIR||path.join(__dirname,'data');fs.mkdirSync(dir,{recursive:true,mode:0o700});const file=path.join(dir,'apps.json');fs.writeFileSync(file+'.tmp','[]',{mode:0o600,flush:true});fs.renameSync(file+'.tmp',file);console.log('Huixin remote App tokens revoked');}else{const server=createRemoteServer();server.listen(Number(process.env.MH_REMOTE_PORT||8790),process.env.MH_REMOTE_HOST||'127.0.0.1',()=>console.log('Huixin remote server listening'));}}catch(e){console.error(e.message);process.exitCode=1;}}
module.exports={createRemoteServer};
