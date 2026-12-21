"use strict";

// Real loopback HTTP and disposable folders. Only the follow-up turn uses a
// synthetic adapter. No native executables, credentials or model requests.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { once } = require("node:events");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { MANAGED_ORIGIN } = require("../lib/managed-agents");

const route = "/api/projects/relocate";
const userText = "保留原会话的用户需求";
const resultText = "上轮已确认的实现细节";
const draft = "未发送的草稿不得带给模型";

async function fixture(t, { persistenceFs, onThreadStart } = {}) {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, "mh-project-relocation-"));
  const dataDir = path.join(root, "state"), home = path.join(root, "empty-home");
  const nativeRoot = path.join(root, "native");
  const old = path.join(root, "原项目"), renamed = path.join(root, "项目 改名");
  const nested = path.join(root, "另一个目录"), moved = path.join(nested, "迁移后");
  for (const folder of [old, nested, home, nativeRoot]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(old, "source.txt"), "SYNTHETIC_CONTENT");
  const starts = [], turns = [];
  let relay, server, base;
  async function boot(allowSyntheticTurn = false) {
    const scanner = { peek: () => [], commandFor: () => "synthetic-only", scan: async () => [], scanHarnessesAsync: async () => [],
      subscribe: () => () => {}, status: () => ({ scanning: false }), async close() {} };
    const forbidden = () => assert.fail("unexpected adapter or credential request");
    const vault = createMemoryVault();
    vault.get = forbidden;
    relay = createRelay({
      dataDir, persistenceFs, noModelCalls: !allowSyntheticTurn, modelSourceVault: vault,
      nativeHistory: { home, roots: { codex: [nativeRoot] }, env: {}, cacheMs: 0 }, libraryHome: home, integrationEnv: {},
      resolveEngines: () => [], engineScanner: scanner, harnessScanner: scanner, skillRoots: [], mcpSources: [],
      artifactTimer: false, schedules: { timer: false, osSync: false }, projectMenu: { timer: false },
      createPi: forbidden, createGrok: forbidden,
      createCodex({ cwd }) {
        assert.ok(allowSyntheticTurn);
        return {
          async start() {}, async initialize() {}, threadResume: forbidden,
          async threadStart(params) {
            starts.push({ adapter: cwd, thread: params.cwd });
            return { thread: { id: onThreadStart?.() || "synthetic-fresh" } };
          },
          async runTurn({ threadId, text }) {
            turns.push({ threadId, text });
            return { status: "completed", completed: { status: "completed" }, text: "synthetic reply" };
          },
          async close() { return { exited: true, processExitConfirmed: true }; },
        };
      },
    });
    server = createAppServer({ relay, publicDir: home, port: 0, noModelCalls: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  async function close() {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await relay?.close();
  }
  t.after(async () => {
    await close();
    const target = fs.realpathSync(root);
    assert.equal(path.dirname(target), tmp);
    assert.match(path.basename(target), /^mh-project-relocation-/);
    fs.rmSync(target, { recursive: true });
  });
  async function request(url, body, origin = base) {
    const response = await fetch(base + url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  }
  await boot();
  relay.patchSettings({ autoCollectArtifacts: false });
  return {
    old, renamed, nested, moved, nativeRoot, starts, turns, request,
    get relay() { return relay; },
    get state() { return relay.store.state; },
    async reboot(allowTurn) { await close(); await boot(allowTurn); },
    relocate: target => request(route, { expectedPath: old, path: target }),
    disk: () => fs.readFileSync(path.join(dataDir, "state.json"), "utf8"),
    session: (extra = {}) => relay.createSession({ project: old, engine: "codex", ...extra }),
  };
}

function seedHistory(session) {
  session.draft = draft;
  session.originalTask = userText;
  session.messages.push(
    { id: "u1", role: "user", text: userText, status: "completed", createdAt: "2020-01-01T00:00:00Z" },
    { id: "a1", role: "agent", engine: "codex", text: resultText, status: "completed", createdAt: "2020-01-01T00:00:01Z" },
  );
  session.lastActivityAt = session.updatedAt = "2020-01-01T00:00:01Z";
}

test("a verified sibling rename survives restart and continues the same chat in a fresh native thread", async t => {
  const f = await fixture(t);
  const p = f.relay.createProject({ path: f.old, label: "保留自定义名称", pinned: true, section: "工作" });
  const chat = f.session({ nativeId: "synthetic-old" }), archived = f.session({ nativeId: "synthetic-archived" });
  seedHistory(chat); seedHistory(archived);
  chat.pinned = true;
  chat.contextCursors.codex = "a1";
  archived.archived = true;
  const otherPath = path.join(f.nested, path.basename(f.old));
  fs.mkdirSync(otherPath);
  const other = f.session({ project: otherPath, nativeId: "synthetic-other" });
  f.relay.patchSettings({ defaultProject: f.old });
  const scheduled = f.relay.createSchedule({ name: "保留旧路径", project: f.old, enabled: false,
    target: { type: "agent", engine: "codex" }, prompt: "合成任务", schedule: { kind: "daily", time: "10:30" } });
  const unchanged = await f.relocate();
  assert.equal(unchanged.status, 200);
  assert.equal(unchanged.body.status, "unchanged");
  fs.renameSync(f.old, f.renamed);
  await f.reboot();
  assert.notEqual(f.relay.store.sessionBodySize(f.state.sessions[archived.id]), null);
  const result = await f.relocate();
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.status, "relocated");
  assert.equal(result.body.project.id, p.id);
  assert.equal(result.body.sessionCount, 2);
  assert.equal(result.body.scheduleCount, 1);
  assert.equal(fs.existsSync(f.old), false);
  await f.reboot(true);
  const stored = f.state.projects[p.id];
  assert.equal(stored.label, "保留自定义名称");
  assert.equal(stored.path, f.renamed);
  assert.equal(stored.section, "工作");
  assert.equal(stored.pinned, true);
  assert.equal(f.state.settings.defaultProject, f.renamed);
  assert.equal(f.state.schedules[scheduled.id].project, f.old);
  assert.equal(f.state.sessions[other.id].project, otherPath);
  assert.equal(f.state.sessions[other.id].nativeId, "synthetic-other");
  for (const previous of [chat, archived]) {
    const current = f.relay.getSession(previous.id);
    assert.equal(current.project, f.renamed);
    assert.equal(current.pinned, previous.pinned);
    assert.equal(current.archived, previous.archived);
    assert.equal(current.lastActivityAt, previous.lastActivityAt);
    assert.equal(current.draft, draft);
    assert.deepEqual(current.messages.map(m => m.text), [userText, resultText]);
    assert.equal(current.nativeId, null);
    assert.equal(current.nativeIds.codex, null);
    assert.ok(current.archivedNativeIds.some(entry => entry.nativeId === previous.nativeId && entry.engine === "codex"));
    assert.equal(current.pendingHandoffCapsule.reason, "project_relocation");
    assert.ok(current.pendingHandoffCapsule.text.includes(resultText));
    assert.ok(!current.pendingHandoffCapsule.text.includes(draft));
  }
  const file = await f.request("/api/sessions/" + chat.id + "/file?path=source.txt");
  assert.equal(file.status, 200);
  assert.equal(file.body.text, "SYNTHETIC_CONTENT");
  await f.relay.send(chat.id, "继续上次工作");
  const reply = f.relay.getSession(chat.id).messages.at(-1);
  assert.equal(reply.status, "completed", reply.error);
  assert.deepEqual(f.starts, [{ adapter: f.renamed, thread: f.renamed }]);
  assert.equal(f.turns.length, 1);
  assert.equal(f.turns[0].threadId, "synthetic-fresh");
  for (const text of [userText, resultText, "继续上次工作"]) assert.ok(f.turns[0].text.includes(text));
  assert.ok(!f.turns[0].text.includes(draft));
  assert.equal(f.relay.getSession(chat.id).pendingHandoffCapsule, undefined);
});

test("a move outside the old parent needs explicit selection and updates the automatic project label", async t => {
  const f = await fixture(t);
  const p = f.relay.createProject({ path: f.old });
  const chat = f.session();
  fs.renameSync(f.old, f.moved);
  fs.mkdirSync(f.renamed);
  const before = f.disk();
  const probe = await f.relocate();
  assert.equal(probe.status, 200);
  assert.equal(probe.body.status, "missing");
  assert.equal(f.disk(), before);
  assert.equal(chat.project, f.old);
  const result = await f.relocate(f.moved);
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.status, "relocated");
  assert.equal(result.body.project.id, p.id);
  assert.equal(result.body.project.label, path.basename(f.moved));
  assert.equal(f.state.sessions[chat.id].project, f.moved);
  assert.equal((await f.relocate(f.renamed)).status, 404);
  assert.equal(fs.existsSync(f.old), false);
});

test("a missing or replaced directory blocks direct and queued sends without losing drafts", async t => {
  const f = await fixture(t);
  const chat = f.session();
  chat.draft = draft;
  await f.reboot(true);
  fs.renameSync(f.old, f.moved);
  for (const code of ["PROJECT_PATH_UNAVAILABLE", "PROJECT_PATH_REPLACED"]) {
    await assert.rejects(f.relay.send(chat.id, "do not send"), { statusCode: 409, code });
    assert.throws(() => f.relay.enqueueTask({ sessionId: chat.id, text: "do not queue", clearDraft: true }),
      { statusCode: 409, code });
    assert.equal(f.state.sessions[chat.id].draft, draft);
    assert.equal(f.state.sessions[chat.id].messages.length, 0);
    assert.equal(Object.keys(f.state.tasks).length, 0);
    if (code === "PROJECT_PATH_UNAVAILABLE") fs.mkdirSync(f.old);
  }
  assert.equal(f.starts.length, 0);
});

test("a directory replaced during thread startup never receives a turn", async t => {
  const f = await fixture(t, { onThreadStart() {
    fs.renameSync(f.renamed, f.moved);
    fs.mkdirSync(f.renamed);
  } });
  const chat = f.session();
  fs.renameSync(f.old, f.renamed);
  assert.equal((await f.relocate()).body.status, "relocated");
  await f.reboot(true);
  await f.relay.send(chat.id, "不要写入另一个同名文件夹");
  assert.deepEqual(f.starts, [{ adapter: f.renamed, thread: f.renamed }]);
  assert.equal(f.turns.length, 0);
  const reply = f.relay.getSession(chat.id).messages.at(-1);
  assert.equal(reply.status, "failed");
  assert.equal(reply.executionEnded, true);
  assert.equal(fs.readFileSync(path.join(f.moved, "source.txt"), "utf8"), "SYNTHETIC_CONTENT");
  assert.deepEqual(fs.readdirSync(f.renamed), []);
});

test("a fresh thread must not reuse a native ID detached by relocation", async t => {
  const prior = "synthetic-prior-id";
  const f = await fixture(t, { onThreadStart: () => prior });
  const chat = f.session({ nativeId: prior });
  fs.renameSync(f.old, f.renamed);
  assert.equal((await f.relocate()).body.status, "relocated");
  await f.reboot(true);
  await f.relay.send(chat.id, "不要重挂旧的原生记录");
  assert.equal(f.starts.length, 1);
  assert.equal(f.turns.length, 0);
  assert.equal(f.relay.getSession(chat.id).messages.at(-1).status, "failed");
  await f.reboot();
  const current = f.relay.getSession(chat.id);
  assert.equal(current.nativeId, null);
  assert.equal(current.nativeIds.codex, null);
  assert.ok(current.archivedNativeIds.some(entry => entry.nativeId === prior));
  assert.equal(current.pendingHandoffCapsule.reason, "project_relocation");
});

test("the first successful check protects every legacy session sharing an unregistered path", async t => {
  const f = await fixture(t);
  const chats = [f.session(), f.session()];
  for (const chat of chats) delete chat.projectDirectoryIdentity;
  f.relay.saveNow();
  assert.equal(Object.keys(f.state.projects).length, 0);
  assert.equal((await f.relocate()).body.status, "unchanged");
  fs.renameSync(f.old, f.moved);
  fs.mkdirSync(f.old);
  await f.reboot(true);
  for (const chat of chats) {
    await assert.rejects(f.relay.send(chat.id, "检查原始目录"), { statusCode: 409, code: "PROJECT_PATH_REPLACED" });
  }
  assert.equal(f.starts.length, 0);
});

test("completed managed children retain their frozen scope while their parent relocates", async t => {
  const f = await fixture(t);
  const parent = f.session();
  const binding = { project: f.old, engine: "codex", executionMode: "read-only", accountConnectionId: "local-native" };
  const child = f.session({ ...binding, parentSessionId: parent.id, nativeId: "frozen-child",
    [MANAGED_ORIGIN]: { parentSessionId: parent.id, parentTurnId: "prior-turn", invocationId: "inv", index: 0,
      parentPermissionRevision: 0, binding } });
  seedHistory(child);
  child.messages.at(-1).executionEnded = true;
  f.relay.saveNow();
  const before = structuredClone(child);
  fs.renameSync(f.old, f.renamed);
  const result = await f.relocate();
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.status, "relocated");
  assert.equal(result.body.sessionCount, 1);
  assert.equal(f.state.sessions[parent.id].project, f.renamed);
  assert.deepEqual(f.state.sessions[child.id], before);
  await f.reboot();
  assert.equal(f.state.sessions[child.id].project, f.old);
  assert.deepEqual(f.state.sessions[child.id].managedOrigin.binding, binding);
  assert.equal(f.state.sessions[child.id].nativeId, "frozen-child");
});

test("an existing schedule cannot launch in another directory occupying its former project path", async t => {
  const f = await fixture(t);
  f.relay.createProject({ path: f.old });
  const schedule = f.relay.createSchedule({ project: f.old, enabled: false, prompt: "仅允许在原始项目执行",
    target: { type: "agent", engine: "codex" }, schedule: { kind: "daily", time: "10:30" } });
  fs.renameSync(f.old, f.renamed);
  assert.equal((await f.relocate()).body.status, "relocated");
  fs.mkdirSync(f.old);
  await f.reboot(true);
  assert.equal(f.state.schedules[schedule.id].project, f.old);
  f.relay.patchSchedule(schedule.id, { name: "保存时仍提交原地址", project: f.old });
  const { run } = f.relay.runSchedule(schedule.id);
  assert.equal(run.status, "failed");
  assert.match(run.error, /重新选择项目文件夹/);
  assert.equal(run.taskId, null);
  assert.equal(run.sessionId, null);
  assert.equal(Object.keys(f.state.sessions).length, 0);
  assert.equal(Object.keys(f.state.tasks).length, 0);
  assert.equal(f.starts.length, 0);
  f.relay.patchSchedule(schedule.id, { project: f.renamed });
  assert.equal(f.state.schedules[schedule.id].project, f.renamed);
  assert.equal(f.state.schedules[schedule.id].projectDirectoryIdentity, undefined);
});

test("a rename between queue admission and dispatch stops the task before engine startup", async t => {
  const f = await fixture(t);
  const chat = f.session();
  await f.reboot(true);
  const task = f.relay.enqueueTask({ sessionId: chat.id, text: "queued before rename" });
  // enqueueTask schedules dispatch in a microtask. Rename in the same JS turn.
  fs.renameSync(f.old, f.renamed);
  await new Promise(resolve => setImmediate(resolve));
  const stopped = f.state.tasks[task.id];
  assert.equal(stopped.status, "paused");
  assert.equal(stopped.errorCode, "PROJECT_PATH_UNAVAILABLE");
  assert.equal(stopped.dispatchRefused, true);
  assert.equal(stopped.executionEnded, true);
  f.relay.wakeTaskScheduler();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped.status, "paused");
  assert.equal(f.starts.length, 0);
  assert.equal(f.relay.jobs.size, 0);
  assert.equal((await f.relocate()).body.status, "relocated");
  assert.equal(f.state.tasks[task.id].status, "paused");
  assert.equal(f.starts.length, 0);
});

test("a legacy session with no registered project can be repaired without guessing from names", async t => {
  const f = await fixture(t);
  fs.renameSync(f.old, f.renamed);
  const chat = f.session({ nativeId: "legacy-chat" });
  assert.equal((await f.relocate()).body.status, "missing");
  const result = await f.relocate(f.renamed);
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.sessionCount, 1);
  assert.equal(f.state.sessions[chat.id].project, f.renamed);
  assert.equal(f.state.sessions[chat.id].nativeId, null);
});

test("a file in place of a directory is inaccessible, and a manual repair is still possible", async t => {
  const f = await fixture(t);
  const chat = f.session();
  fs.renameSync(f.old, f.moved);
  fs.writeFileSync(f.old, "SYNTHETIC_FILE");
  const probe = await f.relocate();
  assert.equal(probe.status, 409);
  assert.equal(probe.body.code, "PROJECT_PATH_UNAVAILABLE");
  assert.equal(f.state.sessions[chat.id].project, f.old);
  assert.equal((await f.relocate(f.moved)).body.status, "relocated");
  assert.equal(fs.readFileSync(f.old, "utf8"), "SYNTHETIC_FILE");
});

test("a different folder at the original address needs confirmation before reusing the path", async t => {
  const f = await fixture(t);
  f.relay.createProject({ path: f.old });
  const chat = f.session({ nativeId: "synthetic-prior-folder" });
  fs.renameSync(f.old, f.moved);
  fs.mkdirSync(f.old);
  const before = f.disk();
  const probe = await f.relocate();
  assert.equal(probe.status, 200);
  assert.equal(probe.body.status, "replaced");
  assert.equal(f.disk(), before);
  f.state.tasks.t1 = { id: "t1", sessionId: chat.id, status: "completed", bindingSwitchSeq: 0 };
  f.state.artifacts.a1 = { sessionId: chat.id, taskId: "t1", action: "added", relPath: "source.txt", revertable: true };
  assert.throws(() => f.relay.listSessionProjectTree(chat.id, new URLSearchParams()), { code: "PROJECT_PATH_REPLACED" });
  assert.throws(() => f.relay.previewTaskRevert("t1"), { code: "PROJECT_PATH_REPLACED" });
  const confirmed = await f.relocate(f.old);
  assert.equal(confirmed.status, 200, confirmed.body.error);
  assert.equal(confirmed.body.status, "relocated");
  assert.equal(f.state.sessions[chat.id].nativeId, null);
  assert.equal((await f.relocate()).body.status, "unchanged");
  const preview = f.relay.previewTaskRevert("t1");
  assert.equal(preview.canRevert, false);
  assert.equal(preview.files[0].revertable, false);
  assert.match(preview.files[0].note, /重新关联前/);
});

test("strict origin, registered source, valid folder and destination conflicts are checked before writes", async t => {
  const f = await fixture(t);
  f.relay.createProject({ path: f.old });
  f.relay.createProject({ path: f.nested });
  f.session();
  fs.renameSync(f.old, f.moved);
  const before = f.disk();
  const valid = { expectedPath: f.old, path: f.moved };
  assert.equal((await f.request(route)).status, 405);
  assert.equal((await f.request(route + "?override=true", valid)).status, 400);
  for (const origin of [null, "http://127.0.0.1:1"]) assert.equal((await f.request(route, valid, origin)).status, 403);
  for (const body of [{}, { path: f.moved }, { ...valid, expectedPath: "relative" }, { ...valid, injection: true }]) {
    assert.equal((await f.request(route, body)).status, 400);
  }
  const alias = path.join(f.nested, "alias");
  fs.symlinkSync(f.moved, alias, process.platform === "win32" ? "junction" : "dir");
  for (const p of [null, "", "relative", f.renamed, path.parse(f.old).root, alias, path.join(f.moved, "source.txt")]) {
    assert.equal((await f.relocate(p)).status, 400, String(p));
  }
  assert.equal((await f.request(route, { ...valid, expectedPath: f.renamed })).status, 404);
  assert.equal((await f.relocate(f.nested)).status, 409);
  assert.equal(f.disk(), before);
});

test("a team chat cannot silently expand its space, even for a verified sibling rename", async t => {
  const f = await fixture(t);
  const { space } = f.relay.createSpace({ name: "合成空间", folders: [f.old], mode: "free",
    members: [{ name: "Codex", engine: "codex", executionMode: "project" }] });
  const personal = f.session();
  const team = f.session({ spaceId: space.id, memberId: space.members[0].id });
  const before = f.disk();
  fs.renameSync(f.old, f.renamed);
  const result = await f.relocate();
  assert.equal(result.status, 400);
  assert.match(result.body.error, /团队空间/);
  assert.equal(f.disk(), before);
  assert.equal(f.state.sessions[personal.id].project, f.old);
  assert.equal(f.state.sessions[team.id].project, f.old);
  f.relay.patchSpace(space.id, { folders: [f.renamed], primaryFolder: f.renamed });
  assert.equal((await f.relocate()).body.status, "relocated");
  assert.equal(f.state.sessions[team.id].project, f.renamed);
  assert.equal(f.state.sessions[team.id].memberId, space.members[0].id);
});

test("Pi source settings survive relocation without reusing another source's native thread", async t => {
  const f = await fixture(t);
  const binding = { sourceConnectionId: "synthetic-source", sourceConnectionRevision: 3,
    model: "synthetic-model", executionMode: "project", project: f.old };
  const chat = f.session({ ...binding, engine: "pi", nativeId: "pi-current" });
  chat.piBinding = binding;
  chat.piBindingsBySource = { other: { ...binding, sourceConnectionId: "other", nativeId: "pi-other" } };
  chat.nativeIds.codex = "previous-codex";
  f.relay.saveNow();
  fs.mkdirSync(f.renamed);
  const result = await f.relocate(f.renamed);
  assert.equal(result.status, 200, result.body.error);
  await f.reboot();
  const current = f.relay.getSession(chat.id);
  assert.deepEqual(current.piBinding, { ...binding, project: f.renamed });
  assert.equal(current.piBindingsBySource, undefined);
  assert.equal(current.nativeId, null);
  assert.ok(Object.values(current.nativeIds).every(value => !value));
  assert.deepEqual(current.archivedNativeIds.map(item => item.nativeId).sort(), ["pi-current", "pi-other", "previous-codex"]);
});

test("archive markers follow relocated projects without exposing or duplicating the original transcripts", async t => {
  const f = await fixture(t);
  const p = f.relay.createProject({ path: f.old });
  for (const id of ["bound", "standalone"]) {
    const rows = [
      { type: "session_meta", payload: { id, cwd: f.old, timestamp: "2026-01-01T12:00:00Z" } },
      { type: "event_msg", timestamp: "2026-01-01T12:01:00Z", payload: { type: "user_message", message: id } },
    ];
    fs.writeFileSync(path.join(f.nativeRoot, "rollout-" + id + ".jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  }
  const [first, second] = (await f.relay.listNativeSessions({})).items;
  const opened = await f.request("/api/native-sessions/" + first.id + "/reference", {});
  assert.equal(opened.status, 201, opened.body.error);
  const archive = await f.relay.archiveProjectChats(p.id, {});
  assert.equal(archive.nativeArchivedCount, 2);
  fs.renameSync(f.old, f.renamed);
  assert.equal((await f.relocate()).body.status, "relocated");
  await f.reboot();
  assert.deepEqual((await f.relay.listNativeSessions({})).items, []);
  const items = (await f.relay.listProjectArchivedChats(p.id)).items;
  assert.equal(items.length, 2);
  assert.equal(items.find(x => x.kind === "native").native.id, second.id);
  assert.equal(items.find(x => x.kind === "mh").session.id, opened.body.session.id);
  await f.relay.restoreProjectChat(p.id, { kind: "native", nativeId: second.id });
  assert.deepEqual((await f.relay.listNativeSessions({})).items.map(row => row.id), [second.id]);
  const restored = await f.relay.restoreProjectChat(p.id, { kind: "mh", sessionId: opened.body.session.id });
  assert.equal(restored.nativeRestoredCount, 1);
  assert.equal(restored.session.project, f.renamed);
  assert.equal(restored.session.nativeId, null);
});

test("handoff coverage reports a clipped or omitted native excerpt without losing the new request", () => {
  const { planTransfer } = require("../lib/context");
  const excerpt = "RECENT_TEXT".repeat(90);
  for (const [maxChars, expected] of [[4096, "included"], [1024, "partial"], [64, "omitted"]]) {
    const transfer = planTransfer({ engine: "codex", currentText: userText, unseen: [], maxChars,
      handoffCapsule: { text: "迁移前的原生会话节选（从近到远，仅作历史上下文，旧路径可能失效）\n" + excerpt,
        relocatedHistory: "included", excerpt } });
    assert.equal(transfer.coverage.relocatedHistory, expected);
    assert.equal(transfer.truncated, expected !== "included");
    assert.ok(transfer.text.includes(userText));
    assert.equal(transfer.text.includes(excerpt), expected === "included");
  }
});

for (const version of ["original", "appended", "missing"]) test(
  "only an exact native transcript may be carried into a new thread once (" + version + ")",
  async t => {
    const f = await fixture(t);
    const file = path.join(f.nativeRoot, "rollout-synthetic.jsonl");
    const event = (type, message) => ({ type: "event_msg", timestamp: "2026-01-01T12:01:00Z", payload: { type, message } });
    const rows = [
      { type: "session_meta", payload: { id: "native-original", cwd: f.old, timestamp: "2026-01-01T12:00:00Z" } },
      event("user_message", "Synthetic title"), event("agent_message", "OUTSIDE_RECENT_PAGE"),
      ...Array.from({ length: 6 }, (_, i) => event(i % 2 ? "agent_message" : "user_message", "prior " + i)),
      event("user_message", userText), event("agent_message", resultText),
    ];
    const source = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
    fs.writeFileSync(file, source);
    const listed = await f.request("/api/native-sessions");
    const id = listed.body.items[0].id;
    const opened = await f.request("/api/native-sessions/" + id + "/reference", {});
    assert.equal(opened.status, 201, opened.body.error);
    const chat = opened.body.session;
    assert.deepEqual(chat.messages, []);
    fs.renameSync(f.old, f.moved);
    const result = await f.relocate(f.moved);
    assert.equal(result.status, 200, result.body.error);
    assert.equal(fs.readFileSync(file, "utf8"), source);
    await f.reboot(true);
    const sources = await f.request("/api/native-sessions/for-session/" + chat.id);
    assert.equal(sources.status, 200);
    assert.equal(sources.body.sources.length, 1);
    assert.equal(sources.body.sources[0].id, id);
    assert.equal(sources.body.sources[0].canResume, false);
    const append = version === "appended" ? JSON.stringify(event("user_message", "UNCONFIRMED_APPEND")) + "\n" : "";
    if (append) fs.appendFileSync(file, append);
    if (version === "missing") fs.renameSync(file, file + ".moved");
    await f.relay.send(chat.id, "继续本轮");
    const reply = f.relay.getSession(chat.id).messages.at(-1);
    assert.equal(reply.status, "completed", reply.error);
    assert.equal(reply.contextTransfer.relocatedHistory, version === "original" ? "included" : "unavailable");
    assert.deepEqual(f.starts, [{ adapter: f.moved, thread: f.moved }]);
    assert.equal(f.turns.length, 1);
    assert.ok(f.turns[0].text.includes("继续本轮"));
    assert.ok(!f.turns[0].text.includes("UNCONFIRMED_APPEND"));
    assert.ok(!f.turns[0].text.includes("OUTSIDE_RECENT_PAGE"));
    for (const text of [userText, resultText]) {
      assert.equal(f.turns[0].text.includes(text), version === "original");
      assert.ok(!JSON.stringify(f.state).includes(text));
      assert.ok(!f.disk().includes(text));
    }
    if (version === "original") {
      await f.relay.send(chat.id, "下一轮");
      assert.equal(f.turns.length, 2);
      assert.ok(!f.turns[1].text.includes(userText));
      assert.ok(!f.turns[1].text.includes(resultText));
      const beforeReopen = f.disk();
      const again = await f.request("/api/native-sessions/" + id + "/reference", {});
      assert.equal(again.status, 200, again.body.error);
      assert.equal(again.body.source.relocated, true);
      assert.equal(again.body.source.canResume, false);
      assert.equal(again.body.session.id, chat.id);
      assert.equal(again.body.session.project, f.moved);
      assert.equal(again.body.session.nativeId, "synthetic-fresh");
      assert.equal(f.disk(), beforeReopen);
      const sourceProject = f.relay.createProject({ path: f.old });
      await assert.rejects(f.relay.trashProject(sourceProject.id, {}), /仍由其他彗心会话引用/);
    } else if (version === "appended") {
      const different = await f.request("/api/native-sessions/" + id + "/reference", {});
      assert.equal(different.status, 201, different.body.error);
      assert.notEqual(different.body.session.id, chat.id);
      assert.equal(f.state.sessions[chat.id].nativeId, "synthetic-fresh");
    }
    assert.equal(fs.readFileSync(version === "missing" ? file + ".moved" : file, "utf8"), source + append);
  },
);

test("one busy chat, queued task or pending approval prevents the entire relocation", async t => {
  const f = await fixture(t);
  const p = f.relay.createProject({ path: f.old });
  const idle = f.session(), busy = f.session({ parentSessionId: idle.id });
  fs.renameSync(f.old, f.moved);
  const before = f.disk();
  busy.busy = true;
  assert.equal((await f.relocate(f.moved)).status, 409);
  busy.busy = false;
  busy.messages.push({ role: "agent", approvals: [{ status: "pending" }] });
  assert.equal((await f.relocate(f.moved)).status, 409);
  busy.messages = [];
  f.state.tasks.synthetic = { id: "synthetic", sessionId: busy.id, status: "queued" };
  try { assert.equal((await f.relocate(f.moved)).status, 409); }
  finally { delete f.state.tasks.synthetic; }
  assert.equal(f.state.projects[p.id].path, f.old);
  assert.equal(f.state.sessions[idle.id].project, f.old);
  assert.equal(f.disk(), before);
});

test("unconfirmed runtime shutdown leaves the original binding intact and allows a verified retry", async t => {
  const f = await fixture(t);
  const chat = f.session({ nativeId: "synthetic-still-running" });
  fs.renameSync(f.old, f.moved);
  let attempts = 0;
  f.relay.runtimes.set(chat.id, {
    engine: "codex", sessionId: chat.id, project: f.old, nativeId: chat.nativeId,
    adapter: { async close() {
      return ++attempts === 1 ? { cleanupVerified: false, warning: "SYNTHETIC_UNCONFIRMED" }
        : { exited: true, processExitConfirmed: true };
    } },
  });
  const failed = await f.relocate(f.moved);
  assert.equal(failed.status, 409);
  assert.equal(f.state.sessions[chat.id].project, f.old);
  assert.equal(f.state.sessions[chat.id].nativeId, "synthetic-still-running");
  assert.ok(f.relay.runtimes.has(chat.id));
  const repaired = await f.relocate(f.moved);
  assert.equal(repaired.status, 200, repaired.body.error);
  assert.equal(attempts, 2);
  assert.equal(f.relay.runtimes.has(chat.id), false);
  assert.equal(f.state.sessions[chat.id].project, f.moved);
});

test("a new task arriving during idle runtime shutdown invalidates the whole relocation", async t => {
  const f = await fixture(t);
  const p = f.relay.createProject({ path: f.old });
  const a = f.session({ nativeId: "synthetic-idle" }), b = f.session();
  fs.renameSync(f.old, f.moved);
  const before = f.disk();
  let closed = false;
  f.relay.runtimes.set(a.id, {
    engine: "codex", sessionId: a.id, project: f.old, nativeId: a.nativeId, lastUsedAt: Date.now(),
    adapter: { async close() {
      closed = true;
      b.busy = true;
      return { exited: true, processExitConfirmed: true };
    } },
  });
  const result = await f.relocate(f.moved);
  assert.equal(closed, true);
  assert.equal(result.status, 409);
  assert.equal(f.state.projects[p.id].path, f.old);
  assert.equal(f.state.sessions[a.id].nativeId, "synthetic-idle");
  assert.equal(f.state.sessions[b.id].project, f.old);
  assert.equal(f.disk(), before);
  b.busy = false;
  assert.equal((await f.relocate(f.moved)).status, 200);
});

test("competing relocation requests cannot both bind the same stale source", async t => {
  const f = await fixture(t);
  const p = f.relay.createProject({ path: f.old });
  const chat = f.session();
  fs.renameSync(f.old, f.moved);
  fs.mkdirSync(f.renamed);
  const requests = await Promise.all([f.relocate(f.moved), f.relocate(f.renamed)]);
  const accepted = requests.filter(r => r.status === 200);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].body.status, "relocated");
  assert.ok(requests.some(r => [404, 409].includes(r.status)));
  await f.reboot();
  assert.equal(f.state.projects[p.id].path, accepted[0].body.project.path);
  assert.equal(f.state.sessions[chat.id].project, accepted[0].body.project.path);
});

test("a failed save rolls back every binding and retrying persistence cannot commit a rejected move", async t => {
  let full = false;
  const f = await fixture(t, { persistenceFs: { ...fs, writeFileSync(...args) {
    if (full) throw Object.assign(new Error("synthetic full disk"), { code: "ENOSPC" });
    return fs.writeFileSync(...args);
  } } });
  const p = f.relay.createProject({ path: f.old });
  const a = f.session({ nativeId: "previous-a" }), b = f.session({ nativeId: "previous-b" });
  const schedule = f.relay.createSchedule({ project: f.old, enabled: false, prompt: "旧项目",
    target: { type: "agent", engine: "codex" }, schedule: { kind: "daily", time: "10:30" } });
  seedHistory(a);
  f.relay.patchSettings({ defaultProject: f.old });
  fs.renameSync(f.old, f.moved);
  const before = f.disk(), state = JSON.parse(JSON.stringify(f.state));
  full = true;
  let result;
  try { result = await f.relocate(f.moved); }
  finally { full = false; if (!f.relay.persistenceHealth().writable) f.relay.retryPersistence(); }
  assert.equal(result.status, 503);
  assert.deepEqual(f.state.projects[p.id], state.projects[p.id]);
  assert.deepEqual(f.state.sessions[a.id], state.sessions[a.id]);
  assert.deepEqual(f.state.sessions[b.id], state.sessions[b.id]);
  assert.deepEqual(f.state.schedules[schedule.id], state.schedules[schedule.id]);
  assert.equal(f.state.settings.defaultProject, f.old);
  assert.deepEqual(JSON.parse(f.disk()), JSON.parse(before));
  assert.equal((await f.relocate(f.moved)).status, 200);
});
