"use strict";

// Synthetic Relay history only. The sole child process is our own MH MCP
// bridge under this checkout; no native CLI, authentication or provider runs.
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { spawn } = require("node:child_process");
const { createRelay } = require("../lib/relay");
const { planExecutionEvidence } = require("../lib/context-evidence");
const { createMemoryVault } = require("../lib/model-sources");
const { PiSdkAdapter, detectPiRuntime } = require("../../probes/adapters/pi-sdk");

const REPO = path.resolve(__dirname, "../..");
const MCP_SCRIPT = path.join(REPO, "app/lib/context-evidence-mcp.js");
const PI_RUNTIME = path.join(REPO, "runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const OLD = "SYNTHETIC_ORIGINAL_CONTEXT_EVIDENCE";

async function within(promise, milliseconds = 10000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error("Isolated evidence operation timed out")), milliseconds); })]); }
  finally { clearTimeout(timer); }
}

function ownedMcp(descriptor) {
  assert.equal(descriptor.command, process.execPath);
  assert.deepEqual(descriptor.args, [MCP_SCRIPT]);
  assert.deepEqual(Object.keys(descriptor.env).sort(), ["MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN", "MH_CONTEXT_EVIDENCE_BRIDGE_URL"]);
  const address = new URL(descriptor.env.MH_CONTEXT_EVIDENCE_BRIDGE_URL);
  assert.equal(address.protocol, "http:"); assert.equal(address.hostname, "127.0.0.1");
  assert.equal(address.pathname, "/context-evidence");
  const child = spawn(descriptor.command, descriptor.args, {
    windowsHide: true,
    // Do not inherit provider credentials, CLI homes or authentication variables.
    env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...descriptor.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const requests = new Map();
  let sequence = 0, buffered = "", exited = false, closing;
  const rejectPending = () => { for (const request of requests.values()) request.reject(Error("Owned MCP bridge disconnected")); requests.clear(); };
  const exit = new Promise(resolve => {
    child.once("error", () => { exited = true; rejectPending(); resolve({ error: true }); });
    child.once("close", (code, signal) => { exited = true; rejectPending(); resolve({ code, signal }); });
  });
  child.stdin.on("error", rejectPending);
  child.stderr.resume();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffered += chunk;
    if (Buffer.byteLength(buffered) > 65536) { rejectPending(); return; }
    let end;
    while ((end = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, end); buffered = buffered.slice(end + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch (_) { rejectPending(); continue; }
      const pending = requests.get(message.id);
      if (!pending) continue;
      requests.delete(message.id);
      if (message.error) pending.reject(Error("Owned MCP bridge rejected the request")); else pending.resolve(message.result);
    }
  });
  return {
    async request(method, params = {}) {
      assert.equal(exited, false, "only the owned live bridge receives requests");
      const id = ++sequence;
      const result = new Promise((resolve, reject) => requests.set(id, { resolve, reject }));
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      try { return await within(result); } finally { requests.delete(id); }
    },
    close() {
      if (closing) return closing;
      closing = (async () => {
        if (!exited) child.stdin.end();
        let result;
        try { result = await within(exit); }
        catch (error) { if (!exited) child.kill(); await within(exit); throw error; }
        assert.equal(result.error, undefined, "the owned bridge launched successfully");
        assert.equal(result.code, 0, "EOF detached and exited our MCP bridge");
      })();
      return closing;
    },
  };
}

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-context-runtime-test-"));
  const project = path.join(root, "project"); await fs.mkdir(project);
  const rows = [{ id: "codex", found: true }, { id: "grok", found: true }];
  let scans = 0, credentialReads = 0;
  const vault = createMemoryVault();
  vault.get = async () => { credentialReads++; throw Error("NO_REAL_CREDENTIALS"); };
  const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {}, async close() {},
    async commandFor() { return "synthetic-never-executed"; }, async scan() { scans++; throw Error("NO_REAL_SCAN"); } };
  let relay;
  try {
    relay = createRelay({ dataDir: path.join(root, "data"), artifactTimer: false, skillRoots: [], mcpSources: [], integrationEnv: {},
      resolveEngines: () => rows, engineScanner: scanner, harnessScanner: scanner, modelSourceVault: vault,
      nativeHistory: { home: path.join(root, "empty-home"), env: {}, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      libraryHome: path.join(root, "empty-home"), schedules: { timer: false }, projectMenu: { timer: false }, ...overrides });
  } catch (error) {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-context-runtime-test-/);
    await fs.rm(root, { recursive: true, force: true }); throw error;
  }
  relay.patchSettings({ autoCollectArtifacts: false, shareContext: true });
  t.after(async () => {
    try { await relay.close(); }
    finally {
      assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.match(path.basename(root), /^mh-context-runtime-test-/);
      await fs.rm(root, { recursive: true, force: true });
      assert.equal(scans, 0); assert.equal(credentialReads, 0);
    }
  });
  return { root, project, relay };
}

const sourceMessage = id => ({ id, role: "agent", engine: "grok", status: "completed", taskId: "synthetic-source-task",
  text: "Consult the recorded tool result.", execution: { items: [{ id: "synthetic-source-call", status: "failed", output: OLD.repeat(1000) }] } });
const done = turnId => ({ status: "completed", completed: { status: "completed" }, text: "Synthetic work completed.", turnId, executionEnded: true });

test("a native descriptor without an attached MCP tool cannot mark partial evidence delivered", async t => {
  let configured = false;
  const { relay, project } = await fixture(t, { createCodex: () => ({ async start() {}, async initialize() {}, async close() { return { cleanupVerified: true }; },
    async threadStart(params) { configured = Boolean(params.config?.["mcp_servers.mh_context_evidence"]); return { thread: { id: "synthetic-native" } }; },
    async runTurn() { return done("synthetic-turn"); } }) });
  const session = relay.createSession({ project, engine: "grok", executionMode: "read-only" });
  session.messages = [sourceMessage("synthetic-old-message")];
  await relay.send(session.id, "Continue the synthetic task.", { engine: "codex" });
  const coverage = session.messages.at(-1).contextTransfer.executionEvidence;
  assert.equal(configured, true, "the adapter received configuration but never consumed it");
  assert.equal(coverage.modelRetrievalAvailable, false); assert.equal(coverage.projectionComplete, false);
  assert.equal(session.messages[0].deliveredEngines?.includes("codex") || false, false);
  assert.equal(session.contextCursors.codex, undefined, "unrecoverable partial evidence cannot advance the context cursor");
});

test("Relay native configuration starts the owned MCP schema and reads exact evidence; EOF disables the next turn", async t => {
  let bridge, actualPrompt, calls = 0, listed = false;
  const { relay, project } = await fixture(t, { createCodex: () => ({ async start() {}, async initialize() {},
    async close() { if (bridge) await bridge.close(); return { cleanupVerified: true }; },
    async threadStart(params) {
      bridge = ownedMcp(params.config["mcp_servers.mh_context_evidence"]);
      await bridge.request("initialize", { protocolVersion: "2025-06-18" });
      const tools = await bridge.request("tools/list");
      assert.equal(tools.tools[0].name, "mh_read_context_evidence"); listed = true;
      return { thread: { id: "synthetic-native" } };
    },
    async runTurn(params) {
      actualPrompt = params.text;
      if (++calls === 1) {
        const reference = actualPrompt.match(/mh-context-evidence:\?[^\s]+/)[0];
        const index = await bridge.request("tools/call", { name: "mh_read_context_evidence", arguments: { reference, limit: 8192 } });
        assert.equal(index.isError, false); assert.equal(index.structuredContent.kind, "message");
        const precise = JSON.parse(index.structuredContent.text).toolCalls[0].reference;
        const page = await bridge.request("tools/call", { name: "mh_read_context_evidence", arguments: { reference: precise, limit: 512 } });
        assert.equal(page.isError, false); assert.match(page.structuredContent.text, new RegExp(OLD));
        assert.ok(page.structuredContent.text.length <= 512); assert.equal(page.structuredContent.rawResultCompleteness, "unknown");
      }
      return done("synthetic-turn-" + calls);
    } }) });
  const session = relay.createSession({ project, engine: "grok", executionMode: "read-only" });
  session.messages = [sourceMessage("synthetic-old-message")];
  await relay.send(session.id, "Read the exact old evidence.", { engine: "codex" });
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.equal(listed, true); assert.match(actualPrompt, /mh_read_context_evidence/);
  assert.equal(session.messages.at(-1).contextTransfer.executionEvidence.modelRetrievalAvailable, true);
  const runtime = relay.runtimes.get(session.id);
  await bridge.close(); assert.equal(runtime.contextEvidenceHandle.connectionStatus().attached, false);
  session.messages.push(sourceMessage("synthetic-after-eof"));
  await relay.send(session.id, "Continue after the owned MCP EOF.", { engine: "codex" });
  assert.equal(relay.runtimes.get(session.id), runtime, "the same native runtime must reevaluate availability");
  const coverage = session.messages.at(-1).contextTransfer.executionEvidence;
  assert.equal(coverage.modelRetrievalAvailable, false); assert.equal(coverage.projectionComplete, false);
  assert.equal(session.messages.find(message => message.id === "synthetic-after-eof").deliveredEngines?.includes("codex") || false, false);
});

test("native MCP creates a reusable project skill after the real relay permission card is approved", async t => {
  let bridge, session;
  const markdown = "---\nname: fixture-review\ndescription: Review fixture text.\n---\n# Fixture review\nRead the test data.";
  const { relay, project } = await fixture(t, { createCodex: () => ({ async start() {}, async initialize() {},
    async close() { await bridge?.close(); return { cleanupVerified: true }; },
    async threadStart(params) {
      bridge = ownedMcp(params.config["mcp_servers.mh_context_evidence"]);
      await bridge.request("initialize", { protocolVersion: "2025-06-18" });
      return { thread: { id: "resource-native" } };
    },
    async runTurn() {
      const result = bridge.request("tools/call", { name: "mh_create_resource",
        arguments: { scope: "project", kind: "skills", name: "fixture-review", content: markdown } });
      let pending;
      for (let i = 0; i < 150 && !pending; i++) {
        await new Promise(resolve => setTimeout(resolve, 10));
        pending = [...relay.getJob(session.id).pendingApprovals.values()][0];
      }
      assert.ok(pending, "the tool requested the existing MH approval");
      assert.deepEqual(pending.decisions, ["allow_once", "reject"]);
      assert.equal((await fs.stat(path.join(project, ".mh/skills/fixture-review/SKILL.md")).catch(() => null)), null);
      relay.respondApproval(session.id, pending.approvalId, "allow_once");
      const receipt = await result;
      assert.equal(receipt.isError, false, JSON.stringify(receipt.content));
      assert.equal(receipt.structuredContent.created, true);
      return done("resource-turn");
    } }) });
  relay.createProject({ path: project });
  session = relay.createSession({ project, engine: "codex", executionMode: "project" });
  await relay.send(session.id, "Create the named project skill for this fixture.", { engine: "codex" });
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.equal(await fs.readFile(path.join(project, ".mh/skills/fixture-review/SKILL.md"), "utf8"), markdown);
});

test("the actual team resolver requires the emitted child task binding and revokes stale or withdrawn references", async t => {
  const { relay, project } = await fixture(t);
  const parent = relay.createSession({ project, engine: "codex" });
  const child = relay.createSession({ project, engine: "grok", parentSessionId: parent.id });
  const taskId = "synthetic-child-task 中文 &/?=", messageId = "synthetic-child-message", workflowId = "synthetic-workflow";
  child.messages = [{ ...sourceMessage(messageId), taskId, execution: { items: [{ id: "synthetic-child-call", status: "failed", output: OLD }] } }];
  relay.store.state.tasks[taskId] = { id: taskId, sessionId: child.id, workflowId, status: "completed", responseMessageId: messageId };
  const step = { id: "synthetic-step", status: "completed", sessionId: child.id, taskId };
  relay.store.state.workflows[workflowId] = { id: workflowId, sessionId: parent.id, name: "Synthetic team", steps: [step] };
  const transfer = planExecutionEvidence({ session: parent, messages: relay.teamResultsFor(parent, "codex"), maxChars: 12000, modelRetrievalAvailable: true });
  const references = transfer.text.match(/mh-context-evidence:\?[^\s]+/g);
  assert.equal(references.length, 2);
  const handle = relay.contextEvidenceHost.forSession(parent.id);
  for (const reference of references) {
    const page = await handle.read({ reference, limit: 8192 });
    assert.equal(page.taskId, taskId); assert.equal(page.ownerSessionId, child.id);
    const payload = JSON.parse(page.text);
    if (page.kind === "tool") assert.equal(payload.output, OLD);
    else assert.equal((await handle.read({ reference: payload.toolCalls[0].reference, limit: 8192 })).taskId, taskId);
    const query = new URLSearchParams(reference.slice("mh-context-evidence:?".length)); query.delete("taskId");
    await assert.rejects(handle.read({ reference: "mh-context-evidence:?" + query }), { statusCode: 403 });
  }
  const reference = references.find(value => value.includes("kind=tool"));
  step.status = "failed"; await assert.rejects(handle.read({ reference }), { statusCode: 403 });
  step.status = "completed"; child.messages[0].execution.items[0].output = "SYNTHETIC_CHANGED";
  await assert.rejects(handle.read({ reference }), { statusCode: 409 });
  await handle.close(); await assert.rejects(handle.read({ reference }), { statusCode: 410 });
});

const delta = (value, finish_reason = null) => ({ id: "synthetic", choices: [{ index: 0, delta: value, finish_reason }] });
const sse = rows => new Response(rows.map(row => "data: " + JSON.stringify(row) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const toolReply = (args, id) => sse([delta({ tool_calls: [{ index: 0, id, type: "function", function: { name: "mh_read_context_evidence", arguments: JSON.stringify(args) } }] }), delta({}, "tool_calls")]);
const contentText = message => typeof message?.content === "string" ? message.content : Array.isArray(message?.content) ? message.content.map(part => part.text || "").join("") : "";

test("current Relay registers the Pi schema and exact retrieved evidence enters the actual fixed-SDK provider payload", { skip: !detectPiRuntime(PI_RUNTIME).compatible }, async t => {
  const model = "synthetic-context-runtime-model";
  const source = { id: "synthetic-context-source", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: model, input: ["text"], reasoning: { mode: "disabled" } }] };
  const modelSources = { get: id => id === source.id ? source : null, resolve: async () => ({ ...source, apiKey: "synthetic-not-a-credential" }),
    getModels: async () => source.models, list: async () => [] };
  let adapter, requests = 0, fixtureError, received = false;
  const provider = async (_url, init) => {
    try {
      const payload = JSON.parse(init.body); requests++;
      assert.ok(payload.tools.some(tool => tool.function.name === "mh_read_context_evidence"));
      if (requests === 1) {
        const reference = contentText(payload.messages.findLast(message => message.role === "user")).match(/mh-context-evidence:\?[^\s]+/)[0];
        assert.match(reference, /kind=message/); return toolReply({ reference, limit: 8192 }, "synthetic-read-manifest");
      }
      if (requests === 2) {
        const page = JSON.parse(contentText(payload.messages.find(message => message.role === "tool" && message.tool_call_id === "synthetic-read-manifest")));
        assert.equal(page.kind, "message");
        return toolReply({ reference: JSON.parse(page.text).toolCalls[0].reference, limit: 512 }, "synthetic-read-old");
      }
      assert.equal(requests, 3);
      const page = JSON.parse(contentText(payload.messages.find(message => message.role === "tool" && message.tool_call_id === "synthetic-read-old")));
      assert.match(page.text, new RegExp(OLD)); assert.ok(page.text.length <= 512); assert.equal(page.rawResultCompleteness, "unknown");
      received = true; return sse([delta({ content: "Synthetic exact evidence received." }), delta({}, "stop")]);
    } catch (error) { fixtureError = error; throw error; }
  };
  const { relay, project } = await fixture(t, { modelSources,
    createPi: options => (adapter = new PiSdkAdapter({ ...options, runtimePath: PI_RUNTIME, recoveryTransport: { fetch: provider } })) });
  const session = relay.createSession({ project, engine: "pi", model, sourceConnectionId: source.id, executionMode: "read-only" });
  session.messages = [sourceMessage("synthetic-pi-source-message")];
  await relay.send(session.id, "Continue using the exact recorded evidence.");
  assert.ifError(fixtureError);
  const reply = session.messages.at(-1);
  assert.equal(reply.status, "completed", reply.error); assert.equal(adapter.capabilities.contextEvidenceRead, true);
  assert.equal(reply.contextTransfer.executionEvidence.modelRetrievalAvailable, true);
  assert.equal(requests, 3); assert.equal(received, true);
});
