"use strict";

// Real pinned SDK and actual Relay scheduler/managed host; every provider
// response is synthetic and fetch is injected. No external model or auth scan.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../../app/lib/relay");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-managed-model";
const compatible = detectPiRuntime(runtimePath).compatible;
const delta = (value, finish_reason = null) => ({ id: "managed-fixture", choices: [{ index: 0, delta: value, finish_reason }] });
const sse = rows => new Response(rows.map(row => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } });
const calls = entries => sse([delta({ tool_calls: entries.map(([id, name, args], index) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } })) }), delta({}, "tool_calls")]);
const answer = content => sse([delta({ content }), delta({}, "stop")]);
async function until(check) {
  for (let i = 0; i < 1500; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.ok(check(), "managed SDK round did not settle");
}
async function fixture(t, config = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-managed-wire-")), project = path.join(root, "project");
  await fs.mkdir(project);
  const source = { id: "managed-fixture", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: MODEL, reasoning: { mode: "disabled" }, input: ["text"] }] };
  const sources = { get: id => id === source.id ? source : null, resolve: async () => ({ ...source, apiKey: "synthetic-managed-key" }),
    getModels: async () => source.models, list: async () => [] };
  const scanner = { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const adapters = [], payloads = [];
  const relay = createRelay({ dataDir: path.join(root, "data"), modelSources: sources,
    resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(root, "home"),
    createCodex: () => { throw new Error("NO_NATIVE_ENGINE"); }, createGrok: () => { throw new Error("NO_NATIVE_ENGINE"); },
    createPi: options => {
      const index = adapters.length;
      const adapter = new PiSdkAdapter({ ...options, runtimePath, recoveryTransport: { fetch: async (_url, init) => {
        const payload = JSON.parse(init.body); payloads.push({ index, payload });
        return config.fetch(index, payload, payloads.filter(row => row.index === index).length);
      } } });
      if (config.suppressChildDeltas && index === 1) {
        const receive = adapter._sdkEvent.bind(adapter);
        adapter._sdkEvent = event => { if (event.assistantMessageEvent?.type !== "text_delta") receive(event); };
      }
      if (config.injectSecondChildFailure && index === 2) adapter.sessionPrompt = async () => {
        throw Object.assign(new Error("CONTROLLED_CHILD_RUNTIME_FAILURE"), { errorInfo: { category: "runtime", retryable: false, executionEnded: true } });
      };
      adapters.push(adapter); return adapter;
    },
  });
  relay.patchSettings({ maxConcurrentTasks: 1, maxConcurrentPerEngine: 1, autoCollectArtifacts: false });
  const parent = relay.createSession({ engine: "pi", project, model: MODEL, executionMode: "project",
    sourceConnectionId: source.id, sourceConnectionRevision: source.revision });
  t.after(async () => {
    await relay.close();
    const absolute = await fs.realpath(root), temporary = await fs.realpath(os.tmpdir());
    assert.equal(path.dirname(absolute), temporary); assert.match(path.basename(absolute), /^mh-managed-wire-/);
    await fs.rm(absolute, { recursive: true, force: true });
  });
  const run = async () => {
    const task = relay.enqueueTask({ sessionId: parent.id, text: "Use your registered managed tools for these synthetic checks.", engine: "pi" });
    await until(() => ["completed", "failed", "interrupted"].includes(relay.getTask(task.id).status));
    return relay.getTask(task.id);
  };
  return { root, relay, parent, source, adapters, payloads, run };
}

test("fixed SDK receives schemas, delegates two real managed tasks, and consumes success plus injected failure", { skip: !compatible }, async t => {
  const f = await fixture(t, { injectSecondChildFailure: true, suppressChildDeltas: true, fetch(index, payload, count) {
    const names = payload.tools.map(tool => tool.function.name);
    if (index === 0 && count === 1) {
      for (const name of ["mh_plan_read", "mh_plan_write", "mh_spawn_agent", "mh_wait_agents", "mh_delegate_tasks"]) assert.ok(names.includes(name), name);
      const schema = payload.tools.find(tool => tool.function.name === "mh_delegate_tasks").function.parameters;
      assert.equal(schema.additionalProperties, false); assert.equal(schema.properties.tasks.maxItems, 32);
      return calls([["plan-call", "mh_plan_write", { steps: [{ step: "Read both independent results", status: "in_progress" }], expectedRevision: 0 }],
        ["batch-call", "mh_delegate_tasks", { tasks: [{ title: "A", instruction: "Return SUCCESS_FROM_CHILD_A" }, { title: "B", instruction: "Exercise controlled runtime failure" }] }]]);
    }
    if (index === 1) {
      for (const name of ["mh_spawn_agent", "mh_wait_agents", "mh_delegate_tasks"]) assert.equal(names.includes(name), false, "children cannot recursively delegate");
      assert.ok(names.includes("mh_plan_write"));
      return answer("SUCCESS_FROM_CHILD_A");
    }
    assert.equal(index, 0); assert.equal(count, 2);
    const results = payload.messages.filter(message => message.role === "tool");
    const joined = JSON.stringify(results);
    assert.match(joined, /SUCCESS_FROM_CHILD_A/); assert.match(joined, /CONTROLLED_CHILD_RUNTIME_FAILURE/);
    assert.match(joined, /completed/); assert.match(joined, /failed/);
    return answer("A completed; B failed at its controlled runtime boundary.");
  } });
  const task = await f.run();
  assert.equal(task.status, "completed", task.error);
  assert.equal(f.payloads.length, 3, "parent start, real SDK child A, parent followup; injected child B sends no request");
  assert.deepEqual(f.payloads.map(row => row.index), [0, 1, 0]);
  const children = Object.values(f.relay.store.state.sessions).filter(session => session.parentSessionId === f.parent.id);
  assert.equal(children.length, 2); assert.equal(new Set(children.map(child => child.id)).size, 2);
  for (const child of children) {
    assert.equal(child.executionMode, f.parent.executionMode); assert.equal(child.executionMode, "project");
    assert.equal(child.project, f.parent.project);
    assert.equal(child.engine, "pi"); assert.equal(child.model, MODEL);
    assert.equal(child.sourceConnectionId, f.source.id); assert.equal(child.sourceConnectionRevision, f.source.revision);
  }
  const childStates = children.map(child => child.messages.filter(message => message.role === "agent").at(-1).status).sort();
  assert.deepEqual(childStates, ["completed", "failed"]);
  assert.equal(f.parent.managedPlan.steps[0].step, "Read both independent results");
  assert.ok(f.parent.messages.some(message => message.execution?.plan?.steps?.some(step => step.step === "Read both independent results")));
  assert.equal(f.adapters[0].capabilities.managedSubagents, true);
  assert.equal(f.adapters[1].capabilities.managedSubagents, false);
  const childEvents = f.adapters[1].events.map(event => event.params.normalized);
  assert.equal(childEvents.some(event => event.kind === "message_delta"), false);
  assert.equal(childEvents.find(event => event.kind === "message_snapshot")?.text, "SUCCESS_FROM_CHILD_A");
});

test("fixed SDK plan replace, equal-length rename, clear and stale CAS remain actual host facts", { skip: !compatible }, async t => {
  const f = await fixture(t, { fetch(_index, payload, count) {
    if (count === 1) return calls([["plan-a", "mh_plan_write", { steps: [{ step: "Alpha", status: "in_progress" }], expectedRevision: 0 }]]);
    if (count === 2) return calls([["plan-b", "mh_plan_write", { steps: [{ step: "Bravo", status: "in_progress" }], expectedRevision: 1 }]]);
    if (count === 3) return calls([["plan-stale", "mh_plan_write", { steps: [{ step: "WRONG", status: "completed" }], expectedRevision: 1 }]]);
    if (count === 4) {
      assert.match(JSON.stringify(payload.messages.filter(message => message.role === "tool").at(-1)), /revision|版本|冲突|CAS|改变/i);
      return calls([["plan-clear", "mh_plan_write", { steps: [], expectedRevision: 2 }]]);
    }
    return answer("Plan cleared after rejecting the stale revision.");
  } });
  const task = await f.run(); assert.equal(task.status, "completed", task.error);
  assert.equal(f.parent.managedPlan.revision, 3); assert.deepEqual(f.parent.managedPlan.steps, []);
  assert.deepEqual(f.parent.messages.filter(message => message.role === "agent").at(-1).execution.plan.steps, []);
  const planEvents = f.adapters[0].events.map(event => event.params.normalized).filter(event => event.kind === "plan_updated");
  assert.deepEqual(planEvents.map(event => event.plan.steps[0]?.step ?? ""), ["Alpha", "Bravo", ""]);
});

test("resumed existing Pi session via sessionLoad retains full managed delegation and readAgentResult tools", { skip: !compatible }, async t => {
  let turnNumber = 0;
  const f = await fixture(t, { fetch(index, payload, count) {
    const names = payload.tools.map(tool => tool.function.name);
    if (turnNumber === 1) {
      assert.equal(index, 0);
      assert.ok(names.includes("mh_delegate_tasks"));
      assert.ok(names.includes("mh_read_agent_result"));
      return answer("First turn answered directly without mechanical delegation.");
    }
    // Turn 2 after _closeRuntime: adapters[1] is the resumed parent (sessionLoad), adapters[2] is its child!
    if (index === 1 && count === 1) {
      for (const name of ["mh_plan_read", "mh_plan_write", "mh_spawn_agent", "mh_wait_agents", "mh_delegate_tasks", "mh_read_agent_result"]) {
        assert.ok(names.includes(name), `resumed session missing ${name}`);
      }
      return calls([["resumed-delegate", "mh_delegate_tasks", { tasks: [{ title: "Resumed Audit", role: "explore", instruction: "Inspect after sessionLoad" }] }]]);
    }
    if (index === 2) {
      return answer("## 结论\nResumed child succeeded\n\n## 成果\n- Verified sessionLoad");
    }
    return answer("Resumed parent consumed child result.");
  } });
  turnNumber = 1;
  const first = await f.run();
  assert.equal(first.status, "completed", first.error);
  // Force close cached runtime so Turn 2 exercises real sessionLoad on an existing Pi session!
  await f.relay._closeRuntime(f.parent.id);
  f.payloads.length = 0;
  turnNumber = 2;
  const second = await f.run();
  assert.equal(second.status, "completed", second.error);
  const parentMsg = f.parent.messages.filter(m => m.role === "agent").at(-1);
  assert.equal(parentMsg.resolvedModel?.source, "engine-reported");
  const collabItem = parentMsg.execution.items.find(it => it.name === "mh_delegate_tasks");
  assert.equal(collabItem?.collaboration?.source, "pi-managed");
  assert.equal(collabItem?.collaboration?.children?.[0]?.role, "explore");
  assert.equal(collabItem?.collaboration?.children?.[0]?.status, "completed");
});
