"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const path = require("path");
const { tmpDir, waitUntil: rawWaitUntil } = require("./helpers");
const waitUntil = (fn, ms = 5000) => rawWaitUntil(fn, ms);
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createStore } = require("../lib/store");
const {
  createOsScheduler,
  buildTaskXml,
  parseCsvTasks,
  taskNameFor,
  taskPrefixFor,
  dataDirHash,
} = require("../lib/os-scheduler");
const { runHeadless, parseArgs } = require("../run-schedule");

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (y, mo, d, h, mi, s) => new Date(y, mo - 1, d, h, mi, s || 0).getTime();
const iso = (ms) => new Date(ms).toISOString();
const MONDAY_8AM = at(2026, 10, 12, 8, 0);

const createdRelays = [];
after(async () => {
  while (createdRelays.length) {
    const r = createdRelays.pop();
    try { await r.close(); } catch (_) {}
  }
});

function mockAdapter() {
  return {
    turns: [],
    async start() {},
    async initialize() {},
    async close() {},
    async threadStart() { return { thread: { id: "thr_os" } }; },
    async threadResume() {},
    async runTurn(p) {
      this.turns.push(p);
      return { status: "completed", completed: { status: "completed" }, text: `done-${this.turns.length}`, turnId: `u${this.turns.length}` };
    },
    async turnInterrupt() {},
  };
}

function setup(options) {
  const o = options || {};
  const dataDir = o.dataDir || tmpDir("os-sched");
  const adapter = o.adapter || mockAdapter();
  const clock = o.clock || { now: MONDAY_8AM };
  const relay = createRelay({
    dataDir,
    noModelCalls: Boolean(o.noModelCalls),
    createCodex: () => adapter,
    createGrok: () => adapter,
    resolveEngines: () => [
      { id: "codex", name: "Codex", found: true, versionText: "test" },
      { id: "grok", name: "Grok", found: true, versionText: "test" },
    ],
    schedules: { now: () => clock.now, timer: false, ...(o.schedules || {}) },
  });
  createdRelays.push(relay);
  const project = path.join(dataDir, "proj");
  fs.mkdirSync(project, { recursive: true });
  return { dataDir, adapter, relay, project, clock };
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: `127.0.0.1:${port}`, Connection: "close" };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }
    const req = http.request({ hostname: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

test("os-scheduler isolates task names per dataDir and generates valid Windows XML for all schedule kinds", () => {
  const dirA = tmpDir("os-xml-a");
  const dirB = tmpDir("os-xml-b");
  assert.notEqual(taskPrefixFor(dirA), taskPrefixFor(dirB), "distinct dataDirs produce distinct task prefixes");
  assert.equal(taskNameFor(dirA, "sch_123"), `\\Huixin-Schedules\\huixin_${dataDirHash(dirA)}_sch_123`);

  const base = {
    dataDir: dirA,
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    runnerPath: "D:\\Fixture\\彗心\\app\\run-schedule.js",
    vbsPath: path.join(dirA, "huixin-schedule-runner.vbs"),
    nowMs: MONDAY_8AM,
  };

  const xmlDaily = buildTaskXml({
    ...base,
    rec: { id: "sch_d", name: "每日巡检 & <测试>", schedule: { kind: "daily", time: "09:30" }, catchUp: true },
  });
  assert.match(xmlDaily, /<ScheduleByDay>\r\n\s*<DaysInterval>1<\/DaysInterval>/);
  assert.match(xmlDaily, /<StartWhenAvailable>true<\/StartWhenAvailable>/);
  assert.match(xmlDaily, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xmlDaily, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xmlDaily, /<Author>Huixin<\/Author>/);
  assert.match(xmlDaily, /<Command>wscript\.exe<\/Command>/);
  assert.match(xmlDaily, /每日巡检 &amp; &lt;测试&gt;/);
  assert.match(xmlDaily, /--schedule-id &quot;sch_d&quot; --data-dir/);

  const xmlWeekdays = buildTaskXml({
    ...base,
    rec: { id: "sch_wd", name: "工作日", schedule: { kind: "weekdays", time: "08:45" }, catchUp: false },
  });
  assert.match(xmlWeekdays, /<Monday \/>/);
  assert.match(xmlWeekdays, /<Friday \/>/);
  assert.doesNotMatch(xmlWeekdays, /<Sunday \/>/);
  assert.match(xmlWeekdays, /<StartWhenAvailable>false<\/StartWhenAvailable>/);

  const xmlWeekly = buildTaskXml({
    ...base,
    rec: { id: "sch_w", name: "每周", schedule: { kind: "weekly", time: "21:15", days: [0, 3, 6] }, catchUp: true },
  });
  assert.match(xmlWeekly, /<Sunday \/>/);
  assert.match(xmlWeekly, /<Wednesday \/>/);
  assert.match(xmlWeekly, /<Saturday \/>/);
  assert.doesNotMatch(xmlWeekly, /<Monday \/>/);

  const xmlInterval = buildTaskXml({
    ...base,
    rec: { id: "sch_i", name: "每半小时", schedule: { kind: "interval", everyMinutes: 30 }, nextRunAt: iso(MONDAY_8AM + 30 * MIN) },
  });
  assert.match(xmlInterval, /<TimeTrigger>/);
  assert.match(xmlInterval, /<Interval>PT30M<\/Interval>/);
});

test("os-scheduler parses schtasks CSV output and performs mocked syncAll + uninstallAll without touching real OS", () => {
  const dir = tmpDir("os-mock");
  const prefix = taskPrefixFor(dir);
  const fakeTasks = new Map([
    [`${prefix}sch_stale`, { next: "2026-10-13 09:00:00", status: "Ready" }],
    ["\\MH-Schedules\\mh_deadbeef_other", { next: "2026-10-13 09:00:00", status: "Ready" }],
  ]);
  const calls = [];
  const exec = (file, args) => {
    calls.push({ file, args });
    if (args[0] === "/Query") {
      return Array.from(fakeTasks.entries())
        .map(([k, v]) => `"${k}","${v.next}","${v.status}"`)
        .join("\r\n");
    }
    if (args[0] === "/Create") {
      const tn = args[args.indexOf("/TN") + 1];
      const xmlFile = args[args.indexOf("/XML") + 1];
      const buf = fs.readFileSync(xmlFile);
      assert.equal(buf[0], 0xff, "XML file starts with UTF-16LE BOM");
      assert.equal(buf[1], 0xfe, "XML file starts with UTF-16LE BOM");
      fakeTasks.set(tn, { next: "2026-10-13 09:00:00", status: "Ready" });
      return "SUCCESS";
    }
    if (args[0] === "/Delete") {
      const tn = args[args.indexOf("/TN") + 1];
      fakeTasks.delete(tn);
      return "SUCCESS";
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };

  const sched = createOsScheduler({ dataDir: dir, platform: "win32", exec });
  const parsed = parseCsvTasks(`"${prefix}sch_a","2026/10/13 09:00:00","Ready"\r\n"\\Other\\x","N/A","Disabled"`, prefix);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].scheduleId, "sch_a");

  const res = sched.syncAll([
    { id: "sch_live", name: "巡检", enabled: true, catchUp: true, schedule: { kind: "daily", time: "09:00" } },
    { id: "sch_off", name: "停用", enabled: false, schedule: { kind: "daily", time: "10:00" } },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.synced, 1);
  assert.equal(res.removedCount, 1, "removes stale task for this dataDir");
  assert.ok(fakeTasks.has(`${prefix}sch_live`), "enabled schedule registered");
  assert.ok(!fakeTasks.has(`${prefix}sch_stale`), "stale schedule removed");
  assert.ok(!fakeTasks.has(`${prefix}sch_off`), "disabled schedule not registered");
  assert.ok(fakeTasks.has("\\MH-Schedules\\mh_deadbeef_other"), "other dataDir tasks left untouched");
  assert.ok(fs.existsSync(path.join(dir, "huixin-schedule-runner.vbs")), "silent VBS launcher written");

  const un = sched.uninstallAll();
  assert.equal(un.ok, true);
  assert.equal(un.removedCount, 1);
  assert.ok(!fakeTasks.has(`${prefix}sch_live`));
  assert.ok(fakeTasks.has("\\MH-Schedules\\mh_deadbeef_other"));
});

function migrationFixture() {
  const dir = tmpDir("os-migration");
  const legacyPrefix = `\\MH-Schedules\\mh_${dataDirHash(dir)}_`;
  const rec = { id: "sch_live", enabled: true, schedule: { kind: "daily", time: "09:00" } };
  const oldName = legacyPrefix + rec.id;
  const newName = taskNameFor(dir, rec.id);
  const tasks = new Set([oldName]);
  const calls = [];
  const failures = new Set();
  const exec = (_file, args) => {
    const cmd = args[0];
    const name = args[2];
    calls.push(cmd);
    if (failures.has(cmd) || failures.has(name)) throw new Error("denied");
    if (cmd === "/Query") return Array.from(tasks, (n) => `"${n}","N/A","Ready"`).join("\r\n");
    if (cmd === "/Create") {
      tasks.add(name);
      if (failures.has("timeoutAfterCreate")) throw new Error("timed out");
    } else if (cmd === "/Delete") {
      tasks.delete(name);
      if (failures.has("timeoutAfterDelete")) throw new Error("timed out");
    } else throw new Error("unexpected schtasks command");
    return "OK";
  };
  const scheduler = createOsScheduler({ dataDir: dir, platform: "win32", exec });
  return { dir, rec, legacyPrefix, oldName, newName, tasks, calls, failures, scheduler };
}

test("legacy tasks migrate on sync only, with one inventory query and exact per-directory cleanup", () => {
  const { dir, rec, legacyPrefix, oldName, newName, tasks, calls, scheduler } = migrationFixture();
  const oldVbs = path.join(dir, "mh-schedule-runner.vbs");
  fs.writeFileSync(oldVbs, "legacy");
  const foreign = [legacyPrefix + "sch_bad\\sub", oldName + "!", oldName + " ", taskNameFor(dir + "-other", rec.id)];
  for (const name of foreign) tasks.add(name);
  assert.deepEqual(scheduler.listRegistered().map((t) => t.taskName), [oldName]);
  assert.deepEqual(calls, ["/Query"]);
  calls.length = 0;
  assert.equal(scheduler.syncAll([rec]).ok, true);
  assert.deepEqual(calls, ["/Query", "/Create", "/Delete"]);
  assert.deepEqual(tasks, new Set([...foreign, newName]));
  assert.equal(fs.readFileSync(oldVbs, "utf8"), "legacy");
  assert.equal(scheduler.syncOne(rec).ok, true);
  assert.deepEqual(tasks, new Set([...foreign, newName]));
  tasks.add(oldName);
  assert.equal(scheduler.syncOne({ ...rec, enabled: false }).ok, true);
  assert.equal(scheduler.removeOne(rec.id).missing, true);
  assert.deepEqual(tasks, new Set(foreign));
  tasks.add(oldName);
  tasks.add(newName);
  assert.equal(scheduler.uninstallAll().removedCount, 2);
  assert.deepEqual(tasks, new Set(foreign));
});

test("legacy cleanup fails safely on registration, inventory, and rollback errors, then converges on retry", () => {
  const { rec, oldName, newName, tasks, calls, failures, scheduler } = migrationFixture();
  failures.add("/Query");
  assert.equal(scheduler.syncAll([rec]).ok, false);
  assert.equal(scheduler.uninstallAll().ok, false);
  assert.equal(scheduler.syncOne(rec).ok, false);
  assert.equal(scheduler.removeOne(rec.id).ok, false);
  assert.ok(calls.every((c) => c === "/Query"));
  failures.clear();
  failures.add("/Create");
  assert.equal(scheduler.syncAll([rec]).ok, false);
  assert.deepEqual(tasks, new Set([oldName]));
  failures.clear();
  failures.add("timeoutAfterCreate");
  assert.match(scheduler.syncOne(rec).error, /已回退/);
  assert.deepEqual(tasks, new Set([oldName]));
  failures.clear();
  failures.add(oldName);
  assert.match(scheduler.syncOne(rec).error, /已回退/);
  assert.deepEqual(tasks, new Set([oldName]));
  assert.equal(scheduler.syncAll([{ ...rec, enabled: false }]).ok, false);
  failures.add("/Delete");
  assert.match(scheduler.syncOne(rec).error, /回退失败/);
  assert.deepEqual(tasks, new Set([oldName, newName]));
  failures.delete("/Delete");
  assert.match(scheduler.syncOne(rec).error, /新旧任务同时存在/);
  assert.deepEqual(tasks, new Set([oldName, newName]), "never roll back a pre-existing task");
  failures.clear();
  failures.add("timeoutAfterDelete");
  assert.equal(scheduler.syncAll([rec]).ok, true, "confirmed missing after timeout");
  assert.deepEqual(tasks, new Set([newName]));
});

test("invalid sync lists and ambiguous IDs never trigger cleanup", () => {
  const { rec, calls, scheduler } = migrationFixture();
  assert.equal(scheduler.syncAll(null).ok, false);
  assert.equal(scheduler.syncAll([rec, { ...rec, id: rec.id.toUpperCase() }]).ok, false);
  assert.equal(scheduler.removeOne("sch/live").ok, false);
  assert.deepEqual(calls, []);
});

test("unattended schedule defaults omitted executionMode to full (never read-only) while respecting explicit modes", async () => {
  const { relay, project, clock } = setup();
  const s = relay.createSchedule({
    name: "自主巡检",
    project,
    target: { type: "agent", engine: "codex" },
    prompt: "修复测试并提交总结",
    schedule: { kind: "daily", time: "09:00" },
  });
  clock.now = at(2026, 10, 12, 9, 0, 5);
  const [run] = relay.runDueSchedules();
  assert.ok(run.taskId);
  const task = relay.getTask(run.taskId);
  assert.equal(task.input.executionMode, "full", "omitted executionMode defaults to unattended full mode");
  assert.equal(relay.getSession(run.sessionId).executionMode, "full", "new schedule session inherits full mode");
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");

  relay.patchSettings({
    teams: [{
      id: "auto-team",
      name: "自主团队",
      steps: [
        { engine: "codex", role: "开发", instruction: "直接修。", executionMode: "full" },
        { engine: "codex", role: "复核", instruction: "只读检查。", executionMode: "read-only" },
      ],
    }],
  });
  const ts = relay.createSchedule({
    name: "团队巡检",
    project,
    target: { type: "team", teamId: "auto-team" },
    prompt: "巡检",
    schedule: { kind: "daily", time: "10:00" },
  });
  clock.now = at(2026, 10, 12, 10, 0, 2);
  const [trun] = relay.runDueSchedules();
  const wf = relay.getWorkflow(trun.workflowId);
  assert.equal(wf.steps[0].executionMode, "full");
  assert.equal(wf.steps[1].executionMode, "read-only", "explicit team step mode is preserved");
  await waitUntil(() => relay.getSchedule(ts.id).lastRun.status === "completed");
});

test("a stale Windows trigger cannot dispatch a disabled schedule on a live relay, and a manual run still works", async () => {
  const { relay, project, adapter } = setup();
  const rec = relay.createSchedule({
    project, target: { type: "agent", engine: "codex" }, prompt: "检查",
    schedule: { kind: "daily", time: "09:00" },
  });
  relay.patchSchedule(rec.id, { enabled: false });
  const automatic = relay.runSchedule(rec.id, { trigger: "schedule" });
  assert.equal(automatic.run.status, "skipped");
  assert.match(automatic.run.error, /停用/);
  assert.equal(automatic.run.taskId, null);
  assert.equal(automatic.schedule.nextRunAt, null);
  assert.equal(relay.listTasks({}).tasks.length, 0);
  assert.equal(adapter.turns.length, 0);
  const manual = relay.runSchedule(rec.id, { trigger: "manual" });
  assert.ok(manual.run.taskId);
  await waitUntil(() => relay.getSchedule(rec.id).lastRun.status === "completed");
  assert.equal(adapter.turns.length, 1);
});

test("90s schedule dedupe prevents OS scheduler + in-app timer double-firing while manual run still works", async () => {
  const { relay, project, clock } = setup();
  const s = relay.createSchedule({
    name: "日报",
    project,
    target: { type: "agent", engine: "codex" },
    prompt: "总结",
    schedule: { kind: "daily", time: "09:00" },
  });
  clock.now = at(2026, 10, 12, 9, 0, 0);
  const first = relay.runSchedule(s.id, { trigger: "schedule" });
  assert.equal(first.run.status, "running");
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");

  // 20 seconds later, second schedule trigger (e.g. in-app timer vs OS scheduler race) must dedupe
  clock.now = at(2026, 10, 12, 9, 0, 20);
  const dup = relay.runSchedule(s.id, { trigger: "schedule" });
  assert.equal(dup.run.status, "skipped");
  assert.match(dup.run.error, /去重/);

  // Manual trigger within 90s is NEVER deduped
  const manual = relay.runSchedule(s.id, { trigger: "manual" });
  assert.equal(manual.run.status, "running");
  await waitUntil(() => relay.getSchedule(s.id).lastRun.status === "completed");
});

test("catchUp=true catches up missed runs within 24h after restart or sleep, and skips beyond 24h", async () => {
  const first = setup();
  const s = first.relay.createSchedule({
    name: "补跑任务",
    project: first.project,
    target: { type: "agent", engine: "codex" },
    prompt: "补跑巡检",
    schedule: { kind: "daily", time: "09:00" },
    catchUp: true,
  });
  assert.equal(s.catchUp, true);
  await first.relay.close();

  // Restart 3 hours late (12:00) -> within 24h window, should catch up once!
  const clock2 = { now: at(2026, 10, 12, 12, 0) };
  const second = setup({ dataDir: first.dataDir, clock: clock2 });
  assert.equal(second.relay.getSchedule(s.id).nextRunAt, iso(at(2026, 10, 12, 9, 0)), "kept due on startup for catchUp");
  const fired = second.relay.runDueSchedules();
  assert.equal(fired.length, 1);
  assert.equal(fired[0].trigger, "schedule");
  assert.equal(second.relay.getSchedule(s.id).nextRunAt, iso(at(2026, 10, 13, 9, 0)));
  await waitUntil(() => second.relay.getSchedule(s.id).lastRun.status === "completed");

  // Sleep 30 hours past tomorrow's 09:00 -> exceeds 24h catchUp window, do not fire
  clock2.now = at(2026, 10, 13, 9, 0) + 30 * HOUR;
  assert.deepEqual(second.relay.runDueSchedules(), []);
});

test("HTTP system-status / system-sync / system-uninstall routes work and respect noModelCalls guard", async () => {
  const registered = new Map();
  let failCommand = "";
  const fakeExec = (file, args) => {
    if (args[0] === failCommand) throw new Error("denied");
    if (args[0] === "/Query") {
      return Array.from(registered.keys()).map((k) => `"${k}","2026-10-13 09:00:00","Ready"`).join("\r\n");
    }
    if (args[0] === "/Create") {
      registered.set(args[args.indexOf("/TN") + 1], true);
      return "OK";
    }
    if (args[0] === "/Delete") {
      registered.delete(args[args.indexOf("/TN") + 1]);
      return "OK";
    }
    return "";
  };

  const { relay, project } = setup({
    schedules: { osSync: true, os: { platform: "win32", exec: fakeExec } },
  });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const st0 = await request(port, "GET", "/api/schedules/system-status");
    assert.equal(st0.status, 200);
    assert.equal(st0.json.canSync, true);
    assert.equal(st0.json.enabled, false);

    const created = await request(port, "POST", "/api/schedules", {
      name: "系统托管测试",
      project,
      target: { type: "agent", engine: "codex" },
      prompt: "检查",
      schedule: { kind: "daily", time: "09:00" },
      catchUp: true,
    });
    assert.equal(created.status, 201);
    assert.equal(registered.size, 0, "not synced until user enables OS sync");

    const synced = await request(port, "POST", "/api/schedules/system-sync", {});
    assert.equal(synced.status, 200);
    assert.equal(synced.json.ok, true);
    assert.equal(synced.json.synced, 1);
    assert.equal(synced.json.status.enabled, true);
    assert.equal(synced.json.status.registeredCount, 1);

    // Subsequent create/delete auto-syncs because osScheduleSync is now true
    const created2 = await request(port, "POST", "/api/schedules", {
      name: "第二个任务",
      project,
      target: { type: "agent", engine: "codex" },
      prompt: "检查2",
      schedule: { kind: "weekdays", time: "10:00" },
    });
    assert.equal(created2.status, 201);
    assert.equal(registered.size, 2, "auto-synced on create");

    await request(port, "DELETE", `/api/schedules/${created2.json.id}`);
    assert.equal(registered.size, 1, "auto-removed on delete");

    failCommand = "/Query";
    const unknown = await request(port, "GET", "/api/schedules/system-status");
    assert.match(unknown.json.lastError, /无法查询/);
    failCommand = "/Delete";
    const failed = await request(port, "POST", "/api/schedules/system-uninstall", {});
    assert.equal(failed.json.ok, false);
    assert.match(failed.json.status.lastError, /denied/);
    assert.equal(failed.json.status.registeredCount, 1);
    failCommand = "";
    const un = await request(port, "POST", "/api/schedules/system-uninstall", {});
    assert.equal(un.status, 200);
    assert.equal(un.json.ok, true);
    assert.equal(un.json.status.lastError, "");
    assert.equal(un.json.status.enabled, false);
    assert.equal(registered.size, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Guard: noModelCalls refuses OS sync with 400
  const preview = setup({ noModelCalls: true });
  const previewServer = createAppServer({ relay: preview.relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => previewServer.listen(0, "127.0.0.1", resolve));
  const pPort = previewServer.address().port;
  try {
    const pStatus = await request(pPort, "GET", "/api/schedules/system-status");
    assert.equal(pStatus.json.noModelCalls, true);
    assert.equal(pStatus.json.canSync, false);
    const blocked = await request(pPort, "POST", "/api/schedules/system-sync", {});
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.ok, false);
    assert.equal(blocked.json.noModelCalls, true);
    assert.equal(blocked.json.status.enabled, false);
  } finally {
    await new Promise((resolve) => previewServer.close(resolve));
  }
});

test("run-schedule.js delegates to a live server via runtime-server.json when running", async () => {
  const { relay, dataDir, project } = setup({ noModelCalls: true });
  const s = relay.createSchedule({
    name: "直连测试",
    project,
    target: { type: "agent", engine: "codex" },
    prompt: "检查",
    schedule: { kind: "daily", time: "09:00" },
  });
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "..", "public"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  fs.writeFileSync(path.join(dataDir, "runtime-server.json"), JSON.stringify({ pid: process.pid, port, dataDir }));
  try {
    const args = parseArgs(["--schedule-id", s.id, "--data-dir", dataDir]);
    const res = await runHeadless(args);
    assert.equal(res.delegated, true);
    assert.equal(res.port, port);
    assert.equal(res.run.trigger, "schedule");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("run-schedule.js boots headless relay when server is closed and retries transient lock contention", async () => {
  const dir = tmpDir("os-headless");
  const project = path.join(dir, "proj");
  fs.mkdirSync(project, { recursive: true });
  const store = createStore(dir);
  store.state.schedules = {
    sch_hl: {
      id: "sch_hl",
      name: "关软件自动跑",
      project,
      target: { type: "agent", engine: "codex" },
      prompt: "离线执行巡检",
      schedule: { kind: "daily", time: "09:00" },
      sessionMode: "new",
      enabled: true,
      catchUp: true,
      nextRunAt: iso(MONDAY_8AM + HOUR),
      runs: [],
    },
  };
  store.save();
  store.close();

  const adapter = mockAdapter();
  let attempts = 0;
  const res = await runHeadless(
    { scheduleId: "sch_hl", dataDir: dir, piRuntimePath: null, timeoutMs: 10_000 },
    {
      skipLiveProbe: true,
      lockRetryMs: 20,
      lockWaitMs: 2000,
      createRelay: (opts) => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("busy"), { code: "STORE_ALREADY_OWNED" });
        }
        return createRelay({
          ...opts,
          createCodex: () => adapter,
          resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "test" }],
        });
      },
    }
  );
  assert.equal(attempts, 2, "retried after STORE_ALREADY_OWNED");
  assert.equal(res.headless, true);
  assert.equal(res.run.status, "completed");
  assert.equal(adapter.turns.length, 1);

  // Verify persisted result on disk and clean lock release
  const verify = createStore(dir);
  assert.equal(verify.state.schedules.sch_hl.lastRun.status, "completed");
  const taskId = verify.state.schedules.sch_hl.lastRun.taskId;
  assert.equal(verify.state.tasks[taskId].input.executionMode, "full");
  verify.close();
});
