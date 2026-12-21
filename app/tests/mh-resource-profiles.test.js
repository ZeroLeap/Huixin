"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachMhResourceFiles } = require("../lib/mh-resource-files");
const { getResourceProfiles, applyDefaultPrompt } = require("../lib/mh-resource-profiles");
const { prepareSpaceInput } = require("../lib/spaces");
const vm = require("node:vm");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-resource-profiles-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projects = ["alpha", "beta"].map(id => ({ id, path: path.join(root, id) }));
  for (const project of projects) fs.mkdirSync(project.path);
  const relay = { listProjects: () => ({ projects }), getSession: () => ({ project: projects[0].path }) };
  attachMhResourceFiles(relay, { libraryHome: root });
  return { relay, projects };
}

test("file prompts are discoverable by project without reading bodies; same-named personal and project resources keep separate identities", t => {
  const { relay, projects: [alpha, beta] } = fixture(t);
  for (const [scope, projectId, content] of [["project", alpha.id, "Alpha instructions"], ["project", beta.id, "Beta instructions"], ["user", null, "Personal instructions"]]) {
    relay.writeMhResource({ scope, projectId, kind: "prompts", name: "design", content, expectedRevision: null });
  }
  const profiles = getResourceProfiles(relay, { sessionId: "chat" });
  assert.equal(profiles.prompts.length, 2);
  assert.equal(new Set(profiles.prompts.map(p => p.id)).size, 2);
  assert.ok(profiles.prompts.every(p => p.prompt === undefined && p.cmd === "/design"));
  const selected = profiles.prompts.find(p => p.scope === "project");
  assert.equal(getResourceProfiles(relay, { ...selected, sessionId: "chat" }).prompt, "Alpha instructions");
  assert.throws(() => getResourceProfiles(relay, { ...selected, project: beta.path }), /其他项目/);
  assert.throws(() => getResourceProfiles(relay, { project: beta.path, sessionId: "chat" }), /不匹配/);
  assert.equal(getResourceProfiles(relay).prompts.length, 1);
});

test("selected role is read for the bound project when dispatching and changed revisions require reselection", t => {
  const { relay, projects: [alpha, beta] } = fixture(t);
  const write = { scope: "project", projectId: alpha.id, kind: "agents", name: "reviewer", content: "Check accessibility." };
  const saved = relay.writeMhResource({ ...write, expectedRevision: null }).item;
  const member = { id: "m_review1", engine: "codex", brief: "Return findings.", resourceRole: {
    scope: "project", projectId: alpha.id, name: saved.name, revision: saved.revision } };
  relay.store = { state: { spaces: { team: { members: [member], mode: "mention" } } } };
  const session = { spaceId: "team", project: alpha.path, memberId: member.id };
  assert.equal(prepareSpaceInput(relay, session, { text: "Review this." }).text,
    "Check accessibility.\n\nReturn findings.\n\nReview this.");
  assert.throws(() => prepareSpaceInput(relay, { ...session, project: beta.path }, {}), /其他项目/);
  relay.writeMhResource({ ...write, content: "Updated role.", expectedRevision: saved.revision });
  assert.throws(() => prepareSpaceInput(relay, session, { text: "Review." }), /角色文件已变化/);
});

test("composer metadata requests coalesce within a binding and invalidated in-flight reads cannot restore an obsolete catalog", async () => {
  const requests = [], listeners = {};
  const noop = () => {};
  const MH = { emit: noop, on: (name, fn) => { listeners[name] = fn; }, api: {
    qs: values => "?" + new URLSearchParams(Object.entries(values).filter(([, v]) => v != null)),
    get: route => new Promise(resolve => requests.push({ route, resolve })),
  } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/model.js"), "utf8"), {
    window: { MH }, document: { addEventListener: noop }, localStorage: { getItem: () => null },
    setTimeout: noop, clearTimeout: noop, setInterval: noop, clearInterval: noop, console });
  const model = MH.model, before = model.loadResourceProfiles("alpha", "sessionA");
  assert.equal(model.loadResourceProfiles("alpha", "sessionA"), before);
  listeners.resourceFilesChanged();
  const after = model.loadResourceProfiles("alpha", "sessionA");
  const fresh = { prompts: [{ id: "new" }], roles: [] };
  requests[1].resolve(fresh); await after;
  requests[0].resolve({ prompts: [], roles: [] }); await before;
  assert.equal(model.resourceProfiles("alpha", "sessionA"), fresh);
  assert.equal(model.resourceProfiles("beta", "sessionA").prompts.length, 0);
});

test("default lookup checks only the registered project and allowed personal file, skips commands and preserves explicit read errors", t => {
  const { relay, projects: [alpha, beta] } = fixture(t);
  relay.writeMhResource({ scope: "user", kind: "prompts", name: "default", content: "personal default", expectedRevision: null });
  const projectFile = relay.writeMhResource({ scope: "project", projectId: alpha.id, kind: "prompts", name: "default", content: "project default", expectedRevision: null }).item;
  const render = (directory, flags = {}) => applyDefaultPrompt(relay, directory, { content: "work", personalDefaults: true, ...flags }, "work");
  assert.match(render(alpha.path), /project default/);
  assert.doesNotMatch(render(alpha.path), /personal default/);
  assert.match(render(beta.path), /personal default/);
  fs.unlinkSync(projectFile.path);
  assert.match(render(alpha.path), /personal default/);
  assert.equal(render(alpha.path, { content: "personal default\nwork" }), "work");
  alpha.archived = true;
  relay.listMhResources = () => { throw Error("default lookup must not enumerate files"); };
  relay.readMhResource = () => { throw Object.assign(Error("resource access denied"), { code: "EACCES" }); };
  assert.equal(render(alpha.path, { personalDefaults: false }), "work");
  assert.equal(render(beta.path, { nativeCommand: true }), "work");
  assert.equal(render(beta.path, { command: {} }), "work");
  assert.throws(() => render(beta.path), /resource access denied/);
});

test("a regular relay turn reads the current default without changing the stored user message", async t => {
  const { createRelay } = require("../lib/relay");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-default-turn-"));
  const projectDir = path.join(root, "project");
  fs.mkdirSync(projectDir);
  const turns = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), libraryHome: root, resolveEngines: () => [],
    skillRoots: [], mcpSources: [], integrationEnv: {}, artifactTimer: false, schedules: { timer: false },
    nativeHistory: { home: root, roots: { codex: [], grok: [], claude: [], kimi: [], dsh: [], pi: [] } },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    createCodex: () => ({ async start() {}, async initialize() {}, async close() {},
      async threadStart() { return { thread: { id: "fake_thread" } }; }, async threadResume() {},
      async runTurn(input) {
        turns.push(input);
        return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "t" + turns.length };
      } }),
  });
  t.after(async () => { await relay.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const project = relay.createProject({ path: projectDir });
  const session = relay.createSession({ project: projectDir, engine: "codex" });
  const definition = { scope: "project", projectId: project.id, kind: "prompts", name: "default" };
  const first = relay.writeMhResource({ ...definition, expectedRevision: null, content: "Always include acceptance criteria." }).item;
  await relay.send(session.id, "Build a form.");
  assert.match(turns[0].text, /Always include acceptance criteria/);
  assert.equal(session.messages.find(m => m.role === "user").text, "Build a form.");
  const edited = relay.writeMhResource({ ...definition, expectedRevision: first.revision, content: "Use revised criteria." }).item;
  await relay.send(session.id, "Check the form.");
  assert.match(turns[1].text, /Use revised criteria/);
  assert.doesNotMatch(turns[1].text, /Always include/);
  fs.unlinkSync(edited.path);
  await relay.send(session.id, "Summarize.");
  assert.doesNotMatch(turns[2].text, /revised criteria|项目默认提示词/);
  const member = { id: "m_review1", name: "Reviewer", role: "Reviewer", brief: "Inspect file changes.", engine: "codex", executionMode: "read-only" };
  const { space } = relay.createSpace({ name: "Review team", folders: [projectDir], mode: "mention", members: [member] });
  const memberSession = relay.createSession({ project: projectDir, engine: "codex", spaceId: space.id, memberId: member.id, executionMode: "read-only" });
  relay.writeMhResource({ scope: "user", kind: "prompts", name: "default", content: "Personal defaults.", expectedRevision: null });
  await relay.send(memberSession.id, "Review output.");
  assert.match(turns[3].text, /Personal defaults\.[\s\S]*Inspect file changes\.[\s\S]*Review output\./);
});
