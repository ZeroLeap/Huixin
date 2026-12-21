"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), syncFs = require("node:fs");
const path = require("node:path"), os = require("node:os"), vm = require("node:vm");

function loadTools(overrides = {}) {
  const filename = path.resolve(__dirname, "../adapters/pi-tools.js"), module = { exports: {} };
  const localRequire = name => name in overrides ? overrides[name] : require(name);
  vm.runInNewContext("(function(require,module,exports){" + syncFs.readFileSync(filename, "utf8") + "\nmodule.exports.__runCommand = runCommand;})", {
    Buffer, process: overrides.__process || process, setTimeout: overrides.__setTimeout || setTimeout, clearTimeout: overrides.__clearTimeout || clearTimeout, AbortController,
  }, { filename })(localRequire, module, module.exports);
  return module.exports;
}
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-pi-tool-safety-"));
  const projectRoot = path.join(root, "project"), sessionRoot = path.join(root, "sessions");
  await fs.mkdir(projectRoot); await fs.mkdir(sessionRoot);
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-pi-tool-safety-/);
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, projectRoot, sessionRoot };
}

for (const failure of ["cancel", "write-failure"]) {
  test(`file replacement preserves original contents when ${failure} occurs after a destructive operation`, async t => {
    const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"), controller = new AbortController();
    await fs.writeFile(target, "ORIGINAL_EVIDENCE");
    const fakeFs = { ...fs, async open(file, flags, mode) {
      const handle = await fs.open(file, flags, mode), destructive = file === target && (flags & syncFs.constants.O_RDWR) !== 0;
      if (!destructive) return handle;
      return new Proxy(handle, { get(object, key) {
        if (key === "truncate") return async (...args) => { const value = await object.truncate(...args); if (failure === "cancel") controller.abort(); return value; };
        if (key === "writeFile") return async (...args) => {
          if (failure === "write-failure") throw Object.assign(Error("SYNTHETIC_DISK_FAILURE"), { code: "ENOSPC" });
          const value = await object.writeFile(...args); controller.abort(); return value;
        };
        const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
      } });
    } };
    const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
    await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write", { path: "report.txt", content: "NEW_CONTENT" }, controller.signal));
    assert.equal(await fs.readFile(target, "utf8"), "ORIGINAL_EVIDENCE");
    assert.deepEqual(await fs.readdir(f.projectRoot), ["report.txt"]);
  });
}

test("an existing file retains its inode and cancellation after a durable commit cannot report the write as absent", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"), controller = new AbortController();
  await fs.writeFile(target, "ORIGINAL");
  const before = await fs.stat(target); let commits = 0;
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (file !== target || !(flags & syncFs.constants.O_RDWR)) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "sync") return async () => { await object.sync(); commits++; controller.abort(); };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
  const result = await tools.find(x => x.name === "mh_write_file").execute("write", { path: "report.txt", content: "COMMITTED" }, controller.signal);
  assert.equal(commits, 1); assert.equal(await fs.readFile(target, "utf8"), "COMMITTED");
  assert.equal((await fs.stat(target)).ino, before.ino);
  assert.match(result.content[0].text, /^Wrote /);
});

test("a read-only owner cannot read another native session's command log even when its absolute path is known", async t => {
  const f = await fixture(t), toolsModule = loadTools(), make = ownerSessionId => toolsModule.createRestrictedTools({ ...f, ownerSessionId,
    executionMode: "full", getExecutionContext: () => ({ turnId: "turn-one", taskId: "task-one" }) });
  const a = await make("native-session-a"), b = await make("native-session-b");
  const command = `"${process.execPath}" -e "process.stdout.write('OWNER_A_OUTPUT')"`;
  const result = await a.find(x => x.name === "mh_run_command").execute("command-a", { command });
  const readonlyA = await toolsModule.createRestrictedTools({ ...f, ownerSessionId: "native-session-a", executionMode: "read-only" });
  const readonlyB = await toolsModule.createRestrictedTools({ ...f, ownerSessionId: "native-session-b", executionMode: "read-only" });
  assert.match((await readonlyA.find(x => x.name === "mh_read_file").execute("read-a", { path: result.details.outputPath })).content[0].text, /OWNER_A_OUTPUT/);
  await assert.rejects(readonlyB.find(x => x.name === "mh_read_file").execute("read-b", { path: result.details.outputPath }), { code: "PI_TOOL_POLICY" });
  assert.ok(b.length > 0);
});

test("a cancelled new file and a failed atomic publish leave no empty target or staged plaintext", async t => {
  for (const kind of ["new-cancel", "publish-failure"]) {
    const f = await fixture(t), controller = new AbortController(), target = path.join(f.projectRoot, "report.txt");
    const fakeFs = { ...fs, async link() { throw Object.assign(Error("SYNTHETIC_PUBLISH_FAILURE"), { code: "EPERM" }); },
      async open(file, flags, mode) {
        const handle = await fs.open(file, flags, mode);
        if (!(flags & syncFs.constants.O_WRONLY)) return handle;
        return new Proxy(handle, { get(object, key) {
          if (key === "writeFile" && kind === "new-cancel") return async (...args) => { await object.writeFile(...args); controller.abort(); };
          const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
        } });
      } };
    const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
    await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write", { path: "report.txt", content: "NEW" }, controller.signal));
    if (kind === "new-cancel") assert.deepEqual(await fs.readdir(f.projectRoot), []);
    else assert.deepEqual(await fs.readdir(f.projectRoot), []);
  }
});

test("new-file publication cannot overwrite a target created after the final absence check", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "new.txt");
  const fakeFs = { ...fs, async link(from, to) { await fs.writeFile(to, "EXTERNAL_NEW_FILE", { flag: "wx" }); return fs.link(from, to); } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
  await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write", { path: "new.txt", content: "OURS" }), { code: "EEXIST" });
  assert.equal(await fs.readFile(target, "utf8"), "EXTERNAL_NEW_FILE"); assert.deepEqual(await fs.readdir(f.projectRoot), ["new.txt"]);
  const normal = await loadTools().createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
  await normal.find(x => x.name === "mh_write_file").execute("normal", { path: "fresh.txt", content: "NORMAL_NEW_FILE" });
  assert.match((await normal.find(x => x.name === "mh_read_file").execute("read", { path: "fresh.txt" })).content[0].text, /^NORMAL_NEW_FILE/);
  assert.deepEqual((await fs.readdir(f.projectRoot)).sort(), ["fresh.txt", "new.txt"]);
});

test("a changed existing target and a substituted open descriptor are rejected without overwriting unrelated bytes", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"), outside = path.join(f.root, "outside.txt");
  await fs.writeFile(target, "ORIGINAL"); await fs.writeFile(outside, "OUTSIDE");
  let stageWritten = false;
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (!(flags & syncFs.constants.O_WRONLY)) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "writeFile") return async (...args) => { await object.writeFile(...args); await fs.writeFile(target, "EXTERNALLY_CHANGED"); stageWritten = true; };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
  await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write", { path: "report.txt", content: "NEW" }), { code: "PI_TOOL_POLICY" });
  assert.equal(stageWritten, true); assert.equal(await fs.readFile(target, "utf8"), "EXTERNALLY_CHANGED");
  const substituted = { ...fs, open: (file, ...args) => fs.open(file === target ? outside : file, ...args) };
  const read = (await loadTools({ "node:fs/promises": substituted }).createRestrictedTools({ ...f, executionMode: "read-only" })).find(x => x.name === "mh_read_file");
  await assert.rejects(read.execute("read", { path: "report.txt" }), { code: "PI_TOOL_POLICY" });
  assert.equal(await fs.readFile(outside, "utf8"), "OUTSIDE");
});

test("owned log recovery survives a new tools instance but rejects missing or altered ownership metadata", async t => {
  const f = await fixture(t), module = loadTools(), ownerSessionId = "native-owner";
  const tools = await module.createRestrictedTools({ ...f, ownerSessionId, executionMode: "full", getExecutionContext: () => ({ turnId: "turn-a", taskId: "task-a" }) });
  const output = await tools.find(x => x.name === "mh_run_command").execute("command-a", { command: `"${process.execPath}" -e "process.stdout.write('OWNED')"` });
  const read = (await module.createRestrictedTools({ ...f, ownerSessionId, executionMode: "read-only", getExecutionContext: () => ({ turnId: "turn-b", taskId: "task-b" }) })).find(x => x.name === "mh_read_file");
  assert.match((await read.execute("read", { path: output.details.outputPath })).content[0].text, /OWNED/);
  const manifestPath = `${output.details.outputPath}.owner.json`, manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  assert.equal(manifest.nativeSessionId, ownerSessionId); assert.equal(manifest.taskId, "task-a"); assert.equal(manifest.turnId, "turn-a"); assert.equal(manifest.toolCallId, "command-a");
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, toolCallId: "another-call" }));
  await assert.rejects(read.execute("read", { path: output.details.outputPath }), { code: "PI_TOOL_POLICY" });
  await fs.unlink(manifestPath);
  await assert.rejects(read.execute("read", { path: output.details.outputPath }));
});

test("full and restricted reads cannot bypass command ownership with relative paths or junction aliases", async t => {
  const f = await fixture(t), module = loadTools();
  const a = await module.createRestrictedTools({ ...f, ownerSessionId: "native-a", executionMode: "full", getExecutionContext: () => ({ turnId: "turn-a", taskId: "task-a" }) });
  const output = await a.find(x => x.name === "mh_run_command").execute("owned", { command: `"${process.execPath}" -e "process.stdout.write('PRIVATE_A')"` });
  const alias = path.join(f.projectRoot, "log-alias");
  await fs.symlink(path.dirname(output.details.outputPath), alias, process.platform === "win32" ? "junction" : "dir");
  for (const executionMode of ["read-only", "full"]) {
    const b = await module.createRestrictedTools({ ...f, ownerSessionId: "native-b", executionMode });
    const read = b.find(x => x.name === "mh_read_file");
    for (const input of [path.relative(f.projectRoot, output.details.outputPath), path.join(alias, path.basename(output.details.outputPath))]) {
      await assert.rejects(read.execute("read-b", { path: input }), { code: "PI_TOOL_POLICY" });
      if (executionMode === "full") await assert.rejects(b.find(x => x.name === "mh_write_file").execute("write-b", { path: input, content: "must-not-poison" }), { code: "PI_TOOL_POLICY" });
    }
  }
  assert.match(await fs.readFile(output.details.outputPath, "utf8"), /PRIVATE_A/);
});

test("failed compensation retains the exact original backup and blocks reopening a partial file as a confirmed result", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"), original = "ORIGINAL_RECOVERABLE_EVIDENCE";
  await fs.writeFile(target, original);
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (file !== target || !(flags & syncFs.constants.O_RDWR)) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "writeFile") return async value => { await object.write(Buffer.from(value), 0, 3, 0); throw Object.assign(Error("SYNTHETIC_WRITE_DISK_FULL"), { code: "ENOSPC" }); };
      if (key === "write") return async () => { throw Object.assign(Error("SYNTHETIC_RESTORE_DISK_FULL"), { code: "ENOSPC" }); };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const module = loadTools({ "node:fs/promises": fakeFs }), options = { ...f, ownerSessionId: "native-a", executionMode: "project", approve: async () => {}, getExecutionContext: () => ({ turnId: "turn-a", taskId: "task-a" }) };
  const write = (await module.createRestrictedTools(options)).find(x => x.name === "mh_write_file");
  const error = await write.execute("write-a", { path: "report.txt", content: "NEW_VALUE" }).then(() => null, error => error);
  assert.equal(error.code, "PI_WRITE_RECOVERY_REQUIRED"); assert.ok(error.recoveryId);
  const record = JSON.parse(await fs.readFile(error.recoveryPath, "utf8"));
  assert.equal(record.state, "applying"); assert.equal(record.toolCallId, "write-a"); assert.equal(record.nativeSessionId, "native-a");
  assert.equal(await fs.readFile(path.join(path.dirname(error.recoveryPath), `${error.recoveryId}.bin`), "utf8"), original);
  const reloaded = await loadTools().createRestrictedTools({ ...options, executionMode: "read-only" });
  await assert.rejects(reloaded.find(x => x.name === "mh_read_file").execute("read-a", { path: "report.txt" }), { code: "PI_WRITE_RECOVERY_REQUIRED" });
  assert.notEqual(await fs.readFile(target, "utf8"), original);
  const full = await loadTools().createRestrictedTools({ ...options, executionMode: "full" });
  const backupPath = path.join(path.dirname(error.recoveryPath), `${error.recoveryId}.bin`), alias = path.join(f.projectRoot, "recovery-alias");
  await fs.symlink(path.dirname(backupPath), alias, process.platform === "win32" ? "junction" : "dir");
  for (const file of [backupPath, path.join(alias, path.basename(backupPath)), error.recoveryPath]) {
    await assert.rejects(full.find(x => x.name === "mh_read_file").execute("read-internal", { path: file }), { code: "PI_TOOL_POLICY" });
    await assert.rejects(full.find(x => x.name === "mh_write_file").execute("write-internal", { path: file, content: "must-not-change" }), { code: "PI_TOOL_POLICY" });
  }
  assert.equal(await fs.readFile(backupPath, "utf8"), original);
});

test("compensation refuses another writer's bytes and leaves an owned recovery reference", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"); await fs.writeFile(target, "ORIGINAL");
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (file !== target || !(flags & syncFs.constants.O_RDWR)) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "writeFile") return async () => { await fs.writeFile(target, "EXTERNAL_WRITER_VALUE"); throw Error("SYNTHETIC_WRITE_INTERRUPTED"); };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, ownerSessionId: "native-a", executionMode: "project", approve: async () => {} });
  await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write-a", { path: "report.txt", content: "NEW" }), { code: "PI_WRITE_RECOVERY_REQUIRED" });
  assert.equal(await fs.readFile(target, "utf8"), "EXTERNAL_WRITER_VALUE");
});

test("an owned host exiting after truncate retains a durable original and a pending recovery record on reopen", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"); await fs.writeFile(target, "ORIGINAL_BEFORE_HOST_EXIT");
  const script = `const fs=require('node:fs/promises'),s=require('node:fs'),vm=require('node:vm');
    const [projectRoot,sessionRoot,filename]=process.argv.slice(1),target=require('node:path').join(projectRoot,'report.txt');
    const wrapped={...fs,async open(file,flags,mode){const h=await fs.open(file,flags,mode);if(file!==target||!(flags&s.constants.O_RDWR))return h;
      return new Proxy(h,{get(o,k){if(k==='truncate')return async(...a)=>{await o.truncate(...a);process.exit(23)};const v=o[k];return typeof v==='function'?v.bind(o):v}})}};
    const module={exports:{}};vm.runInNewContext('(function(require,module,exports){'+s.readFileSync(filename,'utf8')+'\\n})',{Buffer,process,setTimeout,clearTimeout,AbortController})
      (n=>n==='node:fs/promises'?wrapped:require(n),module,module.exports);
    module.exports.createRestrictedTools({projectRoot,sessionRoot,ownerSessionId:'native-crash',executionMode:'project',approve:async()=>{},getExecutionContext:()=>({taskId:'task-crash',turnId:'turn-crash'})})
      .then(t=>t.find(x=>x.name==='mh_write_file').execute('write-crash',{path:'report.txt',content:'NEW_VALUE'})).then(()=>process.exit(0),()=>process.exit(24));`;
  // Only this self-contained Node helper and the fixture's own paths execute.
  const child = require("node:child_process").spawn(process.execPath, ["-e", script, f.projectRoot, f.sessionRoot, path.resolve(__dirname, "../adapters/pi-tools.js")], { windowsHide: true, stdio: "ignore" });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  t.after(async () => { if (child.exitCode == null && child.signalCode == null) child.kill(); await exited; });
  assert.equal(await exited, 23);
  assert.equal(await fs.readFile(target, "utf8"), "");
  const directory = path.join(f.sessionRoot, "tool-write-backups"), files = await fs.readdir(directory), name = files.find(name => name.endsWith(".json"));
  const record = JSON.parse(await fs.readFile(path.join(directory, name), "utf8"));
  assert.equal(record.state, "applying"); assert.equal(record.taskId, "task-crash"); assert.equal(record.toolCallId, "write-crash");
  assert.equal(await fs.readFile(path.join(directory, `${record.recoveryId}.bin`), "utf8"), "ORIGINAL_BEFORE_HOST_EXIT");
  const tools = await loadTools().createRestrictedTools({ ...f, ownerSessionId: "native-crash", executionMode: "read-only" });
  await assert.rejects(tools[0].execute("read", { path: "report.txt" }), { code: "PI_WRITE_RECOVERY_REQUIRED" });
});

test("failed committed-journal replacement preserves the previous complete recovery record and blocks path aliases", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"); await fs.writeFile(target, "ORIGINAL");
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (!String(file).endsWith(".tmp")) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "writeFile") return async value => {
        if (String(value).includes('"state":"committed"')) throw Object.assign(Error("SYNTHETIC_JOURNAL_FULL"), { code: "ENOSPC" });
        return object.writeFile(value);
      };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const options = { ...f, ownerSessionId: "native-a", executionMode: "full" };
  const write = (await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools(options)).find(x => x.name === "mh_write_file");
  const err = await write.execute("write-a", { path: "report.txt", content: "COMMITTED_CONTENT" }).then(() => null, err => err);
  assert.equal(err.code, "PI_WRITE_RECOVERY_REQUIRED");
  const record = JSON.parse(await fs.readFile(err.recoveryPath, "utf8"));
  assert.equal(record.state, "applying"); assert.equal(record.target, target); assert.equal(record.nativeSessionId, "native-a");
  assert.equal(await fs.readFile(target, "utf8"), "COMMITTED_CONTENT");
  assert.equal(await fs.readFile(path.join(path.dirname(err.recoveryPath), `${record.recoveryId}.bin`), "utf8"), "ORIGINAL");
  const alias = path.join(f.root, "project-alias"); await fs.symlink(f.projectRoot, alias, process.platform === "win32" ? "junction" : "dir");
  const read = (await loadTools().createRestrictedTools(options)).find(x => x.name === "mh_read_file");
  await assert.rejects(read.execute("read-alias", { path: path.join(alias, "report.txt") }), { code: "PI_WRITE_RECOVERY_REQUIRED" });
  if (process.platform === "win32") await assert.rejects(read.execute("read-case", { path: path.join(f.projectRoot, "REPORT.TXT") }), { code: "PI_WRITE_RECOVERY_REQUIRED" });
});

test("recoverable-write limits reject an oversized original before reading any of its bytes", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "large.txt"), handle = await fs.open(target, "w");
  await handle.truncate(16 * 1024 * 1024 + 1); await handle.close();
  let reads = 0;
  const fakeFs = { ...fs, async open(file, ...args) {
    const handle = await fs.open(file, ...args);
    if (file !== target) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "read") return () => { reads++; throw Error("NO_OVERSIZED_READ"); };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, executionMode: "project", approve: async () => {} });
  await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write", { path: "large.txt", content: "small" }), { code: "PI_WRITE_BACKUP_LIMIT" });
  assert.equal(reads, 0); assert.equal((await fs.stat(target)).size, 16 * 1024 * 1024 + 1);
});

test("a policy revision change during durable backup leaves the original untouched", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"); await fs.writeFile(target, "ORIGINAL");
  let revision = 0;
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (!String(file).endsWith(".bin")) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "sync") return async () => { await object.sync(); revision++; };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, getPolicy: () => ({ mode: "project", revision }), approve: async () => {} });
  await assert.rejects(tools.find(x => x.name === "mh_write_file").execute("write", { path: "report.txt", content: "NEW" }), { code: "PI_PERMISSION_CHANGED" });
  assert.equal(await fs.readFile(target, "utf8"), "ORIGINAL"); assert.deepEqual(await fs.readdir(path.join(f.sessionRoot, "tool-write-backups")), []);
});

test("a project read cannot publish mixed bytes when the file changes during its actual read", async t => {
  const f = await fixture(t), target = path.join(f.projectRoot, "report.txt"); await fs.writeFile(target, "ORIGINAL_CONTENT");
  let changed = false;
  const fakeFs = { ...fs, async open(file, flags, mode) {
    const handle = await fs.open(file, flags, mode);
    if (file !== target) return handle;
    return new Proxy(handle, { get(object, key) {
      if (key === "read") return async (...args) => {
        const value = await object.read(...args);
        if (!changed) { changed = true; await fs.writeFile(target, "COMPLETELY_DIFFERENT_CONTENT"); }
        return value;
      };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const tools = await loadTools({ "node:fs/promises": fakeFs }).createRestrictedTools({ ...f, getPolicy: () => ({ mode: "project", revision: 0 }), approve: async () => {} });
  await assert.rejects(tools.find(x => x.name === "mh_read_file").execute("read", { path: "report.txt" }), { code: "PI_TOOL_POLICY" });
  assert.equal(tools.find(x => x.name === "mh_write_file").executionMode, "sequential");
  assert.equal(tools.find(x => x.name === "mh_run_command").executionMode, "sequential");
});

function fakeCommandRuntime(outputOverrides = {}) {
  const { EventEmitter } = require("node:events"), { PassThrough } = require("node:stream");
  const spawned = [], states = [], timers = new Map(); let serial = 0, now = 0;
  const timeout = (fn, delay) => { const id = ++serial; timers.set(id, { fn, at: now + delay }); return id; };
  const tick = async delay => {
    now += delay;
    for (;;) { const due = [...timers].find(([, item]) => item.at <= now); if (!due) break; timers.delete(due[0]); due[1].fn(); await Promise.resolve(); }
    await new Promise(resolve => setImmediate(resolve));
  };
  const spawn = command => {
    const child = new EventEmitter(); child.pid = 10000 + spawned.length; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kills = 0;
    child.kill = () => { child.kills++; return true; }; child.command = command; spawned.push(child); return child;
  };
  const module = loadTools({ "node:child_process": { spawn }, __process: { platform: "win32", env: {} }, __setTimeout: timeout, __clearTimeout: id => timers.delete(id) });
  const controller = new AbortController(), output = { async write(chunk, offset, length) { return { bytesWritten: length }; }, ...outputOverrides };
  const pending = module.__runCommand("SYNTHETIC_COMMAND", "SYNTHETIC_CWD", 60000, controller.signal, output, "SYNTHETIC_LOG", {
    identity: { nativeSessionId: "native-a", taskId: "task-a", turnId: "turn-a", toolCallId: "command-a" }, onCommandState: state => states.push(state),
  });
  // Convert rejection immediately so the test never creates unhandled promises.
  const outcome = pending.then(value => ({ value }), error => ({ error }));
  return { spawned, states, controller, tick, outcome };
}

for (const scenario of ["nonzero", "timeout", "nonzero-root-exit"]) {
  test(`Windows stop has a bounded unknown receipt for taskkill ${scenario} without claiming the process tree ended`, async () => {
    const f = fakeCommandRuntime();
    f.controller.abort(Object.assign(Error("SYNTHETIC_CANCEL"), { code: "ABORT_ERR" }));
    if (scenario !== "timeout") f.spawned[1].emit("close", 1);
    if (scenario === "nonzero-root-exit") f.spawned[0].emit("close", 0);
    await f.tick(1000);
    const settled = await Promise.race([f.outcome, new Promise(resolve => setTimeout(() => resolve(null), 30))]);
    assert.ok(settled, "stop must settle within the bounded cleanup deadline");
    assert.equal(settled.error?.code, "PI_COMMAND_STOP_UNCONFIRMED");
    const state = f.states.at(-1); assert.equal(state.phase, "unconfirmed"); assert.equal(state.executionEnded, false); assert.equal(state.cleanupVerified, false);
    assert.equal(f.states.some(state => state.phase === "closed" && state.cleanupVerified), false);
  });
}

test("Windows taskkill success and actual root close jointly confirm cleanup", async () => {
  const f = fakeCommandRuntime(); f.controller.abort(Object.assign(Error("SYNTHETIC_CANCEL"), { code: "ABORT_ERR" }));
  f.spawned[1].emit("close", 0); f.spawned[0].emit("close", 0); await f.tick(0);
  const settled = await f.outcome;
  assert.equal(settled.error?.code, "ABORT_ERR");
  assert.equal(f.states.at(-1).phase, "closed"); assert.equal(f.states.at(-1).executionEnded, true); assert.equal(f.states.at(-1).cleanupVerified, true);
});

test("a failed output write can confirm a successful kill without waiting on its own stop promise", async () => {
  const f = fakeCommandRuntime({ async write() { throw Object.assign(Error("SYNTHETIC_OUTPUT_FULL"), { code: "ENOSPC" }); } });
  f.spawned[0].stdout.write(Buffer.from("output")); await f.tick(0);
  assert.equal(f.spawned.length, 2);
  f.spawned[1].emit("close", 0); f.spawned[0].emit("close", 0); await f.tick(0);
  const outcome = await Promise.race([f.outcome, new Promise(resolve => setTimeout(() => resolve(null), 30))]);
  assert.ok(outcome); assert.equal(outcome.error.code, "ENOSPC");
  assert.equal(f.states.at(-1).phase, "closed"); assert.equal(f.states.at(-1).cleanupVerified, true);
});

test("pending output IO cannot defeat the bounded stop receipt and late completion reports the actual terminal", async () => {
  let release;
  const f = fakeCommandRuntime({ write(chunk, offset, length) { return new Promise(resolve => { release = () => resolve({ bytesWritten: length }); }); } });
  f.spawned[0].stdout.write(Buffer.from("output")); await f.tick(0);
  f.controller.abort(Object.assign(Error("SYNTHETIC_CANCEL"), { code: "ABORT_ERR" }));
  f.spawned[1].emit("close", 0); f.spawned[0].emit("close", 0); await f.tick(1000);
  const outcome = await f.outcome; assert.equal(outcome.error.code, "PI_COMMAND_STOP_UNCONFIRMED");
  assert.equal(f.states.at(-1).phase, "unconfirmed");
  const completion = f.states.at(-1).completion; release();
  const terminal = await completion;
  assert.equal(terminal.phase, "closed"); assert.equal(terminal.executionEnded, true); assert.equal(terminal.cleanupVerified, true);
});

test("a retry only clears an unknown tree after a new successful tree kill and root close", async () => {
  const f = fakeCommandRuntime();
  f.controller.abort(Object.assign(Error("SYNTHETIC_CANCEL"), { code: "ABORT_ERR" }));
  f.spawned[1].emit("close", 1); await f.tick(0);
  assert.equal((await f.outcome).error.code, "PI_COMMAND_STOP_UNCONFIRMED");
  const retried = f.states.at(-1).stop();
  f.spawned[2].emit("close", 0); f.spawned[0].emit("close", 0); await f.tick(0);
  assert.equal((await retried).phase, "closed");
});
