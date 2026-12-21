"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { loadState } = require("../lib/store");
const { waitUntil } = require("./helpers");

// Use the application's real HTTP, repository, scheduler, and prompt construction.
// Only the native engine is simulated; no adapter runs a CLI or contacts a provider.
async function fixture(t, { codexTurn } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-capability-acceptance-"));
  let relay, server;
  t.after(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (relay) await relay.close();
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-capability-acceptance-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const scanner = {
    peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
    status: () => ({ scanning: false }), async close() {},
  };
  const vault = createMemoryVault();
  vault.get = () => { throw new Error("Unexpected credential lookup"); };
  const turns = [];
  const starts = [];
  let nextSession = 0;
  relay = createRelay({
    dataDir: path.join(root, "data"), libraryHome: home, libraryEnv: {}, integrationEnv: {},
    mcpSources: [], harnessScanner: scanner, resolveEngines: () => [],
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    git: { run: async () => ({ ok: false }) }, modelSourceVault: vault,
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    createCodex() {
      const threadId = "fixture-thread-" + ++nextSession;
      return {
        async start() {}, async initialize() {},
        async threadStart(params) {
          starts.push({ protocol: "codex", params });
          return { thread: { id: threadId } };
        },
        async threadResume(params) { return { thread: { id: params.threadId } }; },
        async runTurn(params) {
          turns.push({ engine: "codex", prompt: params.input, nativeId: params.threadId, model: params.model });
          if (codexTurn) return codexTurn(params);
          return { status: "completed", completed: { status: "completed" }, executionEnded: true, text: "review complete" };
        },
        async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
      };
    },
    createGrok(options) {
      const nativeId = "fixture-native-" + ++nextSession;
      return {
        initializeResult: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
        async start() {}, async initialize() {}, pickAuthMethod: () => null,
        async sessionNew(params) {
          starts.push({ protocol: "acp", params });
          return { sessionId: nativeId };
        },
        async sessionLoad() { return {}; },
        async sessionPrompt(params) {
          turns.push({ engine: options.engineId, prompt: params.prompt, nativeId: params.sessionId });
          return { stopReason: "end_turn", text: "fixture handoff result " + turns.length, executionEnded: true };
        },
        async close() { return { exited: true, processExitConfirmed: true, cleanupVerified: true }; },
      };
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  for (const engine of ["antigravity", "grok"]) {
    relay.putConnection(engine, { name: "Fixture " + engine, protocol: "acp", command: "fixture-never-executed", enabled: true });
  }
  const first = path.join(root, "first"), second = path.join(root, "second");
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const projects = [first, second].map(project => relay.createProject({ path: project }));
  server = createAppServer({ relay, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  async function request(route, data, expected = 200, method = data === undefined ? "GET" : "POST") {
    const response = await fetch(origin + route, {
      method,
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const result = await response.json();
    if (expected == null) assert.ok(response.ok, JSON.stringify(result));
    else assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  function writeSkill(name, text, project) {
    return request("/api/mh-resources", {
      scope: project ? "project" : "user", ...(project ? { projectId: project.id } : {}),
      kind: "skills", name, expectedRevision: null,
      content: "---\nname: " + name + "\ndescription: synthetic fixture\n---\n" + text,
    }, null);
  }
  async function catalog(project, engine) {
    const binding = { engine, project: project.path };
    await request("/api/capability-catalog/prepare", binding);
    return request("/api/capability-catalog?" + new URLSearchParams(binding));
  }
  return { relay, request, projects, turns, starts, writeSkill, catalog };
}

test("all queued HTTP entry points prepare cold capability catalogs for each free-group recipient", async t => {
  const f = await fixture(t);
  const [project] = f.projects;
  await f.writeSkill("group-check", "Shared group checklist", project);
  const skill = (await f.catalog(project, "codex")).skills.find(row => row.displayName === "group-check");
  assert.ok(skill?.available);
  const { space } = await f.request("/api/spaces", { name: "Review", folders: [project.path], mode: "free", members: [
    { name: "Writer", engine: "antigravity", executionMode: "project" },
    { name: "Reviewer", engine: "codex", executionMode: "project" }
  ] }, 201);
  const session = f.relay.createSession({ project: project.path, spaceId: space.id, engine: "codex" });
  const base = "/api/sessions/" + session.id;
  for (const route of ["/api/tasks", base + "/tasks", base + "/messages"]) {
    f.relay.invalidateCapabilityCatalog();
    const request = { sessionId: session.id, text: "Use the shared checklist", groupBroadcast: true, skillNames: [skill.name], async: true };
    const { task } = await f.request(route, request, 202);
    assert.equal(task.groupTaskIds.length, 2, route);
    await waitUntil(() => !session.busy, 5000);
    assert.deepEqual(task.groupTaskIds.map(id => f.relay.getTask(id).status), ["completed", "completed"]);
  }
  assert.equal(f.turns.length, 6);
});

test("a Codex team member can resubmit the same request with its corrected model after an account refusal", async t => {
  const denied = "fixture-denied", available = "fixture-available";
  const f = await fixture(t, { codexTurn: ({ model }) => {
    if (model === denied) {
      const error = JSON.stringify({ status: 400, error: { code: "model_not_found", subreason: "model_not_in_accessible_catalog" } });
      return { completed: { status: "failed", error: { message: error } }, status: "failed", executionEnded: true };
    }
    assert.equal(model, available);
    return { completed: { status: "completed" }, status: "completed", text: "synthetic review complete", executionEnded: true };
  } });
  const project = f.projects[0].path;
  const member = { id: "m_review01", name: "Reviewer", engine: "codex", model: denied, brief: "Review carefully.", executionMode: "read-only" };
  const { space } = await f.request("/api/spaces", { name: "Synthetic team", folders: [project], members: [member] }, 201);
  const session = await f.request("/api/sessions", { engine: "codex", project, spaceId: space.id, memberId: member.id }, 201);
  const input = { sessionId: session.id, memberId: member.id, text: "Review the original fixture." };
  const submit = async (clientRequestId, expected) => {
    const { task } = await f.request("/api/tasks", { ...input, clientRequestId }, 202);
    await waitUntil(() => !["queued", "running", "starting", "stopping"].includes(f.relay.getTask(task.id).status), 5000);
    const result = await f.request("/api/tasks/" + task.id);
    assert.equal(result.status, expected, JSON.stringify(result));
    return result;
  };
  const failed = await submit("original", "failed");
  const firstSession = await f.request("/api/sessions/" + session.id);
  const refusal = firstSession.messages.find(message => message.role === "agent" && message.taskId === failed.id);
  assert.equal(refusal.errorCode, "MODEL_UNAVAILABLE");
  assert.match(refusal.error, /model_not_in_accessible_catalog/);
  const correction = await f.request("/api/spaces/" + space.id, {
    expectedRevision: space.revision, members: [{ ...space.members[0], model: available }],
  }, 200, "PATCH");
  assert.equal(correction.space.members[0].model, available);
  const frozenRetry = await f.request("/api/tasks/" + failed.id + "/resume", {}, 409);
  assert.equal(frozenRetry.code, "MODEL_UNAVAILABLE");
  assert.deepEqual(f.turns.map(turn => turn.model), [denied]);
  const fixed = await submit("corrected", "completed");
  assert.equal(fixed.input.model, available);
  assert.deepEqual(f.turns.map(turn => turn.model), [denied, available]);
  assert.equal(f.turns[0].nativeId, f.turns[1].nativeId);
  const prompt = f.turns[1].prompt.filter(block => block.type === "text").map(b => b.text).join("\n");
  assert.ok(prompt.includes(member.brief + "\n\n" + input.text));
  assert.equal((await f.request("/api/tasks/" + failed.id)).status, "failed");
});

test("Antigravity ACP hands its result to Codex once via the workflow API, without forwarding an incompatible MCP", async t => {
  const f = await fixture(t);
  const [project] = f.projects;
  const session = f.relay.createSession({ project: project.path, engine: "antigravity", executionMode: "full" });
  const name = "research-feed";
  await f.request("/api/mcp", { name, transport: "sse", url: "https://fixture.invalid/research" });
  const request = { sessionId: session.id, clientRequestId: "cross-protocol-retry", autoStart: true,
    goal: "Review the evidence", steps: [
      { engine: "antigravity", text: "Collect evidence from the feed", executionMode: "full", requirements: { mcpServerNames: [name] } },
      { engine: "codex", text: "Review the evidence already collected", executionMode: "read-only", requirements: {} },
    ] };
  const invalid = structuredClone(request);
  invalid.steps[1].requirements.mcpServerNames = [name];
  const rejected = await f.request("/api/workflows", invalid, 400);
  assert.match(rejected.error, /步骤 2.*research-feed/);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0);
  assert.equal(f.turns.length, 0);

  const [created, repeated] = await Promise.all([
    f.request("/api/workflows", request, 201), f.request("/api/workflows", request, 201),
  ]);
  assert.equal(created.id, repeated.id);
  await waitUntil(() => f.relay.getWorkflow(created.id).status !== "running", 10000);
  const finished = f.relay.getWorkflow(created.id);
  assert.equal(finished.status, "completed", JSON.stringify(finished));
  f.relay.removeMcp(name);
  assert.equal((await f.request("/api/workflows", request, 201)).id, created.id);
  await f.request("/api/workflows", { ...request, goal: "A different workflow" }, 409);
  assert.deepEqual(f.turns.map(turn => turn.engine), ["antigravity", "codex"]);
  assert.equal(Object.keys(f.relay.store.state.tasks).length, 2);
  assert.deepEqual(f.starts.map(start => start.protocol), ["acp", "codex"]);
  assert.ok(f.starts[0].params.mcpServers.some(server => server.name === name && server.type === "sse"));
  assert.equal(f.starts[1].params.config?.["mcp_servers." + name], undefined);
  assert.ok(f.turns[0].nativeId);
  assert.ok(f.turns[1].nativeId);
  assert.notEqual(f.turns[0].nativeId, f.turns[1].nativeId);
  const review = f.turns[1].prompt.filter(block => block.type === "text").map(block => block.text).join("\n");
  assert.equal(review.split("fixture handoff result 1").length - 1, 1, "include the producer result exactly once");
});

test("a newly created project Skill reaches two different team engines from the slash catalog selection", async t => {
  const f = await fixture(t);
  const [project] = f.projects;
  const marker = "Verify the violet acceptance fixture.";
  await f.writeSkill("verify-fixture", marker, project);
  const catalog = await f.catalog(project, "antigravity");
  const skill = catalog.skills.find(item => item.displayName === "verify-fixture");
  assert.ok(skill?.name, "the slash catalog exposes a selectable Skill");
  assert.deepEqual((await f.request("/api/skills/imported")).skills, []);
  const session = f.relay.createSession({ project: project.path, engine: "antigravity", executionMode: "full" });
  await f.catalog(project, "grok");
  const requirements = { skillNames: [skill.name], mcpServerNames: [] };
  const workflow = await f.request("/api/workflows", { sessionId: session.id, autoStart: true,
    goal: "Verify the fixture and its handoff",
    steps: [
      { engine: "antigravity", text: "Collect evidence", executionMode: "full", requirements },
      { engine: "grok", role: "Reviewer", text: "Review evidence", executionMode: "read-only", requirements },
      { engine: "grok", role: "Editor", text: "Summarize the previous result", executionMode: "read-only", requirements: { skillNames: [], mcpServerNames: [] } },
    ],
  }, 201);
  await waitUntil(() => f.relay.getWorkflow(workflow.id).status !== "running", 10000);
  const final = f.relay.getWorkflow(workflow.id);
  assert.equal(final.status, "completed", JSON.stringify(final));
  assert.deepEqual(f.turns.map(turn => turn.engine), ["antigravity", "grok", "grok"]);
  const hasSkillText = turn => turn.prompt.some(block => block.type === "text" && block.text.includes(marker));
  assert.deepEqual(f.turns.map(hasSkillText), [true, true, false]);
  assert.ok(f.turns[2].prompt.some(block => block.type === "text" && block.text.includes("fixture handoff result 2")),
    "a step that does not require the tool still receives the previous member's result");
  assert.deepEqual((await f.request("/api/skills/imported")).skills, []);
});

test("a saved team template dispatches its space members and step requirements by teamId and goal", async t => {
  const f = await fixture(t), [project] = f.projects;
  const researcher = { id: "m_research", name: "Researcher", engine: "antigravity", executionMode: "full", brief: "RESEARCHER_BRIEF" };
  const reviewer = { id: "m_reviewer", name: "Reviewer", engine: "codex", model: "review-model", brief: "REVIEWER_BRIEF" };
  const spaceBody = { name: "Research team", folders: [project.path] };
  const { space } = await f.request("/api/spaces", { ...spaceBody, members: [researcher, reviewer] }, 201);
  await f.writeSkill("research-guide", "RESEARCH_GUIDE_INSTRUCTIONS", project);
  const catalog = await f.catalog(project, researcher.engine);
  const guide = catalog.skills.find(skill => skill.displayName === "research-guide");
  assert.ok(guide?.name);
  const teamId = "two-members";
  const requirements = [{ skillNames: [guide.name], mcpServerNames: [] }, { skillNames: [], mcpServerNames: [] }];
  const steps = [researcher, reviewer].map((member, i) => ({
    engine: "codex", role: member.name, memberId: member.id,
    instruction: member.name + " instruction", requirements: requirements[i],
  }));
  await f.request("/api/settings", { teams: [{ id: teamId, name: "Member template", steps }] }, 200, "PATCH");
  const settings = loadState(f.relay.store.dataDir).settings;
  const reloaded = settings.teams.find(team => team.id === teamId);
  assert.deepEqual(reloaded.steps.map(step => step.memberId), [researcher.id, reviewer.id]);
  assert.deepEqual(reloaded.steps.map(step => step.memberSpaceId), [space.id, space.id]);
  assert.deepEqual(reloaded.steps.map(step => step.requirements), requirements);

  const { space: other } = await f.request("/api/spaces", { ...spaceBody, name: "Other team",
    members: [{ ...researcher, engine: "codex", brief: "FOREIGN_PROFILE" }, reviewer] }, 201);
  await f.request("/api/settings", { teams: [{ id: teamId, name: "Renamed team", steps }] }, 200, "PATCH");
  assert.deepEqual((await f.request("/api/settings")).teams[0].steps.map(step => step.memberSpaceId), [space.id, space.id]);
  const payload = { teamId, goal: "Review this fixture", autoStart: true };
  const foreign = f.relay.createSession({ project: project.path, spaceId: other.id, engine: "codex" });
  const rejected = await f.request("/api/workflows", { ...payload, sessionId: foreign.id }, 400);
  assert.match(rejected.error, /成员/);
  const ambiguous = await f.request("/api/workflows", { sessionId: foreign.id, autoStart: true,
    steps: [{ engine: "codex", text: "Unscoped", memberId: researcher.id }] }, 400);
  assert.match(ambiguous.error, /空间/);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 0);
  const unbound = await f.request("/api/workflows", { sessionId: foreign.id,
    steps: [{ engine: "codex", text: "Generic step" }] }, 201);
  assert.equal(unbound.steps[0].memberId, undefined);
  assert.equal(Object.keys(f.relay.store.state.workflows).length, 1);
  assert.equal(f.turns.length, 0);

  const owner = f.relay.createSession({ project: project.path, spaceId: space.id, engine: "codex" });
  const created = await f.request("/api/workflows", { ...payload, sessionId: owner.id }, 201);
  await waitUntil(() => f.relay.getWorkflow(created.id).status !== "running", 10000);
  const finished = f.relay.getWorkflow(created.id);
  assert.equal(finished.status, "completed", JSON.stringify(finished));
  assert.deepEqual(finished.steps.map(step => step.memberId), [researcher.id, reviewer.id]);
  assert.deepEqual(finished.steps.map(step => step.requirements), requirements);
  assert.deepEqual(f.turns.map(turn => turn.engine), ["antigravity", "codex"]);
  assert.equal(f.turns[1].model, "review-model");
  const [research, review] = f.turns.map(turn => turn.prompt.filter(part => part.type === "text").map(part => part.text).join("\n"));
  assert.match(research, /RESEARCHER_BRIEF/);
  assert.match(research, /RESEARCH_GUIDE_INSTRUCTIONS/);
  assert.match(review, /REVIEWER_BRIEF/);
  assert.match(review, /fixture handoff result 1/);
  assert.doesNotMatch(review, /RESEARCH_GUIDE_INSTRUCTIONS/);
  assert.ok(!f.turns[1].prompt.some(part => part.type === "skill"));
});

test("a user Skill is shared and a project Skill cannot be dispatched from another project's session", async t => {
  const f = await fixture(t);
  const [first, second] = f.projects;
  await f.writeSkill("shared-fixture", "user scope");
  await f.writeSkill("private-fixture", "private project instructions", first);
  const source = await f.catalog(first, "grok");
  const target = await f.catalog(second, "grok");
  assert.ok(source.skills.some(item => item.displayName === "shared-fixture"));
  assert.ok(target.skills.some(item => item.displayName === "shared-fixture"));
  const token = source.skills.find(item => item.displayName === "private-fixture")?.name;
  assert.ok(token);
  assert.ok(!target.skills.some(item => item.displayName === "private-fixture"));
  const foreign = f.relay.createSession({ project: second.path, engine: "grok" });
  await assert.rejects(f.relay.send(foreign.id, "Run selected skill", { skillNames: [token] }), { statusCode: 409 });
  assert.equal(f.turns.length, 0);
});

test("editing a Skill invalidates a warm selection before dispatch", async t => {
  const f = await fixture(t), [project] = f.projects;
  const created = await f.writeSkill("revision-fixture", "original instructions", project);
  const original = (await f.catalog(project, "grok")).skills.find(item => item.displayName === "revision-fixture");
  assert.ok(original?.name);
  await f.request("/api/mh-resources", {
    scope: "project", projectId: project.id, kind: "skills", name: "revision-fixture",
    expectedRevision: created.item.revision,
    content: "---\nname: revision-fixture\ndescription: synthetic fixture\n---\nreplacement instructions",
  });
  const replacement = (await f.catalog(project, "grok")).skills.find(item => item.displayName === "revision-fixture");
  assert.ok(replacement?.name);
  assert.notEqual(replacement.name, original.name);
  const session = f.relay.createSession({ project: project.path, engine: "grok" });
  await assert.rejects(f.relay.send(session.id, "Run original selection", { skillNames: [original.name] }), { statusCode: 409 });
  assert.equal(f.turns.length, 0);
});
