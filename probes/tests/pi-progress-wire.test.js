"use strict";
// Actual pinned SDK, real four-file reads and immutable recovery. Every model
// request ends at injected synthetic SSE; no provider, process or real config.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { resolvePiContext } = require("../../app/lib/pi-context-policy");
const { PI_WORK_GUIDANCE, DEFAULT_PI_BASE_INSTRUCTIONS } = require("../lib/pi-work-guidance");
const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const MODEL = "synthetic-progress-wire", OLD = "ORIGINAL_BATCH_VERSION_A", NEW = "CURRENT_BATCH_VERSION_B";
function sse(text, toolName, args, id) {
  const rows = [{ id: "synthetic", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }];
  if (toolName) rows.push({ id: "synthetic", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: toolName, arguments: JSON.stringify(args) } }] }, finish_reason: null }] });
  rows.push({ id: "synthetic", choices: [{ index: 0, delta: {}, finish_reason: toolName ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } } });
  return new Response(rows.map(row => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}
for (const instructions of [undefined, "CUSTOM_SYNTHETIC_BASE"]) test(`actual SDK ${instructions ? "custom" : "default"} guidance and batch read retain immutable evidence through turns and reload`, async t => {
  assert.equal(detectPiRuntime(runtimePath).compatible, true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-progress-wire-")), project = path.join(root, "project"), sessions = path.join(root, "sessions");
  await fs.mkdir(project); await fs.mkdir(sessions);
  for (let index = 0; index < 4; index++) await fs.writeFile(path.join(project, `file-${index}.txt`), (index === 0 ? OLD : `SYNTHETIC_FILE_${index}`) + "\n" + "bounded original content ".repeat(300));
  const originalFetch = globalThis.fetch, adapters = [], payloads = []; let externalAttempts = 0, reference, stableBatch, wireError;
  globalThis.fetch = async () => { externalAttempts++; throw Error("NO_EXTERNAL_MODEL_OR_NETWORK"); };
  t.after(async () => {
    try { for (const adapter of adapters.reverse()) await adapter.close(); } finally {
      globalThis.fetch = originalFetch; assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
      assert.match(path.basename(root), /^mh-progress-wire-/); await fs.rm(root, { recursive: true, force: true });
    }
    assert.equal(externalAttempts, 0);
  });
  const source = { id: "synthetic-progress-source", revision: 1, api: "openai-completions", baseUrl: "https://synthetic.invalid/v1", apiKey: "SYNTHETIC_ONLY_KEY",
    models: [{ id: MODEL, input: ["text"], reasoning: { mode: "disabled" }, outputBudget: { mode: "explicit", maxTokens: 1024 } }] };
  const create = () => {
    const adapter = new PiSdkAdapter({ runtimePath, cwd: project, projectRoot: project, sessionRoot: sessions, mhSessionId: "synthetic-mh-owner",
      modelSource: source, model: MODEL, instructions, executionMode: "read-only", getToolExecutionContext: () => ({ taskId: "synthetic-task" }),
      piContextSnapshot: resolvePiContext(source.models[0], source.api, { contextWindow: 32768, autoCompactEnabled: false }, source),
      recoveryTransport: { fetch: async (_url, init) => {
        try {
        const payload = JSON.parse(init.body); payloads.push(payload); assert.ok(payloads.length < 15, "bounded synthetic inference loop");
        const system = payload.messages.filter(message => ["system", "developer"].includes(message.role));
        assert.ok(JSON.stringify(system).includes(instructions || DEFAULT_PI_BASE_INSTRUCTIONS));
        assert.ok(JSON.stringify(system).includes(PI_WORK_GUIDANCE.replace(/\n/g, "\\n")), "static guidance reaches the serialized SDK request");
        assert.ok(payload.tools.some(tool => tool.function.name === "mh_read_files"), "real model schema exposes the bounded batch tool");
        if (payloads.length > 1) { assert.deepEqual(system, payloads[0].messages.filter(message => ["system", "developer"].includes(message.role))); assert.deepEqual(payload.tools, payloads[0].tools); }
        if (payloads.length === 1) return sse("I will read four independent files together.", "mh_read_files", { files: Array.from({ length: 4 }, (_, index) => ({ path: `file-${index}.txt` })) }, "batch-read");
        const batch = payload.messages.find(message => message.role === "tool" && message.tool_call_id === "batch-read"); assert.ok(batch);
        if (payloads.length === 2) {
          stableBatch = batch.content; assert.ok(stableBatch.length <= 16384); reference = stableBatch.match(/ev_[a-f0-9]{64}/)?.[0]; assert.ok(reference);
          await fs.writeFile(path.join(project, "file-0.txt"), NEW);
          return sse("Four reads returned; I will verify the retained original evidence.", "mh_read_tool_result", { reference, offset: 0, limit: 1024 }, "recover-batch");
        }
        assert.equal(batch.content, stableBatch, "new turns/reload cannot retroactively rewrite the first projected batch result");
        const recovered = payload.messages.find(message => message.role === "tool" && message.tool_call_id === "recover-batch");
        assert.ok(String(recovered?.content).includes(OLD)); assert.equal(String(recovered?.content).includes(NEW), false);
        return sse("Four reads and their retained original evidence were verified.");
        } catch (error) { wireError ||= error; throw error; }
      } } });
    adapters.push(adapter); return adapter;
  };
  const adapter = create(); await adapter.start(); const { sessionId } = await adapter.sessionNew();
  const result = await adapter.sessionPrompt({ sessionId, text: "Read four independent synthetic files, verify their original evidence, and report." });
  if (wireError) throw wireError;
  assert.equal(result.status, "completed", result.error); assert.equal(payloads.length, 3);
  const canonical = adapter.session.messages.find(message => message.role === "toolResult" && message.toolCallId === "batch-read");
  assert.equal(canonical.details.requested, 4); assert.equal(canonical.details.completed, 4); assert.equal(canonical.details.failed, 0);
  assert.equal(canonical.details.toolEvidence.recoverable, true); assert.equal(canonical.details.toolEvidence.ownerSessionId, sessionId);
  assert.equal(canonical.details.toolEvidence.mhSessionId, "synthetic-mh-owner"); assert.equal(canonical.details.toolEvidence.toolName, "mh_read_files");
  assert.equal(canonical.details.toolEvidence.projectionPolicy.mode, "stable-v1"); assert.ok(canonical.content.map(part => part.text).join("\n").length > 16384);
  const final = adapter.events.map(event => event.params.normalized).find(event => event.kind === "answer_snapshot");
  assert.equal(final.phase, "final"); assert.equal(final.text, result.text); assert.deepEqual(final.messageIndices, [3]);
  for (let turn = 2; turn <= 4; turn++) assert.equal((await adapter.sessionPrompt({ sessionId, text: `Continue synthetic turn ${turn} using existing evidence.` })).status, "completed");
  await adapter.close(); const restored = create(); await restored.start(); await restored.sessionLoad({ sessionId });
  assert.equal((await restored.sessionPrompt({ sessionId, text: "Resume the exact native session and retained batch evidence." })).status, "completed");
  assert.equal(restored.sessionId, sessionId); assert.equal(await fs.readFile(path.join(project, "file-0.txt"), "utf8"), NEW);
});
