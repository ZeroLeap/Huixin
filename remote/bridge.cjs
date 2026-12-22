'use strict';
const fs=require('node:fs'),path=require('node:path');
const {fail,id,fields,hash,record,projectSession}=require('./lib/protocol.cjs');
const {projectSessionV2,projectIndex,projectMeta,validateAppCommand,checkAppTarget}=require('./lib/protocol-v2.cjs');
const {projectWorkbench}=require('./lib/workbench.cjs');
const {applyMemberActivity}=require('./lib/team-v21.cjs');

// A native ACK can precede a failed local save. Only expose the matched
// acknowledgement, never the thread, turn, fingerprint or submitted text.
function steerOutcome({status: httpStatus, value}, body) {
  const unknown = {status:'unknown', result:{httpStatus, code:'steer_delivery_unknown', delivery:{state:'unknown'}}};
  const ack = value?.delivery;
  const state = value?.deliveryState;
  if (state === 'unknown' || value?.code === 'STEER_DELIVERY_UNKNOWN') return unknown;
  if (ack && (ack.requestId !== body.clientRequestId || ack.expectedTurnId !== body.expectedTurnId)) return unknown;
  if (ack?.state === 'accepted') {
    if (value.nativeAccepted === false || (state !== undefined && state !== 'accepted')) return unknown;
    if (httpStatus !== 200 && !(value.nativeAccepted === true && state === 'accepted')) return unknown;
    const delivery = {state:'accepted'};
    if (id(ack.messageId)) delivery.messageId = ack.messageId;
    if (ack.persistencePending === true) delivery.persistencePending = true;
    return {status:'succeeded', result:{httpStatus, delivery}};
  }
  // A successful HTTP request alone (including a queued task) proves no ACK.
  if (httpStatus < 400 || value?.nativeAccepted === true || (ack && ack.state !== 'rejected')
      || (state !== undefined && state !== 'rejected') || (httpStatus >= 500 && state !== 'rejected')) return unknown;
  const unsupported = value?.error?.code === 'steer_unsupported' || value?.code === 'steer_unsupported'
    || (!state && (value?.fallback === 'queue' || value?.error?.fallback === 'queue'));
  return {status:'failed', result:{httpStatus, code:unsupported ? 'steer_unsupported' : 'steer_rejected', delivery:{state:'rejected'}}};
}

function createBridge(options={}) {
  const serverUrl=new URL(options.serverUrl),localUrl=new URL(options.localUrl);
  const insecureLocalTest=options.insecureLocalTest===true||process.env.MH_REMOTE_INSECURE_LOCAL_TEST==='1';
  const loopback=u=>['127.0.0.1','localhost','[::1]'].includes(u.hostname);
  for(const u of [serverUrl,localUrl])if(u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('Origins without credentials or paths required');
  if(serverUrl.protocol!=='https:'&&!(insecureLocalTest&&serverUrl.protocol==='http:'&&loopback(serverUrl)))throw Error('Remote server requires HTTPS');
  if(localUrl.protocol!=='http:'||!loopback(localUrl))throw Error('Local Huixin endpoint must be loopback HTTP');
  const token=options.deviceToken||process.env.MH_REMOTE_DEVICE_TOKEN;if(typeof token!=='string'||token.length<32)throw Error('Device token required');
  const shareMode=options.shareMode || 'selected';
  if(!['selected','all'].includes(shareMode))throw Error('Invalid shareMode');
  const allowed=new Set(options.sessionIds||[]);if((shareMode==='selected'&&!allowed.size)||allowed.size>20||[...allowed].some(x=>!id(x)))throw Error('Explicit 1..20 session IDs required');
  if(!options.journalPath)throw Error('Explicit bridge journalPath required');
  const journalPath=path.resolve(options.journalPath);fs.mkdirSync(path.dirname(journalPath),{recursive:true,mode:0o700});
  const seen=new Set(fs.existsSync(journalPath)?JSON.parse(fs.readFileSync(journalPath,'utf8')):[]);if(seen.size>2000)throw Error('Bridge journal full');
  let stopped=false,activeTick=null,wakeSleep=null;
  let sharedIds=new Set(allowed),sharedCount=0,truncated=false,v2Supported=options.shareMode !== undefined || options.protocolVersion === 2;
  let currentMeta={projects:[],engines:[],defaults:{},teams:[],spaces:[]},localProjects=[],localEngines=[];
  let sharedSpaces=new Set();
  const workbenchEnabled=shareMode==='all' && options.workbench===true;
  let nextWorkbenchAt=0,workbenchError=null;
  let sentIndex=null,sentMeta=null,pendingIndex=null,pendingMeta=null;
  const sentRevs=new Map();
  let indexedIds=new Set();
  const modelCatalogs=new Map();
  let localTasks=[],localWorkflows=[];
  let excludedSessionIds=[];
  const debounceMs=options.syncDebounceMs ?? 1000;
  const shutdown = new AbortController();
  const persist=()=>{const tmp=journalPath+'.tmp';fs.writeFileSync(tmp,JSON.stringify([...seen]),{mode:0o600,flush:true});fs.renameSync(tmp,journalPath);};
  async function request(base, p, method = 'GET', body, remote = false) {
    const response = await fetch(new URL(p, base), {
      method,
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(options.timeoutMs || 12000), shutdown.signal]),
      headers: {
        ...(remote ? {Authorization: `Bearer ${token}`} : {Origin: localUrl.origin,
          ...(options.localAuthToken ? {'X-Huixin-Token':options.localAuthToken} : {})}),
        ...(remote && p==='/remote/device/snapshot' && workbenchEnabled ? {'X-Huixin-Workbench':'1'} : {}),
        ...(remote && p==='/remote/device/snapshot' && !v2Supported ? {'X-Huixin-Mirror':'v1-only'} : {}),
        ...(remote && p==='/remote/device/index' ? {'X-Huixin-Share-Mode':shareMode} : {}),
        ...(body !== undefined ? {'Content-Type': 'application/json'} : {}),
      },
      ...(body !== undefined ? {body: JSON.stringify(body)} : {}),
    });
    if (remote && response.status===401) {
      await response.body?.cancel();
      throw fail('remote_auth_failed',401);
    }
    const reader=response.body.getReader(),chunks=[];
    let bytes=0;
    const maxBytes=remote?8*1024*1024:64*1024*1024;
    for(;;) {
      const {done,value}=await reader.read();if(done)break;
      bytes+=value.byteLength;
      if(bytes>maxBytes){await reader.cancel();throw fail('response_too_large',502);}
      chunks.push(Buffer.from(value));
    }
    const text=Buffer.concat(chunks).toString('utf8');
    let value;
    try { value = JSON.parse(text); }
    catch { throw fail('invalid_upstream_response', 502); }
    // The local steer endpoint carries delivery evidence even on 409/5xx.
    const steer = !remote && method === 'POST' && /^\/api\/sessions\/[^/]+\/steer$/.test(p);
    if (!response.ok && !steer) throw fail('mh_http_' + response.status, response.status);
    return {status: response.status, value};
  }
  async function localSession(sid){return (await request(localUrl,'/api/sessions/'+sid)).value;}
  async function optionalLocal(endpoint, fallback) {
    try { return (await request(localUrl,endpoint)).value; }
    catch(e) { if(e.status===404)return fallback; throw e; }
  }
  async function readMeta(refreshModels = false) {
    const [projects,engines,settings,directory]=await Promise.all([
      optionalLocal('/api/projects',{projects:[]}),optionalLocal('/api/engines',{engines:[]}),optionalLocal('/api/settings',{}),
      shareMode==='all' || sharedSpaces.size ? optionalLocal('/api/spaces',{spaces:[]}) : {spaces:[]}]);
    localProjects=(Array.isArray(projects.projects)?projects.projects:[]).filter(p=>id(p?.id)&&typeof p.path==='string'&&!p.archived);
    localEngines=(Array.isArray(engines.engines)?engines.engines:[]).filter(e=>id(e?.id)).map(e=>({...e,available:typeof e.available==='boolean'?e.available:e.found===true}));
    const catalogs=await Promise.all(localEngines.map(async engine=>{
      if(Array.isArray(engine.models))return engine;
      const cached=modelCatalogs.get(engine.id);
      if(!refreshModels && cached && Date.now()-cached.at<(options.modelRefreshMs ?? 60000))return {...engine,models:cached.models};
      const catalog=await optionalLocal('/api/engines/'+engine.id+'/models',{models:[]});
      modelCatalogs.set(engine.id,{at:Date.now(),models:catalog.models});
      return {...engine,models:catalog.models};
    }));
    const spaces=Array.isArray(directory?.spaces) ? directory.spaces.filter(s=>shareMode==='all'||sharedSpaces.has(s?.id)) : [];
    currentMeta=projectMeta({projects:localProjects,engines:catalogs,spaces,
      defaults:{engine:settings.defaultEngine,model:settings.defaultModel,effort:settings.defaultEffort,executionMode:settings.executionMode},teams:settings.teams});
  }
  async function sharedSessions() {
    let sessions=[],available;
    if(v2Supported || shareMode==='all')available=await optionalLocal('/api/sessions?summary=remote&includeChildren=true',null);
    if(shareMode==='all') {
      const value=available;
      if(!Array.isArray(value?.sessions))throw fail('invalid_local_sessions',502);
      sessions=value.sessions.filter(s=>record(s)&&id(s.id)&&!s.archived)
        .sort((a,b)=>String(b.lastActivityAt||b.updatedAt||b.createdAt||'').localeCompare(String(a.lastActivityAt||a.updatedAt||a.createdAt||'')) || a.id.localeCompare(b.id));
      truncated=sessions.length>200;sessions=sessions.slice(0,200);
      const chosen=new Set(sessions.map(s=>s.id));
      excludedSessionIds=value.sessions.filter(s=>id(s?.id)&&!chosen.has(s.id)).map(s=>s.id);
    } else {
      if(Array.isArray(available?.sessions))sessions=available.sessions.filter(s=>allowed.has(s?.id));
      else for(const sid of allowed) { try { sessions.push(await localSession(sid)); } catch(e) {if(e.status!==404)throw e;} }
      truncated=false;
      excludedSessionIds=Array.isArray(available?.sessions)?available.sessions.filter(s=>id(s?.id)&&!allowed.has(s.id)).map(s=>s.id):[];
    }
    if(v2Supported) {
      const [tasks,workflows]=await Promise.all([optionalLocal('/api/tasks',{tasks:[]}),optionalLocal('/api/workflows',{workflows:[]})]);
      localTasks=Array.isArray(tasks.tasks)?tasks.tasks:[];
      localWorkflows=Array.isArray(workflows.workflows)?workflows.workflows:[];
    }
    sharedIds=new Set(sessions.map(s=>s.id));sharedCount=sessions.length;
    sharedSpaces=new Set(sessions.map(s=>s.spaceId).filter(id));
    return sessions;
  }
  function withProject(s) {
    const project=localProjects.find(p=>p.path===s.project || p.id===s.projectId || p.id===s.project?.id);
    const tasks=localTasks.filter(t=>t.sessionId===s.id);
    const task=tasks.find(t=>t.status==='running') || tasks.find(t=>t.status==='queued');
    const owned=localWorkflows.filter(w=>w.sessionId===s.id || w.id===s.workflowId);
    const workflow=owned.find(w=>w.status==='running') || [...owned].reverse().find(w=>w.status==='paused');
    return {...s,...(task?{taskStatus:task.status}:{}),...(workflow?{workflowId:workflow.id,workflowStatus:workflow.status}:{}),
      ...(task?.status==='running' && task.startedAt ? {runStartedAt:task.startedAt} : {}),
      project:project?{id:project.id,label:project.label}:record(s.project)?s.project:null};
  }
  function ready(value,previous,pending) {
    const signature=hash(value),now=Date.now();
    if(signature===previous)return {upload:false,pending:null,signature};
    // Coalesce updates for one second, bounded from the first dirty observation.
    // A continuously streaming session must not postpone index delivery forever.
    if(!pending)pending={signature,since:now};
    else pending.signature=signature;
    return {upload:previous===null || now-pending.since>=debounceMs,pending,signature};
  }
  async function uploadV2(sessions,details) {
    if(!v2Supported)return;
    await readMeta();
    const index=sessions.map(s=>projectIndex(withProject(s),currentMeta));
    applyMemberActivity(currentMeta.spaces,index);
    const indexState=ready({sessions:index,truncated,excludedSessionIds},sentIndex,pendingIndex);pendingIndex=indexState.pending;
    const metaState=ready(currentMeta,sentMeta,pendingMeta);pendingMeta=metaState.pending;
    try {
      if(indexState.upload) {
        await request(serverUrl,'/remote/device/index','POST',{capturedAt:new Date().toISOString(),sessions:index,truncated,excludedSessionIds},true);
        sentIndex=indexState.signature;pendingIndex=null;
        indexedIds=new Set(index.map(s=>s.id));
        for(const sid of sentRevs.keys())if(!sharedIds.has(sid))sentRevs.delete(sid);
      }
      for(const s of sessions) {
        // A newly shared detail is accepted only after its debounced index arrives.
        if(!indexedIds.has(s.id))continue;
        const space=currentMeta.spaces.find(t=>t.id===s.spaceId);
        const revision=Number.isSafeInteger(s.rev)?['rev',s.rev,space?.id,space?.revision].join(':'):hash(s);
        if(sentRevs.get(s.id)===revision)continue;
        let full=details.get(s.id);
        if(!full) {try{full=await localSession(s.id);}catch(e){if(e.status===404)continue;throw e;}}
        const session=projectSessionV2(withProject(full),false,{spaces:currentMeta.spaces,projectRoot:typeof full.project==='string'?full.project:localProjects.find(p=>p.id===full.project?.id)?.path});
        const payload={capturedAt:new Date().toISOString(),session};
        // A detail request is bounded independently of the 500-message retention cap.
        fitMessageBudget(payload,[session],2*1024*1024,true);
        await request(serverUrl,'/remote/device/sessions/'+s.id,'POST',payload,true);
        sentRevs.set(s.id,revision);
      }
      if(metaState.upload) {
        await request(serverUrl,'/remote/device/meta','POST',workbenchEnabled ? {meta:currentMeta,workbenchEnabled:true} : currentMeta,true);
        sentMeta=metaState.signature;pendingMeta=null;
      }
    } catch(e) {if(e.status===404){v2Supported=false;return;}throw e;}
    if(workbenchEnabled && Date.now()>=nextWorkbenchAt) await uploadWorkbench();
  }
  async function uploadWorkbench() {
    // An old relay or unavailable summary must not disable v2 commands.
    nextWorkbenchAt=Date.now()+15000;
    try {
      const local=await request(localUrl,'/api/remote/workbench');
      if(!record(local.value))throw fail('invalid_workbench',502);
      await request(serverUrl,'/remote/device/workbench','POST',{
        capturedAt:new Date().toISOString(),shareMode,workbench:projectWorkbench(local.value),
      },true);
      workbenchError=null;
    } catch(e) {
      if(stopped || e.message==='remote_auth_failed')throw e;
      if(e.status===409) {sentIndex=null;sentMeta=null;}
      workbenchError=e.status===404 ? 'workbench_unsupported' : 'workbench_unavailable';
      options.onError?.({code:workbenchError});
    }
  }
  async function uploadSnapshot() {
    const local=await sharedSessions();
    const sessions=[],details=new Map();
    for(const s of local.slice(0,20)) {
      let full=s;
      if(v2Supported) {try{full=await localSession(s.id);}catch(e){if(e.status===404)continue;throw e;}}
      details.set(s.id,full);sessions.push(projectSession(full));
    }
    const snapshot={capturedAt:new Date().toISOString(),sessions};
    if(v2Supported)fitMessageBudget(snapshot,sessions,4000000,false);
    await request(serverUrl, '/remote/device/snapshot', 'POST', snapshot, true);
    await uploadV2(local,details);
  }
  function fitMessageBudget(payload,sessions,maxBytes,mark) {
    let bytes=Buffer.byteLength(JSON.stringify(payload));
    if(bytes<=maxBytes)return;
    if(mark) {for(const s of sessions)s.messagesTruncated=true;bytes=Buffer.byteLength(JSON.stringify(payload));}
    while(bytes>maxBytes) {
      const session=sessions.reduce((a,s)=>s.messages.length>(a?.messages.length||0)?s:a,null);
      if(!session || !session.messages.length)throw fail('projection_too_large',413);
      const removed=session.messages.shift();
      bytes-=Buffer.byteLength(JSON.stringify(removed))+(session.messages.length?1:0);
    }
  }
  async function execute(wire){
    let outcome={id:wire.id,leaseId:wire.leaseId,status:'failed',result:{code:'invalid_command'}},dispatched=false;
    try {
      fields(wire,['id','leaseId','expiresAt','clientRequestId','type','sessionId','generation','text','requestId','optionId','decision','action','content','projectId','engine','model','effort','executionMode','title','pinned','archived','workflowId','spaceId','spaceRevision','memberId','expectedRev']);
      if(!id(wire.id)||!id(wire.leaseId))throw fail('invalid_lease');
      const {id:commandId,leaseId,expiresAt,...raw}=wire;
      const c=validateAppCommand(raw);
      if(c.type!=='createSession'&&!sharedIds.has(c.sessionId))throw fail('session_not_shared',403);
      if(!Number.isFinite(Date.parse(expiresAt))||Date.now()>=Date.parse(expiresAt))throw fail('command_expired',409);
      if(seen.has(commandId))throw fail('already_attempted',409);
      if(seen.size>=2000)throw fail('journal_full',507);
      if(c.type==='createSession')await readMeta();
      if(c.type==='setMemberModel') {
        if(!v2Supported)throw fail('unsupported_command',409);
        await readMeta(true);
      }
      const local=c.type==='createSession'?null:await localSession(c.sessionId);
      if(shareMode==='all'&&local?.archived)throw fail('session_not_shared',403);
      const live=local?projectSessionV2(withProject(local),false,currentMeta):null;
      const member=checkAppTarget(c,live,currentMeta);
      const messages=local?.messages || [];
      const agentIndex=messages.findLastIndex(m=>m?.role==='agent');
      const agent=messages[agentIndex];
      const guard = {
        expectedAgentMessageId: agent?.id || null,
        expectedEngine: local?.engine,
      };
      if(stopped)throw fail('bridge_stopped',409);
      let endpoint='/api/sessions/'+c.sessionId,body,method='POST';
      const turnOptions=Object.fromEntries(['engine','model','effort'].filter(k=>c[k]!==undefined).map(k=>[k,c[k]]));
      if (c.type === 'send') {
        endpoint += '/messages';
        body = {text:c.text, async:true, clientRequestId:'remote_'+c.clientRequestId, keepDraft:true, ...turnOptions, ...guard};
      } else if(c.type==='createSession') {
        const project=localProjects.find(p=>p.id===c.projectId);
        if(!project||!path.isAbsolute(project.path))throw fail('unknown_project',409);
        endpoint='/api/sessions';body={project:project.path,...turnOptions,executionMode:c.executionMode,...(c.title!==undefined?{title:c.title}:{})};
      } else if(c.type==='steer') {
        const engine=localEngines.find(e=>e.id===local.engine);
        if(engine?.canSteer===false)throw fail('steer_unsupported',409);
        // Bind to the very reply used by projectSession's generation. Never
        // search older replies when the newest one is still starting up.
        if (agentIndex<messages.length-80 || !id(agent?.id) || agent.laneSessionId
            || !['streaming','running'].includes(agent.status) || agent.executionEnded
            || ['stopping','unconfirmed'].includes(local.stopState) || (agent.engine && agent.engine!==local.engine)
            || typeof agent.turnId!=='string' || !agent.turnId.trim()) throw fail('steer_turn_unavailable',409);
        endpoint+='/steer';
        body={text:c.text,...guard,expectedTurnId:agent.turnId,clientRequestId:'remote_'+c.clientRequestId,
          keepDraft:true,...(agent.taskId?{expectedTaskId:agent.taskId}:{})};
      } else if(c.type==='setMemberModel') {
        method='PATCH';endpoint+='?compact=1';
        body={memberModels:{[c.memberId]:turnOptions},expectedMemberModel:{
          spaceId:c.spaceId,spaceRevision:c.spaceRevision,expectedRev:c.expectedRev,generation:c.generation,engine:member.engine,
        }};
      } else if(c.type==='setSession') {
        method='PATCH';body=Object.fromEntries(['title','pinned','archived'].filter(k=>c[k]!==undefined).map(k=>[k,c[k]]));
      } else if(c.type==='resumeWorkflow') {
        endpoint='/api/workflows/'+c.workflowId+'/resume';body={};
      } else if (c.type === 'stop') {
        endpoint += '/stop';
        body = {...guard};
      } else if (c.type === 'respondApproval') {
        endpoint += '/approvals/' + c.requestId;
        body = c.optionId !== undefined ? {optionId:c.optionId} : {decision:c.decision};
      } else {
        endpoint += '/interactions/' + c.requestId;
        body = {action:c.action, ...(c.content !== undefined ? {content:c.content} : {})};
      }
      if (Date.now() >= Date.parse(expiresAt)) throw fail('command_expired', 409);
      // Write-ahead receipt: ambiguity after a POST must never cause automatic replay.
      seen.add(commandId);persist();
      dispatched=true;
      let response=await request(localUrl,endpoint,method,body),createdSessionId;
      if(c.type==='setMemberModel') {
        const saved=response.value?.memberModels?.[c.memberId];
        if(response.value?.id!==c.sessionId || saved?.model!==c.model || (c.effort!==undefined && saved.effort!==c.effort)) {
          throw fail('member_model_unconfirmed',502);
        }
      }
      if(c.type==='createSession') {
        createdSessionId=response.value?.id || response.value?.session?.id;
        if(!id(createdSessionId))throw fail('invalid_created_session',502);
        outcome.result={sessionId:createdSessionId};
        if(stopped)throw fail('bridge_stopped_after_create',503);
        // The same write-ahead journal covers both mutations: never recreate after an ambiguous send.
        response=await request(localUrl,'/api/sessions/'+createdSessionId+'/messages','POST',{text:c.text,async:true,clientRequestId:'remote_'+c.clientRequestId,keepDraft:true,...turnOptions});
      }
      if (c.type==='steer') outcome={id:commandId,leaseId,...steerOutcome(response,body)};
      else outcome={id:commandId,leaseId,status:'succeeded',result:{httpStatus:response.status,...(createdSessionId?{sessionId:createdSessionId}:{}),...(id(response.value?.task?.id)?{taskId:response.value.task.id}:{})}};
    } catch (e) {
      if (dispatched && (!Number.isInteger(e.status) || e.status >= 500)) outcome.status = 'unknown';
      outcome.result = {...(outcome.result.sessionId?{sessionId:outcome.result.sessionId}:{}),
        code: id(e.message) ? e.message : 'local_request_failed',
        ...(Number.isInteger(e.status) && e.status >= 100 && e.status <= 599 ? {httpStatus:e.status} : {}),
      };
    }
    await request(serverUrl,'/remote/device/results','POST',outcome,true);
  }
  async function performTick() {
      await uploadSnapshot();
      if (stopped) return;
      const {value} = await request(serverUrl, '/remote/device/commands', 'GET', undefined, true);
      if (!Array.isArray(value.commands) || value.commands.length > 1) throw Error('invalid_remote_batch');
      for (const c of value.commands) {
        if (stopped) break;
        await execute(c);
      }
      if (stopped) return;
      await uploadSnapshot();
  }
  function tick() {
    if (stopped) return Promise.resolve();
    if (activeTick) return activeTick;
    activeTick = performTick().finally(() => { activeTick = null; });
    return activeTick;
  }
  async function run() {
    while (!stopped) {
      try { await tick(); }
      catch (e) {
        if (options.onError) options.onError({code:id(e.message) ? e.message : 'bridge_unavailable'});
      }
      if (!stopped) await new Promise(resolve => {
        const timer = setTimeout(() => { wakeSleep = null; resolve(); }, options.pollMs || 2000);
        wakeSleep = () => { clearTimeout(timer); wakeSleep = null; resolve(); };
      });
    }
  }
  async function stop() {
    stopped = true;
    shutdown.abort();
    if (wakeSleep) wakeSleep();
    if (activeTick) await activeTick.catch(() => {});
  }
  return {tick,run,stop,sessionIds:[...allowed],stats:()=>({sharedCount,truncated,...(workbenchEnabled?{workbenchError}:{})})};
}
if(require.main===module){const args={};for(let i=2;i<process.argv.length;i+=2)args[process.argv[i]]=process.argv[i+1];try{const bridge=createBridge({serverUrl:args['--server'],localUrl:args['--local'],sessionIds:(args['--sessions']||'').split(',').filter(Boolean),shareMode:args['--share-mode']||'selected',journalPath:args['--journal'],onError:e=>console.error(e.code)});process.on('SIGINT',()=>bridge.stop());process.on('SIGTERM',()=>bridge.stop());bridge.run().catch(()=>{process.exitCode=1;});}catch(e){console.error(e.message);process.exitCode=1;}}
module.exports={createBridge};
