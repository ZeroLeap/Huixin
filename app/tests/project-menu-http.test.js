"use strict";
const { test } = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay"), { createAppServer } = require("../lib/http"), { createMemoryVault } = require("../lib/model-sources"), { loadState, normalizeProject } = require("../lib/store");
const { snapshotInput } = require("../lib/tasks");
async function fixture(t, extra = {}) {
  const temp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(temp, "mh-project-menu-")), root = path.join(dir, "native", "sessions"), claudeRoot = path.join(dir, "claude", "projects"), projectPath = path.join(dir, "project"), otherPath = path.join(dir, "other", "project");
  for (const p of [root, claudeRoot, projectPath, otherPath]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(projectPath, "source.js"), "KEEP_SYNTHETIC_SOURCE");
  let factories = 0, vaultReads = 0, launches = [];
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => [] };
  const vault = createMemoryVault(); vault.get = async () => { vaultReads++; throw Error("NO_KEY"); };
  const relay = createRelay({ dataDir: path.join(dir, "state"), nativeHistory: { roots: { codex: [root], claude: [claudeRoot] }, home: dir, cacheMs: 0 }, engineScanner: scanner, harnessScanner: scanner, skillRoots: [], mcpSources: [], modelSourceVault: vault, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, projectReveal: { driveProbe: async () => 3, launcher: async (...args) => { launches.push(args); return { launchObserved: true }; } }, ...extra, createCodex: () => { factories++; throw Error("NO_ENGINE"); } });
  const server = createAppServer({ relay, publicDir: dir, port: 0 }); await new Promise(r => server.listen(0, "127.0.0.1", r)); const base = "http://127.0.0.1:" + server.address().port;
  const request = async (method, route, body, headers = {}) => { const response = await fetch(base + route, { method, headers: { "Content-Type": "application/json", Origin: base, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); const text=await response.text(); let data; try{data=JSON.parse(text);}catch{data={error:text};} return { status: response.status, body:data }; };
  const source = (id, cwd = projectPath) => { const file = path.join(root, "rollout-" + id + ".jsonl"); fs.writeFileSync(file, [{ type: "session_meta", payload: { id, cwd, timestamp: "2026-10-26T00:00:00Z" } }, { type: "event_msg", payload: { type: "user_message", message: "Only synthetic history " + id } }].map(JSON.stringify).join("\n") + "\n"); return file; };
  const claudeSource = () => { const id = "e58077b6-c090-407d-a80a-e6bf610b1061", folder = path.join(claudeRoot, "synthetic-project"), file = path.join(folder, id + ".jsonl"); fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ type: "user", sessionId: id, cwd: projectPath, uuid: "u_synthetic", parentUuid: null, timestamp: "2026-10-26T00:00:00Z", message: { role: "user", content: "SYNTHETIC_NATIVE_BODY" } }) + "\n"); return file; };
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); await relay.close(); assert.equal(factories, 0); assert.equal(vaultReads, 0); assert.equal(relay.jobs.size, 0); assert.equal(relay.runtimes.size, 0); assert.equal(fs.readFileSync(path.join(projectPath, "source.js"), "utf8"), "KEEP_SYNTHETIC_SOURCE"); assert.equal(path.resolve(path.dirname(dir)), temp); assert.match(path.basename(dir), /^mh-project-menu-/); fs.rmSync(dir, { recursive: true }); });
  const created = (await request("POST", "/api/projects", { path: projectPath, label: "Synthetic" })).body; const project = relay.store.state.projects[created.id];
  return { dir, root, projectPath, otherPath, relay, request, source, claudeSource, project, base, launches };
}
test("project metadata patch validates whole request and pin/section survive storage reload", async t => {
  const f = await fixture(t), route = "/api/projects/" + f.project.id;
  assert.equal((await f.request("PATCH", route, { label: "Updated", pinned: true, section: " Work " })).status, 200);
  const before = JSON.stringify(f.project);
  assert.equal((await f.request("PATCH", route, { label: "Must not apply", path: "relative" })).status, 400); assert.equal(JSON.stringify(f.project), before);
  assert.equal((await f.request("PATCH", route, { path: f.otherPath })).status, 409); assert.equal(JSON.stringify(f.project), before);
  assert.equal((await f.request("PATCH", route, { section: "x".repeat(81) })).status, 400);
  const restored = loadState(path.join(f.dir, "state")).projects[f.project.id]; assert.equal(restored.pinned, true); assert.equal(restored.section, "Work");
  f.relay.store.state.settings.defaultProject = f.projectPath;
  assert.equal((await f.request("PATCH", route, { archived: true })).status, 200); assert.equal(f.relay.store.state.settings.defaultProject, null); assert.equal(f.project.trashedAt, null);
});
test("project defaults distinguish explicit null from missing keys and legacy project fields", () => {
  const legacy = { defaultEngine: "codex", executionMode: "full", defaultModel: "m1", defaultEffort: "low" };
  const inherited = { engine: "codex", executionMode: "full", model: "m1", effort: "low" };
  assert.deepEqual(normalizeProject(legacy).defaults, inherited);
  const defaults = { engine: null, executionMode: null };
  assert.deepEqual(normalizeProject({ ...legacy, defaults }).defaults, { ...inherited, ...defaults });
  assert.deepEqual(normalizeProject({ ...legacy, defaults: Object.create(defaults) }).defaults, inherited);
});

test("project PATCH clears overrides independently and together across listing and reload", async t => {
  const f = await fixture(t), route = "/api/projects/" + f.project.id;
  const original = { engine: "codex", executionMode: "full", model: "m1", effort: "low" };
  const patch = async (defaults, expected) => {
    const result = await f.request("PATCH", route, { defaults });
    assert.equal(result.status, 200, result.body.error);
    assert.deepEqual(result.body.defaults, expected);
    assert.deepEqual(loadState(path.join(f.dir, "state")).projects[f.project.id].defaults, expected);
  };
  await patch(original, original);
  await patch({}, original);
  await patch({ executionMode: null }, { ...original, executionMode: null });
  await patch({ executionMode: "full" }, original);
  await patch({ engine: null }, { ...original, engine: null });
  await patch({ engine: "codex" }, original);
  const clear = { engine: null, executionMode: null };
  await patch(clear, { ...original, ...clear });
  const list = await f.request("GET", "/api/projects");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.projects.find(p => p.id === f.project.id).defaults, { ...original, ...clear });
});

test("clearing project overrides lets new task inputs follow settings without changing other projects or bound sessions", async t => {
  const f = await fixture(t), { projects, settings } = f.relay.store.state;
  const defaults = { engine: "codex", executionMode: "full" };
  f.relay.patchProject(f.project.id, { defaults });
  const other = f.relay.createProject({ path: f.otherPath, defaults });
  const bound = f.relay.createSession({ project: f.projectPath, ...defaults });
  const mode = session => snapshotInput({}, session, settings, projects).executionMode;
  assert.equal(settings.executionMode, "project");
  assert.equal(mode({ project: f.projectPath }), "full");
  const result = await f.request("PATCH", "/api/projects/" + f.project.id, { defaults: { engine: null, executionMode: null } });
  assert.equal(result.status, 200, result.body.error);
  assert.equal(mode({ project: f.projectPath }), "project");
  assert.equal(mode({ project: other.path }), "full");
  assert.equal(mode(bound), "full");
  assert.equal(settings.executionMode, "project");
});

test("project PATCH checks explicit modes against the resulting engine and keeps DSH native-only", async t => {
  const f = await fixture(t), route = "/api/projects/" + f.project.id;
  const patch = defaults => f.request("PATCH", route, { defaults });
  assert.equal((await patch({ engine: "dsh" })).body.defaults.executionMode, "native");
  assert.equal((await patch({ executionMode: null })).body.defaults.executionMode, "native");
  assert.equal((await patch({ executionMode: "project" })).status, 400);
  assert.equal((await patch({ engine: null, executionMode: "native" })).status, 400);
  const cleared = await patch({ engine: null, executionMode: "project" });
  assert.equal(cleared.status, 200, cleared.body.error);
  assert.equal(cleared.body.defaults.engine, null);
  assert.equal(cleared.body.defaults.executionMode, "project");
  assert.equal((await patch({ engine: "dsh" })).body.defaults.executionMode, "native");
  assert.equal((await patch({ engine: null })).body.defaults.executionMode, null);
});

test("project PATCH rejects malformed overrides before applying other changes", async t => {
  const f = await fixture(t), route = "/api/projects/" + f.project.id;
  const initial = await f.request("PATCH", route, { defaults: { engine: "codex", executionMode: "project" } });
  assert.equal(initial.status, 200);
  for (const defaults of [null, { engine: false }, { engine: " " }, { executionMode: "" }, { executionMode: 0 }, { engine: null, executionMode: "unknown" }]) {
    const result = await f.request("PATCH", route, { label: "Must not apply", defaults });
    assert.equal(result.status, 400);
    assert.deepEqual(f.project, initial.body);
  }
  assert.deepEqual(loadState(path.join(f.dir, "state")).projects[f.project.id], initial.body);
});

test("archive current folder chats atomically, hide native IDs before pagination, restore without transcript copies", async t => {
  const f = await fixture(t); for (let i=0;i<38;i++) f.source("n"+i); const file = f.source("other", f.otherPath), original = fs.readFileSync(file);
  const mh = f.relay.createSession({ project: f.projectPath, engine: "codex", title: "MH" }), other = f.relay.createSession({ project: f.otherPath, engine: "codex", title: "Other" });
  const url = "/api/projects/" + f.project.id, before = JSON.stringify(f.relay.store.state);
  mh.busy = true; const busyBefore = JSON.stringify(f.relay.store.state); assert.equal((await f.request("POST", url + "/archive-chats", {})).status, 409); assert.equal(JSON.stringify(f.relay.store.state), busyBefore); mh.busy = false;
  const archived = await f.request("POST", url + "/archive-chats", {}); assert.equal(archived.status, 200); assert.equal(archived.body.mhArchivedCount, 1); assert.equal(archived.body.nativeArchivedCount, 38); assert.equal(other.archived, false); assert.equal(f.project.archived, false);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, 2); assert.equal(mh.messages.length, 0);
  const remaining = (await f.request("GET", "/api/native-sessions?limit=6")).body; assert.equal(remaining.items.length, 1); assert.equal(remaining.items[0].nativeId, "other"); assert.equal(remaining.groups.length, 1);
  const listing = (await f.request("GET", url + "/archived-chats?limit=30")).body; assert.equal(listing.items.length, 30); assert.ok(listing.nextCursor); const native = listing.items.find(i => i.kind === "native").native;
  const restored = await f.request("POST", url + "/restore-chat", { kind: "native", nativeId: native.id }); assert.equal(restored.status, 200); assert.equal(restored.body.nativeRestoredCount, 1); assert.equal(Object.keys(f.relay.store.state.sessions).length, 2);
  assert.equal((await f.request("GET", "/api/native-sessions?limit=6")).body.items.length, 2); assert.deepEqual(fs.readFileSync(file), original);
  assert.notEqual(JSON.stringify(f.relay.store.state), before);
});
test("pending approvals and descendant tasks reject bulk archive unchanged", async t => {
  const f = await fixture(t), s = f.relay.createSession({project:f.projectPath,engine:"codex"}); s.messages.push({role:"agent",approvals:[{status:"pending"}]});
  let before=JSON.stringify(f.relay.store.state); assert.equal((await f.request("POST","/api/projects/"+f.project.id+"/archive-chats",{})).status,409); assert.equal(JSON.stringify(f.relay.store.state),before);
  s.messages=[]; const child=f.relay.createSession({project:f.otherPath,engine:"codex"}); child.parentSessionId=s.id; child.busy=true; before=JSON.stringify(f.relay.store.state);
  assert.equal((await f.request("POST","/api/projects/"+f.project.id+"/trash",{})).status,409);assert.equal(JSON.stringify(f.relay.store.state),before);child.busy=false;
});
test("explicit trash quarantines native bytes and restores exact prior archive/pin state", async t => {
  const f = await fixture(t), file = f.claudeSource(), bytes = fs.readFileSync(file), url="/api/projects/"+f.project.id;
  const a=f.relay.createSession({project:f.projectPath,engine:"codex"}), b=f.relay.createSession({project:f.projectPath,engine:"codex"});a.pinned=true;b.archived=true;f.project.pinned=true;
  f.relay.store.state.settings.defaultProject=f.projectPath;
  const trash=await f.request("POST",url+"/trash",{});assert.equal(trash.status,200,trash.body.error);assert.ok(trash.body.project.trashedAt);assert.equal(a.archived,true);assert.equal(a.pinned,false);assert.equal(f.relay.store.state.settings.defaultProject,null);assert.equal(fs.existsSync(file),false);assert.equal(trash.body.nativeSessionsMoved,1);
  assert.equal((await f.request("GET","/api/project-trash")).body.items.length,1);assert.equal((await f.request("GET","/api/native-sessions")).body.items.length,0);
  assert.equal((await f.request("PATCH",url,{archived:false})).status,409);
  const restored=await f.request("POST",url+"/restore",{});assert.equal(restored.status,200);assert.equal(a.archived,false);assert.equal(a.pinned,true);assert.equal(b.archived,true);assert.equal(f.project.pinned,true);assert.equal(f.project.trashedAt,null);assert.equal((await f.request("GET","/api/native-sessions")).body.items.length,1);assert.deepEqual(fs.readFileSync(file),bytes);
  assert.equal((await f.request("GET","/api/project-trash")).body.settings.enabled,false);assert.equal((await f.request("PATCH","/api/project-trash/settings",{retentionDays:0})).status,400);
});
test("reveal accepts exact same-origin registered folder and rejects arbitrary bodies and foreign origins", async t => {
  const f=await fixture(t),url="/api/projects/"+f.project.id+"/reveal";
  for(const origin of ["null","http://127.0.0.1:1","http://localhost:"+new URL(f.base).port])assert.equal((await f.request("POST",url,{}, {Origin:origin})).status,403);
  assert.equal((await f.request("POST",url,{path:f.otherPath})).status,400);
  assert.equal((await f.request("POST",url,{}, {"Content-Type":"text/plain"})).status,415);
  const result = await f.request("POST", url, {});
  if (process.platform === "win32" || process.platform === "darwin") {
    assert.equal(result.status, 200);
    assert.equal(result.body.launchObserved, true);
    assert.equal(result.body.windowObserved, false);
    assert.equal(f.launches.length, 1);
    const [exe, args, opts] = f.launches[0];
    assert.equal(opts.shell, false);
    if (process.platform === "win32") {
      assert.equal(opts.windowsHide, true);
      assert.equal(args.length, 1);
    } else {
      assert.equal(exe, "/usr/bin/open");
      assert.deepEqual(args, ["-a", "/System/Library/CoreServices/Finder.app", f.projectPath]);
    }
  } else assert.equal(result.status, 501);
});
test("purge removes registered project, MH records and quarantined native content while retaining project source", async t => {
  const f=await fixture(t),file=f.claudeSource(),s=f.relay.createSession({project:f.projectPath,engine:"codex",title:"Delete MH"});s.archived=false;s.pinned=true;
  const url="/api/projects/"+f.project.id;
  assert.equal((await f.request("POST",url+"/trash",{})).status,200);assert.ok(f.relay.store.state.sessions[s.id]);assert.equal(fs.existsSync(file),false);
  const journalFile=path.join(f.dir,"state","session-trash",f.project.trash.operationId+".json"),journal=JSON.parse(fs.readFileSync(journalFile));
  const result=await f.request("POST",url+"/purge",{});assert.equal(result.status,200,result.body.error);assert.equal(result.body.scope,"project-session-content");assert.equal(result.body.clearedProjects,1);assert.equal(result.body.deletedProjects,1);assert.equal(result.body.deletedMhSessions,1);assert.equal(result.body.nativeSessionsDeleted,1);assert.equal(f.relay.store.state.sessions[s.id],undefined);assert.equal(f.relay.store.state.projects[f.project.id],undefined);assert.equal(fs.existsSync(file),false);assert.equal(fs.existsSync(journalFile),false);assert.ok(journal.native[0].manifest.targets.every(target=>!fs.existsSync(target.quarantined)));
  assert.equal((await f.request("GET","/api/project-trash")).body.items.length,0);assert.equal((await f.request("GET","/api/native-sessions")).body.items.length,0);
  const disk=loadState(path.join(f.dir,"state"));assert.equal(disk.projects[f.project.id],undefined);assert.equal(disk.sessions[s.id],undefined);
  assert.equal((await f.request("PATCH",url,{archived:false})).status,404);const added=await f.request("POST","/api/projects",{path:f.projectPath});assert.equal(added.status,201);assert.notEqual(added.body.id,f.project.id);assert.equal((await f.request("GET","/api/native-sessions")).body.items.length,0);assert.equal(f.relay.store.state.sessions[s.id],undefined);
});
test("clear-all validates active work for every trash project before any mutation",async t=>{
  const f=await fixture(t),p2=(await f.request("POST","/api/projects",{path:f.otherPath})).body,s=f.relay.createSession({project:f.otherPath,engine:"codex"});
  for(const p of [f.project,p2])assert.equal((await f.request("POST","/api/projects/"+p.id+"/trash",{})).status,200);
  s.busy=true;const before=JSON.stringify(f.relay.store.state);assert.equal((await f.request("POST","/api/project-trash/purge",{})).status,409);assert.equal(JSON.stringify(f.relay.store.state),before);s.busy=false;
  const r=await f.request("POST","/api/project-trash/purge",{});assert.equal(r.status,200);assert.equal(r.body.scope,"project-session-content");assert.equal(r.body.clearedProjects,2);assert.equal(r.body.deletedProjects,2);assert.equal(r.body.deletedMhSessions,1);assert.equal(f.relay.store.state.sessions[s.id],undefined);assert.equal(f.relay.store.state.projects[f.project.id],undefined);assert.equal(f.relay.store.state.projects[p2.id],undefined);const disk=loadState(path.join(f.dir,"state"));assert.equal(disk.sessions[s.id],undefined);assert.equal(disk.projects[f.project.id],undefined);assert.equal(disk.projects[p2.id],undefined);
});
test("retention is off by default, skips legacy archive, retains active trash with reason and closes its unref timer",async t=>{
  let clock="2026-10-26T00:00:00Z";const f=await fixture(t,{projectMenu:{now:()=>clock,intervalMs:60000},sessionDeletion:{now:()=>clock}}),legacy=(await f.request("POST","/api/projects",{path:f.otherPath,archived:true})).body;
  const file=f.claudeSource(),s=f.relay.createSession({project:f.projectPath,engine:"codex"});assert.equal((await f.request("POST","/api/projects/"+f.project.id+"/trash",{})).status,200);assert.equal(fs.existsSync(file),false);
  const journalFile=path.join(f.dir,"state","session-trash",f.project.trash.operationId+".json"),journal=JSON.parse(fs.readFileSync(journalFile));
  clock="2026-11-30T00:00:00Z";assert.equal((await f.relay.sweepProjectTrash()).clearedProjects,0);assert.equal(f.relay.projectTrashTimerStatus().enabled,false);assert.ok(fs.existsSync(journalFile));assert.ok(f.relay.store.state.sessions[s.id]);
  s.busy=true;assert.equal((await f.request("PATCH","/api/project-trash/settings",{enabled:true,retentionDays:1})).status,200);const blocked=await f.relay.sweepProjectTrash();assert.equal(blocked.blockedProjects.length,1);assert.ok(f.project.trash.blockedReason);assert.equal(f.project.purgedAt,null);assert.equal(legacy.trashedAt,null);assert.equal(legacy.purgedAt,null);assert.equal(f.relay.projectTrashTimerStatus().enabled,true);assert.ok(journal.native[0].manifest.targets.every(target=>fs.existsSync(target.quarantined)));
  s.busy=false;const swept=await f.relay.sweepProjectTrash();assert.equal(swept.scope,"project-session-content");assert.equal(swept.clearedProjects,1);assert.equal(swept.deletedMhSessions,1);assert.equal(swept.nativeSessionsDeleted,1);assert.equal(f.relay.store.state.sessions[s.id],undefined);assert.equal(f.relay.store.state.projects[f.project.id],undefined);assert.equal(fs.existsSync(file),false);assert.equal(fs.existsSync(journalFile),false);assert.ok(journal.native[0].manifest.targets.every(target=>!fs.existsSync(target.quarantined)));assert.equal(legacy.archived,true);assert.equal(legacy.purgedAt,null);assert.ok(f.relay.store.state.projects[legacy.id]);
  await f.relay.close();assert.equal(f.relay.projectTrashTimerStatus().enabled,false);assert.equal(f.relay.projectTrashTimerStatus().closed,true);
});
