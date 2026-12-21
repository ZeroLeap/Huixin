"use strict";

// Dedicated updater process owner. Does not change the login/install runners.
const {spawn}=require("node:child_process");
const {ownedProcesses}=require("../../probes/lib/owned-process-tree");

function spawnPlan(command,args,platform=process.platform,comspec=process.env.ComSpec||"cmd.exe") {
  if(typeof command!=="string"||!command||/[\0\r\n]/.test(command)||!Array.isArray(args)||args.some(a=>typeof a!=="string"||/[\0\r\n]/.test(a))) throw new Error("invalid_update_command");
  if(platform!=="win32"||!/\.(?:cmd|bat)$/i.test(command)) return {command,args:args.slice(),options:{windowsHide:true,shell:false,stdio:["ignore","pipe","pipe"]}};
  // cmd expands percent variables even inside quotes. Updater arguments are
  // catalog-owned simple tokens; reject unsupported quoting rather than eval it.
  if([command,...args].some(value=>/["%!]/.test(value))) throw new Error("unsupported_update_command_quoting");
  const cmdToken=/^[A-Za-z0-9._+-]+\.(?:cmd|bat)$/i.test(command)?command:'"'+command+'"';
  const line='"'+cmdToken+(args.length?' '+args.map(value=>'"'+value+'"').join(" "):"")+'"';
  return {command:comspec,args:["/d","/v:off","/s","/c",line],options:{windowsHide:true,windowsVerbatimArguments:true,shell:false,stdio:["ignore","pipe","pipe"]}};
}

async function runCliUpdate(command,args,timeoutMs,onChunk,options={}) {
  const plan=spawnPlan(command,args,options.platform||process.platform,options.comspec||process.env.ComSpec||"cmd.exe");
  const registry=options.registry||ownedProcesses,spawnChild=options.spawn||spawn;
  const exitWaitMs=Number.isSafeInteger(options.exitWaitMs)&&options.exitWaitMs>=0?options.exitWaitMs:2000;
  const deadline=Number.isFinite(timeoutMs)&&timeoutMs>0?timeoutMs:300000;
  let child;
  const resolvedEnv=options.env||(options.spawn?undefined:await require("./system-proxy").withSystemProxyEnvAsync(process.env));
  try {child=spawnChild(plan.command,plan.args,{...plan.options,...(resolvedEnv?{env:resolvedEnv}:{})});}
  catch(error) {return {ok:false,code:1,log:String(error.message||error),timedOut:false,cleanup:{verified:true,verificationScope:"not-started",rootProcessExitConfirmed:true,observedReleased:true,remaining:[],unobservedDescendants:"none-spawned"}};}
  const startedAt=Date.now();
  let closed=false,code=null,spawnError=null,timedOut=false,log=Buffer.alloc(0),tree,observerError=null;
  let closeResolve;
  const closedPromise=new Promise(resolve=>{closeResolve=resolve;});
  try {tree=registry.track(child,{startedAt});} catch(_) {observerError="process_observer_unavailable";}
  const rootExited=()=>closed||child.exitCode!=null||child.signalCode!=null||(!child.pid&&spawnError);
  const waitForExit=async()=>{
    if(rootExited())return;
    let timer;
    await Promise.race([closedPromise,new Promise(resolve=>{timer=setTimeout(resolve,exitWaitMs);})]);
    clearTimeout(timer);
  };
  const cleanup=async allowAfterTimeout=>{
    if(!rootExited()&&timedOut) {try {child.kill();} catch(_) { /* Tree owner retries the recorded identity below. */ }}
    let observed={supported:false,observedReleased:false,remaining:[],coverageIncomplete:true};
    if(tree) {
      try {observed=await tree.cleanup();}
      catch(_) {observed={supported:true,observedReleased:false,remaining:[],error:"process_cleanup_unavailable",coverageIncomplete:true};}
    }
    await waitForExit();
    const rootProcessExitConfirmed=Boolean(rootExited());
    const remaining=Array.isArray(observed.remaining)?observed.remaining:[];
    const error=observerError||observed.error||null;
    // Verified always names this limited scope. Detached/missed descendants
    // remain unknown even when the observed inventory has been reclaimed.
    const verified=rootProcessExitConfirmed&&!error&&!remaining.length&&(!timedOut||allowAfterTimeout)
      &&(observed.observedReleased||observed.terminalUnobservedExit||observed.supported===false);
    return {...observed,remaining,error,rootProcessExitConfirmed,verified:Boolean(verified),
      verificationScope:"root-and-observed-processes",coverageIncomplete:Boolean(observed.coverageIncomplete||observed.supported===false||observed.terminalUnobservedExit),unobservedDescendants:"unknown"};
  };
  return new Promise(resolve=>{
    let finishing=null;
    const finish=()=>{
      if(finishing)return finishing;
      clearTimeout(timer);
      finishing=(async()=>{
        await waitForExit();
        const cleanupResult=await cleanup(false);
        const result={ok:!timedOut&&!spawnError&&code===0&&cleanupResult.verified,code:code==null?1:code,
          log:log.toString("utf8"),timedOut,cleanup:cleanupResult};
        if(spawnError&&!result.log)result.log=String(spawnError.message||spawnError);
        let retry=null;
        Object.defineProperty(result,"retryCleanup",{enumerable:false,value:()=>{
          if(!retry)retry=cleanup(true).then(value=>{if(!value.verified)retry=null;return value;},error=>{retry=null;throw error;});
          return retry;
        }});
        resolve(result);
      })().catch(error=>{
        const result={ok:false,code:code==null?1:code,log:log.toString("utf8"),timedOut,cleanup:{verified:false,verificationScope:"root-and-observed-processes",rootProcessExitConfirmed:Boolean(rootExited()),error:"process_cleanup_unavailable",unobservedDescendants:"unknown"}};
        Object.defineProperty(result,"retryCleanup",{enumerable:false,value:()=>cleanup(true)});
        resolve(result);
      });
      return finishing;
    };
    const take=chunk=>{
      const data=Buffer.isBuffer(chunk)?chunk:Buffer.from(String(chunk));
      log=data.length>=8000?data.subarray(-8000):Buffer.concat([log,data]).subarray(-8000);
      if(typeof onChunk==="function") {try {onChunk(data.toString("utf8"));} catch(_) { /* Progress UI cannot change process ownership. */ }}
    };
    child.stdout?.on("data",take);child.stderr?.on("data",take);
    child.once("error",error=>{spawnError=error;if(!child.pid)void finish();});
    child.once("close",value=>{code=value;closed=true;closeResolve();void finish();});
    const timer=setTimeout(()=>{timedOut=true;try {child.kill();} catch(_) {}void finish();},deadline);
  });
}

module.exports={runCliUpdate,spawnPlan};
