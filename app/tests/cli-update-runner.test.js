"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const {EventEmitter}=require("node:events"),{PassThrough}=require("node:stream");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const {runCliUpdate,spawnPlan}=require("../lib/cli-update-runner");
const {OwnedProcessRegistry}=require("../../probes/lib/owned-process-tree");
function fake(){
 const child=Object.assign(new EventEmitter(),{pid:51001,exitCode:null,signalCode:null,stdout:new PassThrough(),stderr:new PassThrough()});
 child.end=code=>{child.exitCode=code;child.emit("close",code);};
 child.kill=()=>{child.signalCode="SIGTERM";child.end(1);return true;};
 return child;
}
const complete={supported:true,observedReleased:true,remaining:[],attempts:[]};
test("cmd updater quoting is explicit, bounded to literal catalog arguments, and never uses shell:true",()=>{
 const plan=spawnPlan("C:\\Synthetic Path\\grok.cmd",["update"],"win32","C:\\Windows\\System32\\cmd.exe");
 assert.deepEqual(plan.args,["/d","/v:off","/s","/c",'""C:\\Synthetic Path\\grok.cmd" "update""']);
 assert.equal(plan.options.shell,false);assert.equal(plan.options.windowsVerbatimArguments,true);
 const barePlan=spawnPlan("npm.cmd",["install","-g","@openai/codex@latest"],"win32","C:\\Windows\\System32\\cmd.exe");
 assert.deepEqual(barePlan.args,["/d","/v:off","/s","/c",'"npm.cmd "install" "-g" "@openai/codex@latest""']);
 const metacharPlan=spawnPlan("unsafe&name.cmd",["update"],"win32","C:\\Windows\\System32\\cmd.exe");
 assert.deepEqual(metacharPlan.args,["/d","/v:off","/s","/c",'""unsafe&name.cmd" "update""']);
 for(const value of ['bad"command.cmd',"%TOKEN%.cmd","bad\ncommand.cmd"])assert.throws(()=>spawnPlan(value,["update"],"win32"));
 assert.throws(()=>spawnPlan("fixture.cmd",["%SECRET%"],"win32"));
});
test("bare PATH .cmd updater expands %~dp0 to its PATH directory rather than cwd",{skip:process.platform!=="win32"},async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"mh-bare-cmd-path-")),binDir=path.join(root,"bin dir"),workDir=path.join(root,"cwd");
 fs.mkdirSync(binDir);fs.mkdirSync(workDir);
 fs.writeFileSync(path.join(binDir,"synthetic-npm.cmd"),'@echo off\r\nsetlocal\r\nif not exist "%~dp0marker.txt" (\r\n echo WRONG_DP0=%~dp0 1>&2\r\n exit /b 1\r\n)\r\necho OK_DP0=%~1\r\nexit /b 0\r\n',"utf8");
 fs.writeFileSync(path.join(binDir,"marker.txt"),"ok","utf8");
 t.after(()=>{const resolved=path.resolve(root);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));fs.rmSync(resolved,{recursive:true,force:true});});
 const registry=new OwnedProcessRegistry();
 const env={...process.env,PATH:binDir+path.delimiter+(process.env.PATH||"")};
 const result=await runCliUpdate("synthetic-npm.cmd",["--prefix="+workDir],10000,null,{registry,env});
 if(!result.cleanup.verified&&typeof result.retryCleanup==="function")await result.retryCleanup();
 assert.equal(result.ok,true,result.log);assert.equal(result.code,0);assert.match(result.log,/OK_DP0=--prefix=/);
});
test("normal updater output is bounded and private retry handles are never serialized",async()=>{
 const child=fake(),registry={track:()=>({cleanup:async()=>complete})};let progress=0;
 const pending=runCliUpdate("synthetic.exe",["update"],1000,()=>progress++,{spawn:()=>child,registry});
 child.stdout.write("x".repeat(16000));child.stderr.write("tail");child.end(0);
 const result=await pending;assert.equal(result.ok,true);assert.equal(result.log.length,8000);assert.ok(result.log.endsWith("tail"));assert.equal(progress,2);
 assert.equal(result.cleanup.verificationScope,"root-and-observed-processes");assert.equal(result.cleanup.unobservedDescendants,"unknown");
 assert.equal(typeof result.retryCleanup,"function");assert.equal(Object.keys(result).includes("retryCleanup"),false);assert.equal(JSON.stringify(result).includes("retryCleanup"),false);
});
test("a fast unobserved normal exit reports incomplete coverage, not a zero process tree",async()=>{
 const child=fake(),registry={track:()=>({cleanup:async()=>({supported:true,observedReleased:false,terminalUnobservedExit:true,coverageIncomplete:true,remaining:[]})})};
 const pending=runCliUpdate("synthetic.exe",[],1000,null,{spawn:()=>child,registry});child.end(0);const result=await pending;
 assert.equal(result.ok,true);assert.equal(result.cleanup.verified,true);assert.equal(result.cleanup.observedReleased,false);assert.equal(result.cleanup.coverageIncomplete,true);assert.equal(result.cleanup.unobservedDescendants,"unknown");
});
test("timeout and known surviving identity retain retry ownership instead of reporting release",async()=>{
 const child=fake(),born=Date.now();let rows=[{pid:child.pid,ppid:1,creationMs:born},{pid:51002,ppid:child.pid,creationMs:born+1}],attempts=0;
 child.kill=()=>{rows=rows.filter(row=>row.pid!==child.pid);child.signalCode="SIGTERM";child.end(1);return true;};
 const registry=new OwnedProcessRegistry({supported:true,sampleProcesses:async()=>rows,killIdentity:async row=>{attempts++;if(attempts===1)throw Error("SYNTHETIC_DENIED");rows=rows.filter(r=>r.pid!==row.pid);return{status:"kill_requested"};}});
 const tree=registry.track(child,{startedAt:born});await tree.snapshot();
 const result=await runCliUpdate("synthetic.exe",[],10,null,{spawn:()=>child,registry:{track:()=>tree},exitWaitMs:10});
 assert.equal(result.ok,false);assert.equal(result.timedOut,true);assert.equal(result.cleanup.verified,false);assert.equal(result.cleanup.rootProcessExitConfirmed,true);assert.deepEqual(result.cleanup.remaining,[{pid:51002,creationMs:born+1}]);assert.equal(registry.roots.size,1);
 const retry=await result.retryCleanup();assert.equal(retry.verified,true);assert.equal(retry.observedReleased,true);assert.equal(registry.roots.size,0);assert.equal(registry.timer,null);assert.equal(attempts,2);
});
test("inventory failure cannot become verified success even when the root exited",async()=>{
 const child=fake();let failed=true;
 const registry={track:()=>({cleanup:async()=>failed?{supported:true,observedReleased:false,remaining:[],error:"process_inventory_unavailable"}:complete})};
 const pending=runCliUpdate("synthetic.exe",[],1000,null,{spawn:()=>child,registry});child.end(0);const result=await pending;
 assert.equal(result.ok,false);assert.equal(result.cleanup.verified,false);failed=false;assert.equal((await result.retryCleanup()).verified,true);
});
test("asynchronous spawn failure is a failed updater without an invented process",async()=>{
 const child=fake();child.pid=undefined;
 const pending=runCliUpdate("missing-synthetic.exe",[],1000,null,{spawn:()=>child,registry:{track:()=>({cleanup:async()=>({supported:false,observedReleased:false,remaining:[]})})}});
 child.emit("error",Object.assign(Error("SYNTHETIC_ENOENT"),{code:"ENOENT"}));const result=await pending;
 assert.equal(result.ok,false);assert.equal(result.code,1);assert.match(result.log,/SYNTHETIC_ENOENT/);assert.equal(result.cleanup.rootProcessExitConfirmed,true);
});
test("timeout with an unexited root stays unverified and supports explicit cleanup retry",async()=>{
 const child=fake();child.kill=()=>false;let rows=[{pid:child.pid,ppid:1,creationMs:Date.now()}];
 const registry=new OwnedProcessRegistry({supported:true,sampleProcesses:async()=>rows,killIdentity:async()=>{throw Error("SYNTHETIC_ROOT_STILL_RUNNING");}});
 const tree=registry.track(child);await tree.snapshot();
 const result=await runCliUpdate("synthetic.exe",[],5,null,{spawn:()=>child,registry:{track:()=>tree},exitWaitMs:5});
 assert.equal(result.timedOut,true);assert.equal(result.cleanup.rootProcessExitConfirmed,false);assert.equal(result.cleanup.verified,false);assert.equal(registry.roots.size,1);
 rows=[];child.end(1);const retry=await result.retryCleanup();assert.equal(retry.verified,true);assert.equal(registry.roots.size,0);assert.equal(registry.timer,null);
});
test("normal exit cannot hide an observed child cleanup failure",async()=>{
 const child=fake(),born=Date.now();let rows=[{pid:child.pid,ppid:1,creationMs:born},{pid:51003,ppid:child.pid,creationMs:born+1}],fail=true;
 const registry=new OwnedProcessRegistry({supported:true,sampleProcesses:async()=>rows,killIdentity:async row=>{if(fail)throw Error("SYNTHETIC_ORPHAN_DENIED");rows=rows.filter(value=>value.pid!==row.pid);return{status:"kill_requested"};}});
 const tree=registry.track(child,{startedAt:born});await tree.snapshot();
 const pending=runCliUpdate("synthetic.exe",[],1000,null,{spawn:()=>child,registry:{track:()=>tree}});rows=rows.filter(row=>row.pid!==child.pid);child.end(0);const result=await pending;
 assert.equal(result.ok,false);assert.equal(result.code,0);assert.equal(result.cleanup.rootProcessExitConfirmed,true);assert.equal(result.cleanup.verified,false);assert.equal(registry.roots.size,1);
 fail=false;assert.equal((await result.retryCleanup()).verified,true);assert.equal(registry.roots.size,0);
});
test("actual self-owned Node updater exits normally and cleans its observed process registration",async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),"mh-update-runner-")),gate=path.join(root,"finish"),script=path.join(root,"fixture.cjs");
 fs.writeFileSync(script,"const fs=require('node:fs');process.stdout.write('SELF_OWNED_READY');setInterval(()=>{if(fs.existsSync(process.argv[2]))process.exit(0);},10);");
 t.after(()=>{const resolved=path.resolve(root);assert.equal(path.dirname(resolved),path.resolve(os.tmpdir()));assert.ok(path.basename(resolved).startsWith("mh-update-runner-"));fs.rmSync(resolved,{recursive:true,force:true});});
 const registry=new OwnedProcessRegistry();let observed;
 const tracking={track:child=>{
  const tree=registry.track(child);
  tree.snapshot().then(snapshot=>{observed=snapshot;fs.writeFileSync(gate,"complete");},()=>fs.writeFileSync(gate,"complete"));
  return tree;
 }};
 const result=await runCliUpdate(process.execPath,[script,gate],30000,null,{registry:tracking});
 assert.equal(result.ok,true);assert.equal(result.code,0);assert.equal(result.timedOut,false);assert.match(result.log,/SELF_OWNED_READY/);assert.equal(result.cleanup.rootProcessExitConfirmed,true);assert.equal(result.cleanup.unobservedDescendants,"unknown");
 if(process.platform==="win32"){assert.ok(observed.rootIdentity);assert.equal(result.cleanup.observedReleased,true);assert.equal(registry.roots.size,0);assert.equal(registry.timer,null);}
});
test("actual self-owned Node updater times out, exits, and requires explicit cleanup retry",async()=>{
 const registry=new OwnedProcessRegistry();
 const result=await runCliUpdate(process.execPath,["-e","process.stdout.write('SELF_OWNED_TIMEOUT');setInterval(()=>{},1000)"],500,null,{registry,exitWaitMs:2000});
 assert.equal(result.ok,false);assert.equal(result.timedOut,true);assert.equal(result.cleanup.verified,false);
 assert.equal(result.cleanup.rootProcessExitConfirmed,true);assert.match(result.log,/SELF_OWNED_TIMEOUT/);
 const retried=await result.retryCleanup();assert.equal(retried.verified,true);assert.equal(retried.unobservedDescendants,"unknown");
 assert.equal(registry.roots.size,0);assert.equal(registry.timer,null);
});
