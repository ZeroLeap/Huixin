"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), syncFs = require("node:fs"), os = require("node:os"), path = require("node:path"), vm = require("node:vm");
const { EventEmitter } = require("node:events"), { PassThrough } = require("node:stream");

function loadTools(overrides = {}) {
  const filename = path.resolve(__dirname, "../adapters/pi-tools.js"), module = { exports: {} };
  vm.runInNewContext("(function(require,module,exports){" + syncFs.readFileSync(filename, "utf8") + "\n})", {
    Buffer, process, Date: overrides.Date || Date, setTimeout: overrides.setTimeout || setTimeout, clearTimeout: overrides.clearTimeout || clearTimeout, AbortController,
  }, { filename })(name => name in overrides ? overrides[name] : require(name), module, module.exports);
  return module.exports;
}
async function fixture(t, extra = {}, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-pi-progress-batch-")), projectRoot = path.join(dir, "project"), sessionRoot = path.join(dir, "sessions");
  await fs.mkdir(projectRoot); await fs.mkdir(sessionRoot);
  t.after(async () => { assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-pi-progress-batch-/); await fs.rm(dir, { recursive: true, force: true }); });
  const tools = await loadTools(overrides).createRestrictedTools({ projectRoot, sessionRoot, ownerSessionId: "native-fixture", getExecutionContext: () => ({ taskId: "task-fixture", turnId: "turn-fixture" }),
    executionMode: "full", ...extra });
  const tool = name => { const found = tools.find(tool => tool.name === name); assert.ok(found, `${name} must be registered as a real executable tool`); return found; };
  return { dir, projectRoot, sessionRoot, tools, tool };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
async function until(fn) { const end = Date.now() + 3000; while (!fn() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 1)); assert.ok(fn(), "owned fixture reached its barrier"); }
function commandRuntime() {
  let now = 0, serial = 0; const timers = new Map(), children = [];
  const set = (fn, delay) => { const id = ++serial; timers.set(id, { fn, due: now + delay }); return id; };
  class ClockDate extends Date { static now() { return now; } }
  const spawn = command => { const child = new EventEmitter(); child.command = command; child.pid = 10000 + children.length;
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.outputBytes = 0;
    child.stdout.on("data", chunk => { child.outputBytes += chunk.length; }); child.stderr.on("data", chunk => { child.outputBytes += chunk.length; });
    child.kill = () => true; children.push(child); return child; };
  return { children, overrides: { "node:child_process": { spawn }, Date: ClockDate, setTimeout: set, clearTimeout: id => timers.delete(id) },
    async tick(ms) { now += ms; for (;;) { const due = [...timers].filter(([, timer]) => timer.due <= now).sort((a, b) => a[1].due - b[1].due)[0]; if (!due) break; timers.delete(due[0]); due[1].fn(); await flush(); } await flush(); } };
}

test("command output produces bounded real progress while still running, stays silent without changes, and flushes the terminal tail", async t => {
  const runtime = commandRuntime(), f = await fixture(t, {}, runtime.overrides), updates = [];
  const pending = f.tool("mh_run_command").execute("progress", { command: "SYNTHETIC_COMMAND" }, undefined, update => updates.push(update));
  const outcome = pending.then(value => ({ value }), error => ({ error }));
  await until(() => runtime.children.length === 1);
  t.after(async () => { runtime.children[0].emit("close", 0); await outcome; });
  runtime.children[0].stdout.write(Buffer.from("FIRST_REAL_OUTPUT\n")); await runtime.tick(250);
  assert.equal(updates.length, 1, "actual stdout must reach onUpdate before process close");
  assert.match(updates[0].content[0].text, /FIRST_REAL_OUTPUT/); assert.equal(updates[0].details.executionEnded, false);
  assert.equal(updates[0].details.phase, "running"); assert.equal("exitCode" in updates[0].details, false);
  await runtime.tick(1000); assert.equal(updates.length, 1, "no timer-generated empty progress");
  runtime.children[0].stderr.write(Buffer.from("真实尾部🌟".repeat(5000))); await runtime.tick(0);
  assert.equal(updates.length, 2); assert.ok(Buffer.byteLength(updates[1].content[0].text) <= 16384);
  assert.doesNotMatch(updates[1].content[0].text, /\ufffd/);
  const beforeTail = runtime.children[0].outputBytes;
  runtime.children[0].stdout.write(Buffer.from("LAST_REAL_TAIL")); await until(() => runtime.children[0].outputBytes === beforeTail + Buffer.byteLength("LAST_REAL_TAIL")); await runtime.tick(249);
  assert.equal(updates.length, 2, "bursts remain throttled");
  runtime.children[0].emit("close", 7);
  const final = await outcome; assert.equal(final.error, undefined); assert.equal(final.value.details.exitCode, 7); assert.equal(final.value.isError, true);
  assert.equal(updates.length, 3); assert.match(updates.at(-1).content[0].text, /LAST_REAL_TAIL/);
  assert.equal(runtime.children.length, 1, "progress never replays a command");
});

test("a silent command never invents progress and an update callback failure does not replay its execution", async t => {
  const runtime = commandRuntime(), f = await fixture(t, {}, runtime.overrides);
  let calls = 0;
  const pending = f.tool("mh_run_command").execute("silent", { command: "SYNTHETIC_COMMAND" }, undefined, () => { calls++; throw Error("SYNTHETIC_OBSERVER_FAILURE"); });
  const outcome = pending.then(value => ({ value }), error => ({ error })); await until(() => runtime.children.length === 1);
  t.after(async () => { runtime.children[0].emit("close", 0); await outcome; });
  await runtime.tick(1000); assert.equal(calls, 0);
  runtime.children[0].stdout.write(Buffer.from("ONE_REAL_CHUNK")); await runtime.tick(250);
  runtime.children[0].emit("close", 0); const final = await outcome;
  assert.equal(calls, 1); assert.equal(runtime.children.length, 1); assert.equal(final.error, undefined);
  assert.equal(final.value.details.progressDeliveryFailed, true); assert.equal(final.value.details.exitCode, 0);
});

test("progress snapshots do not invent a replacement character for a UTF-8 character split across output chunks", async t => {
  const runtime = commandRuntime(), f = await fixture(t, {}, runtime.overrides), updates = [];
  const outcome = f.tool("mh_run_command").execute("split-unicode", { command: "SYNTHETIC_COMMAND" }, undefined, update => updates.push(update)).then(value => ({ value }), error => ({ error }));
  await until(() => runtime.children.length === 1);
  t.after(async () => { runtime.children[0].emit("close", 0); await outcome; });
  const bytes = Buffer.from("🌟"); runtime.children[0].stdout.write(bytes.subarray(0, 2)); await runtime.tick(250);
  assert.equal(updates.length, 1); assert.doesNotMatch(updates[0].content[0].text, /\ufffd/);
  runtime.children[0].stdout.write(bytes.subarray(2)); await until(() => runtime.children[0].outputBytes === 4); await runtime.tick(250);
  assert.equal(updates.length, 2); assert.match(updates[1].content[0].text, /🌟/); assert.doesNotMatch(updates[1].content[0].text, /\ufffd/);
  runtime.children[0].emit("close", 0); assert.equal((await outcome).value.details.exitCode, 0);
});

test("a slow progress observer stays bounded and cannot hold command cleanup or its final receipt", async t => {
  const runtime = commandRuntime(), f = await fixture(t, {}, runtime.overrides); let callbacks = 0;
  const outcome = f.tool("mh_run_command").execute("slow-observer", { command: "SYNTHETIC_COMMAND" }, undefined, () => { callbacks++; return new Promise(() => {}); }).then(value => ({ value }), error => ({ error }));
  await until(() => runtime.children.length === 1);
  t.after(async () => { runtime.children[0].emit("close", 0); await outcome; });
  runtime.children[0].stdout.write(Buffer.from("FIRST")); await until(() => runtime.children[0].outputBytes === 5); await runtime.tick(250);
  for (let n = 0; n < 5; n++) { runtime.children[0].stdout.write(Buffer.from(`NEXT_${n}`)); await runtime.tick(250); }
  await until(() => runtime.children[0].outputBytes === 35);
  assert.equal(callbacks, 1);
  runtime.children[0].emit("close", 0); const final = await outcome;
  assert.equal(callbacks, 2, "only one forced final snapshot may overlap the waiting observer");
  assert.equal(final.error, undefined); assert.equal(final.value.details.progressDeliveryPending, true); assert.equal(final.value.details.exitCode, 0);
});

test("batch validates all request shapes before any read and keeps failure and pagination facts per item", async t => {
  let reads = 0;
  const fakeFs = { ...fs, async open(file, ...args) { if (String(file).includes("project")) reads++; return fs.open(file, ...args); } };
  const f = await fixture(t, { executionMode: "read-only" }, { "node:fs/promises": fakeFs });
  await fs.writeFile(path.join(f.projectRoot, "normal.txt"), "FIRST\nSECOND_BODY\nTHIRD\n");
  await fs.writeFile(path.join(f.projectRoot, ".env"), "PRIVATE_NEVER_RETURNED");
  const batch = f.tool("mh_read_files");
  for (const params of [{ files: [] }, { files: Array.from({ length: 5 }, () => ({ path: "normal.txt" })) },
    { files: [{ path: "normal.txt" }, { path: "normal.txt", extra: true }] }, { files: [{ path: "normal.txt" }], extra: true },
    { files: [{ path: "normal.txt" }, { path: "normal.txt", offset: 0 }] }, { files: [{ path: "normal.txt" }, { path: "normal.txt", limit: "2" }] },
    { files: [{ path: "normal.txt" }, { path: "normal.txt", offset: null }] }]) {
    await assert.rejects(batch.execute("invalid", params), { code: "PI_TOOL_POLICY" });
  }
  assert.equal(reads, 0);
  const result = await batch.execute("batch", { files: [{ path: "normal.txt", offset: 2, limit: 1 }, { path: "missing.txt" }, { path: ".env" }] });
  assert.equal(result.isError, true); assert.equal(result.details.requested, 3); assert.equal(result.details.completed, 1); assert.equal(result.details.failed, 2);
  assert.deepEqual(Array.from(result.details.items, item => item.status), ["completed", "failed", "failed"]);
  assert.equal(result.details.items[0].page.nextOffset, 3); assert.equal(result.details.items[0].page.nextColumn, 1);
  assert.match(result.content[result.details.items[0].contentIndex].text, /SECOND_BODY/);
  assert.equal(result.details.items[1].error.code, "ENOENT"); assert.equal(result.details.items[2].error.code, "PI_TOOL_POLICY");
  assert.doesNotMatch(JSON.stringify(result.details), /SECOND_BODY/); assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NEVER_RETURNED/);
});

test("independent batch reads run at most two at once and return in requested order without caching duplicate paths", async t => {
  const gates = new Map(), opened = [], pending = new Set(); let active = 0, maxActive = 0;
  const fakeFs = { ...fs, async open(file, ...args) {
    const handle = await fs.open(file, ...args); if (!/item-\d\.txt$/.test(String(file))) return handle;
    opened.push(path.basename(file)); active++; maxActive = Math.max(maxActive, active);
    return new Proxy(handle, { get(object, key) {
      if (key === "read") return async (...readArgs) => {
        if (!pending.has(file)) { pending.add(file); await new Promise(resolve => gates.set(path.basename(file), resolve)); }
        return object.read(...readArgs);
      };
      if (key === "close") return async () => { active--; return object.close(); };
      const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
    } });
  } };
  const f = await fixture(t, { executionMode: "read-only" }, { "node:fs/promises": fakeFs });
  for (let i = 0; i < 4; i++) await fs.writeFile(path.join(f.projectRoot, `item-${i}.txt`), `BODY_${i}`);
  const pendingBatch = f.tool("mh_read_files").execute("batch", { files: Array.from({ length: 4 }, (_, i) => ({ path: `item-${i}.txt` })) });
  t.after(async () => { for (const resolve of gates.values()) resolve(); await pendingBatch; });
  await until(() => gates.size === 2); assert.equal(opened.length, 2);
  gates.get("item-1.txt")(); await until(() => gates.has("item-2.txt")); assert.equal(maxActive, 2);
  gates.get("item-2.txt")(); await until(() => gates.has("item-3.txt")); gates.get("item-3.txt")(); gates.get("item-0.txt")();
  const result = await pendingBatch;
  assert.equal(result.isError, false); assert.deepEqual(Array.from(result.details.items, item => item.path), ["item-0.txt", "item-1.txt", "item-2.txt", "item-3.txt"]);
  assert.equal(maxActive, 2);
  const before = opened.length;
  await fs.writeFile(path.join(f.projectRoot, "item-0.txt"), "UPDATED_BODY");
  const duplicate = await f.tool("mh_read_files").execute("again", { files: [{ path: "item-0.txt" }, { path: "item-0.txt" }] });
  assert.equal(opened.length - before, 2); assert.match(duplicate.content[0].text, /UPDATED_BODY/); assert.match(duplicate.content[1].text, /UPDATED_BODY/);
});

for (const stop of ["cancel", "permission"]) {
  test(`batch ${stop} stops later reads without disguising unstarted items as success`, async t => {
    let revision = 0, opened = 0; const releases = [];
    const fakeFs = { ...fs, async open(file, ...args) {
      const handle = await fs.open(file, ...args); if (!/item-\d\.txt$/.test(String(file))) return handle; opened++;
      return new Proxy(handle, { get(object, key) {
        if (key === "read") return async (...readArgs) => { await new Promise(resolve => releases.push(resolve)); return object.read(...readArgs); };
        const value = object[key]; return typeof value === "function" ? value.bind(object) : value;
      } });
    } };
    const f = await fixture(t, { getPolicy: () => ({ mode: "read-only", revision }) }, { "node:fs/promises": fakeFs }), controller = new AbortController();
    for (let i = 0; i < 4; i++) await fs.writeFile(path.join(f.projectRoot, `item-${i}.txt`), `BODY_${i}`);
    const pending = f.tool("mh_read_files").execute("batch", { files: Array.from({ length: 4 }, (_, i) => ({ path: `item-${i}.txt` })) }, controller.signal);
    t.after(async () => { for (const release of releases) release(); await pending; });
    await until(() => releases.length === 2); if (stop === "cancel") controller.abort(); else revision++;
    for (const release of releases) release(); const result = await pending;
    assert.equal(opened, 2); assert.equal(result.isError, true); assert.equal(result.details.notStarted, 2);
    assert.deepEqual(Array.from(result.details.items.slice(2), item => item.status), ["not_started", "not_started"]);
  });
}

test("batch preserves hardlink rejection and the four-page UTF-8 response budget", async t => {
  const f = await fixture(t, { executionMode: "read-only" });
  const outside = path.join(f.dir, "outside.txt"); await fs.writeFile(outside, "OUTSIDE_NEVER_READ"); await fs.link(outside, path.join(f.projectRoot, "hard.txt"));
  const failed = await f.tool("mh_read_files").execute("hard", { files: [{ path: "hard.txt" }] });
  assert.equal(failed.isError, true); assert.equal(failed.details.items[0].error.code, "PI_TOOL_POLICY"); assert.doesNotMatch(JSON.stringify(failed), /OUTSIDE_NEVER_READ/);
  const text = "你好🌟".repeat(10000);
  for (let i = 0; i < 4; i++) await fs.writeFile(path.join(f.projectRoot, `large-${i}.txt`), text);
  const read = await f.tool("mh_read_files").execute("large", { files: Array.from({ length: 4 }, (_, i) => ({ path: `large-${i}.txt` })) });
  assert.equal(read.isError, false); assert.equal(read.content.length, 4);
  assert.ok(read.content.reduce((sum, block) => sum + Buffer.byteLength(block.text), 0) <= 4 * 32768 + 4096);
  for (const part of read.content) { assert.ok(Buffer.byteLength(part.text) <= 32768 + 1024); assert.doesNotMatch(part.text, /\ufffd/); }
  assert.ok(read.details.items.every(item => item.page.nextColumn > 1));
});

test("unknown command stop keeps the protection contract and suppresses progress after its failed tool receipt", async t => {
  const runtime = commandRuntime(), states = [], f = await fixture(t, { onCommandState: state => states.push(state) }, runtime.overrides), updates = [], controller = new AbortController();
  const outcome = f.tool("mh_run_command").execute("stop-progress", { command: "SYNTHETIC_COMMAND" }, controller.signal, update => updates.push(update)).then(value => ({ value }), error => ({ error }));
  await until(() => runtime.children.length === 1);
  try {
    runtime.children[0].stdout.write(Buffer.from("ACTUAL_BEFORE_STOP")); await runtime.tick(250);
    controller.abort(); runtime.children[1].emit("close", 1); await runtime.tick(0);
    assert.equal((await outcome).error.code, "PI_COMMAND_STOP_UNCONFIRMED"); assert.equal(states.at(-1).cleanupVerified, false);
    const count = updates.length; runtime.children[0].stdout.write(Buffer.from("ACTUAL_AFTER_UNKNOWN")); await runtime.tick(1000);
    assert.equal(updates.length, count, "a returned tool failure cannot be repainted by late progress");
    assert.equal(runtime.children.filter(child => child.command !== "taskkill.exe").length, 1);
  } finally {
    const stopping = states.at(-1).stop(); runtime.children.at(-1).emit("close", 0); runtime.children[0].emit("close", 0);
    await runtime.tick(0); await stopping;
  }
});

test("an owned Node command reaches onUpdate before the host permits it to finish", async t => {
  const f = await fixture(t), release = path.join(f.projectRoot, "release.signal"), updates = [];
  let ready, timer;
  const observed = new Promise(resolve => { ready = () => resolve(true); timer = setTimeout(() => resolve(false), 10000); });
  const source = "process.stdout.write('OWNED_READY_OUTPUT');const fs=require('fs');const t=setInterval(()=>{if(fs.existsSync('release.signal')){clearInterval(t);process.stdout.write('OWNED_FINAL_TAIL')}},20);setTimeout(()=>{clearInterval(t);process.exit(11)},12000).unref()";
  // The only real command in this file is this test's self-contained Node helper.
  const pending = f.tool("mh_run_command").execute("owned-real-progress", { command: `"${process.execPath}" -e "${source}"`, timeoutMs: 15000 }, undefined, update => {
    updates.push(update); if (update.content[0].text.includes("OWNED_READY_OUTPUT")) ready();
  }).then(value => ({ value }), error => ({ error }));
  let seen, result;
  try { seen = await observed; }
  finally { clearTimeout(timer); await fs.writeFile(release, "continue"); result = await pending; }
  assert.equal(seen, true, "real output must be observable while the owned command is waiting"); assert.equal(result.error, undefined); assert.equal(result.value.details.exitCode, 0);
  assert.ok(updates.every(update => update.details.executionEnded === false));
  assert.match(result.value.content[0].text, /OWNED_FINAL_TAIL/);
});
