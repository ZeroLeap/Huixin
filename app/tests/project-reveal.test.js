"use strict";
const { test }=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),os=require("node:os"),path=require("node:path"),child=require("node:child_process");
const {revealProject,localPath,fixedDriveType}=require("../lib/project-reveal");
test("reveal rejects UNC/device/relative/command-like inputs and network drives before filesystem access",async()=>{
  for(const value of ["\\\\server\\share","\\\\?\\C:\\project","\\\\.\\C:\\project","relative","C:\\a\ncommand","C:\\a:stream"]){assert.equal(localPath(value),false);await assert.rejects(revealProject({path:value},{platform:"win32",driveProbe:()=>{throw Error("MUST_NOT_PROBE");}}),e=>e.statusCode===400);}
  const original=fs.promises.lstat;let stats=0;fs.promises.lstat=async()=>{stats++;throw Error("MUST_NOT_TOUCH_NETWORK");};
  try{for(const type of [0,1,2,4,5,6,undefined])await assert.rejects(revealProject({path:"Z:\\never-touch"},{platform:"win32",driveProbe:async()=>type}),e=>e.statusCode===409);assert.equal(stats,0);}finally{fs.promises.lstat=original;}
});
test("drive probe uses fixed system PowerShell, constant command and only a validated letter in minimal environment",async()=>{
  const original=child.execFile;let invocation;
  child.execFile=(exe,args,options,callback)=>{invocation={exe,args,options};callback(null,"3\r\n");};
  try{assert.equal(await fixedDriveType("D"),3);assert.match(invocation.exe,/System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);assert.deepEqual(invocation.args.slice(0,4),["-NoLogo","-NoProfile","-NonInteractive","-Command"]);assert.equal(invocation.args.length,5);assert.equal(invocation.options.shell,false);assert.equal(invocation.options.windowsHide,true);assert.equal(invocation.options.timeout,3000);assert.equal(invocation.options.maxBuffer,1024);assert.equal(invocation.options.env.MH_REVEAL_DRIVE,"D");assert.deepEqual(Object.keys(invocation.options.env).sort(),["MH_REVEAL_DRIVE","SystemRoot","windir"].sort());assert.ok(!invocation.args.includes("Bypass"));await assert.rejects(fixedDriveType("D;evil"),e=>e.statusCode===400);
    child.execFile=(exe,args,options,callback)=>callback(null,"Unknown");await assert.rejects(fixedDriveType("C"),e=>e.statusCode===409);
  }finally{child.execFile=original;}
});
test("reveal rejects a junction before following it and an unobserved launch cannot be success",{skip:process.platform!=="win32"},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mh-project-reveal-")),target=path.join(dir,"target"),link=path.join(dir,"alias");fs.mkdirSync(target);fs.symlinkSync(target,link,"junction");
  t.after(()=>{assert.equal(path.resolve(path.dirname(dir)),path.resolve(os.tmpdir()));assert.match(path.basename(dir),/^mh-project-reveal-/);fs.rmSync(dir,{recursive:true});});
  let launches=0;await assert.rejects(revealProject({path:link},{driveProbe:async()=>3,launcher:async()=>{launches++;return{launchObserved:true};}}),e=>e.statusCode===400);assert.equal(launches,0);
  await assert.rejects(revealProject({path:target},{driveProbe:async()=>3,launcher:async()=>({launchObserved:false})}),e=>e.statusCode===502);
});

function macFixture() {
  const reads = [], launches = [];
  const directory = (dev, ino) => ({ dev, ino, isSymbolicLink: () => false, isDirectory: () => true });
  const filesystem = {
    async lstat(name) { reads.push(name); return directory(name === "/" ? 1 : 2, name.length); },
    async realpath(name) { return name; },
  };
  const options = { platform: "darwin", filesystem, launcher: async (...args) => { launches.push(args); return { launchObserved: true }; } };
  return { options, filesystem, reads, launches };
}
test("Finder validates absolute paths, links and system device identities before launching", async () => {
  const { options, filesystem, reads, launches } = macFixture();
  for (const value of ["/", "//host/dir", "smb://host/share", "x", "/Users/../foo", "/Users/a\ncmd", "C:\\path"]) {
    await assert.rejects(revealProject({ path: value }, options), { statusCode: 400 });
  }
  for (const value of ["/Network/share", "/Volumes/shared", "/net/example"]) {
    await assert.rejects(revealProject({ path: value }, options), { statusCode: 409 });
  }
  assert.equal(reads.length, 0);
  const original = filesystem.lstat;
  const path = "/Users/example/Project";
  for (const [changes, statusCode] of [[{ isSymbolicLink: () => true }, 400], [{ isDirectory: () => false }, 400], [{ dev: 99 }, 409]]) {
    filesystem.lstat = async name => ({ ...await original(name), ...(name === "/Users/example" ? changes : {}) });
    await assert.rejects(revealProject({ path }, options), { statusCode });
    assert.ok(!reads.includes(path));
  }
  filesystem.lstat = original;
  filesystem.realpath = async () => "/Users/other/Project";
  await assert.rejects(revealProject({ path }, options), { statusCode: 409 });
  assert.equal(launches.length, 0);
});
test("Finder reports launch only after a successful open exit and does not infer a window", async t => {
  const { options } = macFixture(), path = "/Users/example/My & test";
  await assert.rejects(revealProject({ path }, { ...options, launcher: async () => ({ launchObserved: false }) }), { statusCode: 502 });
  const calls = [];
  t.mock.method(child, "execFile", (exe, args, opts, cb) => {
    calls.push({ exe, args, opts });
    cb(calls.length === 1 ? new Error("synthetic open error") : null);
  });
  delete options.launcher;
  await assert.rejects(revealProject({ path }, options), { statusCode: 502 });
  assert.deepEqual(await revealProject({ path }, options), { launchObserved: true, windowObserved: false, path });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].exe, "/usr/bin/open");
  assert.equal(calls[0].opts.shell, false);
  assert.deepEqual(calls[0].args, ["-a", "/System/Library/CoreServices/Finder.app", path]);
});
