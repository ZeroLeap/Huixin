"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const {checkCliUpdates,updateCli,attachCliUpdates}=require("../lib/cli-updates");
function fixture(version="1.0.0", id="grok") {
  let value=version; const calls=[];
  const scanner={scanVersionsAsync:async force=>{calls.push(force);return[{id,name:id,found:true,command:"C:\\synthetic\\"+id+".exe",versionText:id+" "+value}];},scanHarnessesAsync:async()=>{throw Error("AUTH_SCAN_NOT_ALLOWED");},status:()=>({scanning:false})};
  return{scanner,calls,setVersion:v=>{value=v;}};
}
test("version checks refresh installed metadata while only public latest is cached",async()=>{
 const f=fixture();let reads=0;const opts={scanner:f.scanner,now:()=>1000,latestReader:async()=>{reads++;return"2.0.0";}};
 const a=(await checkCliUpdates(true,opts))[0];assert.equal(a.installed,"grok 1.0.0");assert.equal(a.checkState,"stable_reference_available");assert.equal(a.channelVerified,false);
 f.setVersion("2.0.0");const b=(await checkCliUpdates(false,opts))[0];assert.equal(b.installed,"grok 2.0.0");assert.equal(b.updateAvailable,false);assert.equal(b.checkState,"stable_reference_current");assert.equal(reads,1);assert.equal(f.calls.length,2);
});
test("prerelease is below release and failed latest lookup stays unknown",async()=>{
 const f=fixture("2.0.0-rc.1","codex");const row=(await checkCliUpdates(true,{scanner:f.scanner,latestReader:async()=>"2.0.0"}))[0];
 assert.equal(row.updateAvailable,true);
 assert.equal(row.checkState,"stable_reference_available");assert.equal(row.channelVerified,false);assert.equal(row.updateSupported,false);
 const unavailable=(await checkCliUpdates(true,{scanner:f.scanner,latestReader:async()=>null}))[0];assert.equal(unavailable.checkState,"unknown");assert.equal(unavailable.latest,null);assert.equal(unavailable.updateAvailable,false);
});
test("Grok prerelease and missing metadata scanner never fall back to stable or authentication scans",async()=>{
 const f=fixture("2.0.0-alpha.1");let latestReads=0;
 const row=(await checkCliUpdates(true,{scanner:f.scanner,latestReader:async()=>{latestReads++;return"3.0.0";}}))[0];
 assert.equal(row.checkState,"unknown");assert.equal(row.updateSupported,false);assert.equal(latestReads,0);
 let fullScans=0;await assert.rejects(checkCliUpdates(false,{scanner:{scanHarnessesAsync:async()=>{fullScans++;return[];}}}),error=>error.code==="CLI_VERSION_SCAN_UNSUPPORTED");assert.equal(fullScans,0);
});
test("successful updater exit without reaching target is not reported as installed",async()=>{
 const f=fixture();let runs=0;
 const result=await updateCli("grok",{scanner:f.scanner,latestReader:async()=>"2.0.0",runChild:async()=>{runs++;return{ok:true,code:0,log:"manual upgrade required"};}});
 assert.equal(runs,1);assert.equal(result.ok,false);assert.equal(result.verified,false);assert.equal(result.error,"update_version_unconfirmed");
});
test("verified update refreshes version and redacts logs",async()=>{
 const f=fixture();const result=await updateCli("grok",{scanner:f.scanner,latestReader:async()=>"2.0.0",runChild:async(_command,args,_timeout,onChunk)=>{assert.deepEqual(args,["update"]);onChunk("token=SYNTHETIC_SECRET_ONLY\n");f.setVersion("2.0.0");return{ok:true,code:0,log:"token=SYNTHETIC_SECRET_ONLY"};}});
 assert.equal(result.ok,true);assert.equal(result.verified,true);assert.equal(result.after,"grok 2.0.0");assert.doesNotMatch(result.log,/SYNTHETIC_SECRET_ONLY/);
});
test("real attach guard rejects queued source and does not invoke installer",async()=>{
 const f=fixture();let runs=0;const relay={harnessScanner:f.scanner,store:{state:{tasks:{queued:{id:"queued",status:"queued",engine:"grok",input:{engine:"grok"}}},sessions:{},connections:{}}},jobs:new Map(),runtimes:new Map(),registry:{temporaryAdapterStatus:()=>({remaining:0,handles:[]})}};
 attachCliUpdates(relay,{latestReader:async()=>"2.0.0",runChild:async()=>{runs++;throw Error("NO_INSTALLER");}});
 await assert.rejects(relay.updateCli("grok"),error=>error.code==="CLI_UPDATE_BUSY"&&error.statusCode===409);assert.equal(runs,0);
});
test("metadata-only scanner detects changed files and configured commands without reading authentication",async()=>{
 const {EventEmitter}=require("node:events"),{createHarnessScanner}=require("../lib/harnesses");const calls=[];let version="1.0.0",reads=0;
 const paths=new Set(["C:\\synthetic\\grok.exe","C:\\other\\grok.exe"]);
 const scanner=createHarnessScanner({platform:"win32",env:{PATH:""},catalog:[{id:"grok",name:"Grok",bins:["grok"],knownPaths:["C:\\synthetic\\grok.exe"]}],fs:{existsSync:p=>paths.has(p),statSync:p=>({isFile:()=>paths.has(p)}),readFileSync:()=>{reads++;throw Error("NO_AUTH");}},spawn:(command,args)=>{calls.push({command,args});assert.deepEqual(args,["--version"]);const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>true;queueMicrotask(()=>{child.stdout.emit("data",Buffer.from("grok "+version));child.emit("close",0);});return child;}});
 try{assert.equal((await scanner.scanVersionsAsync(true))[0].versionText,"grok 1.0.0");version="2.0.0";const row=(await scanner.scanVersionsAsync(true,{commands:{grok:"C:\\other\\grok.exe"}}))[0];assert.equal(row.versionText,"grok 2.0.0");assert.equal(row.command,"C:\\other\\grok.exe");assert.equal(row.matchesConnection,true);assert.equal(reads,0);assert.equal(calls.length,2);}finally{await scanner.close();}
});
test("the update reservation blocks engine admission and never exposes sensitive progress",async()=>{
 const {createEngineRegistry}=require("../lib/engines"),{parseCliProgress}=require("../lib/cli-updates");const f=fixture();let release;let creates=0;
 const pending=updateCli("grok",{scanner:f.scanner,latestReader:async()=>"2.0.0",runChild:async()=>new Promise(resolve=>{release=()=>{f.setVersion("2.0.0");resolve({ok:true,code:0,log:""});};})});
 for(let i=0;i<100&&!release;i++)await Promise.resolve();assert.equal(typeof release,"function");
 const registry=createEngineRegistry({getConnections:()=>({grok:{id:"grok",protocol:"acp",command:"C:\\synthetic\\grok.exe"}}),resolveEngines:()=>[],createGrok:()=>{creates++;return{};}});
 assert.throws(()=>registry.create("grok",{executionMode:"read-only"}),error=>error.code==="CLI_UPDATING");assert.equal(creates,0);release();assert.equal((await pending).verified,true);
 const progress=parseCliProgress("Authorization: Basic SYNTHETIC_BASIC_ONLY\nOPENAI_API_KEY=opaque-synthetic-value\n",{});
 assert.doesNotMatch(JSON.stringify(progress),/SYNTHETIC_BASIC_ONLY|opaque-synthetic-value/);
});

test("cleanup failure retains admission lease and the next explicit request only cleans",async()=>{
 const {isCliUpdating,snapshotUpdate}=require("../lib/cli-updates");const f=fixture();let runs=0,retries=0;
 const opts={scanner:f.scanner,latestReader:async()=>"2.0.0",runChild:async()=>{runs++;return{ok:false,code:1,timedOut:true,log:"",cleanup:{verified:false,remaining:[{pid:12345}],unobservedDescendants:"unknown"},retryCleanup:async()=>{retries++;return{verified:true,remaining:[],unobservedDescendants:"unknown"};}};}};
 const failed=await updateCli("grok",opts);assert.equal(failed.needsCleanup,true);assert.equal(isCliUpdating("grok"),true);assert.equal(snapshotUpdate("grok").phase,"cleanup_failed");
 const row=(await checkCliUpdates(false,opts))[0];assert.equal(row.needsCleanup,true);assert.equal(row.updating,true);
 const cleaned=await updateCli("grok",opts);assert.equal(cleaned.cleaned,true);assert.equal(cleaned.cleanupOnly,true);assert.equal(cleaned.updated,false);assert.equal(cleaned.verified,false);assert.equal(cleaned.retryUpdateRequired,true);assert.equal(runs,1);assert.equal(retries,1);assert.equal(isCliUpdating("grok"),false);
 const stale=await updateCli("grok",{...opts,cleanupOnly:true});assert.equal(stale.cleaned,true);assert.equal(stale.updated,false);assert.equal(stale.cleanupOnly,true);assert.equal(runs,1);assert.equal(retries,1);
});

test("progress keeps incomplete secrets private across chunks and suppresses oversized lines",()=>{
 const {parseCliProgress}=require("../lib/cli-updates");
 for(const prefix of ["sk-1234567890123456","Authorization: Bearer opaque-prefix","xai-1234567890123456"]){
  const first=parseCliProgress(prefix,{});assert.equal(first.log,"");assert.equal(first.line,"");
  const second=parseCliProgress("SYNTHETIC_SECRET_TAIL_ONLY\n",first);assert.doesNotMatch(JSON.stringify(second),/SYNTHETIC_SECRET_TAIL_ONLY|1234567890123456|opaque-prefix/);
 }
 let progress=parseCliProgress("Authorization: Bearer "+"a".repeat(17000),{});assert.equal(progress.log,"");
 progress=parseCliProgress("SYNTHETIC_SECRET_TAIL_ONLY\nDownload 20%\n",progress);assert.doesNotMatch(JSON.stringify(progress),/SYNTHETIC_SECRET_TAIL_ONLY|aaaaa/);assert.match(progress.log,/已隐藏/);assert.equal(progress.percent,20);
});

test("metadata flight identity includes command and updater permission",async()=>{
 const {EventEmitter}=require("node:events"),{createHarnessScanner}=require("../lib/harnesses");let release;const calls=[];
 const paths=new Set(["C:\\synthetic\\grok.exe","C:\\other\\grok.exe"]);
 const scanner=createHarnessScanner({platform:"win32",env:{PATH:""},catalog:[{id:"grok",name:"Grok",bins:["grok"],knownPaths:[...paths][0]}],fs:{existsSync:p=>paths.has(p),statSync:p=>({isFile:()=>paths.has(p)}),readFileSync:()=>{throw Error("NO_AUTH");}},spawn:(command,args)=>{calls.push({command,args});assert.deepEqual(args,["--version"]);const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>true;const done=()=>{child.stdout.emit("data",Buffer.from("grok "+(calls.length===1?"1.0.0":"2.0.0")));child.emit("close",0);};if(calls.length===1)release=done;else queueMicrotask(done);return child;}});
 try{
  const first=scanner.scanVersionsAsync(true,{commands:{grok:"C:\\synthetic\\grok.exe"}});for(let i=0;i<50&&!release;i++)await Promise.resolve();
  const changed=scanner.scanVersionsAsync(true,{commands:{grok:"C:\\other\\grok.exe"}});release();await first;assert.equal((await changed)[0].command,"C:\\other\\grok.exe");assert.equal(calls.length,2);
  const ordinary=scanner.scanVersionsAsync(true,{commands:{grok:"C:\\other\\grok.exe"}});
  const updater=scanner.scanVersionsAsync(true,{commands:{grok:"C:\\other\\grok.exe"},allowUpdatingId:"grok"});
  await ordinary;assert.equal((await updater)[0].versionText,"grok 2.0.0");assert.equal(calls.length,4);
 }finally{await scanner.close();}
});
