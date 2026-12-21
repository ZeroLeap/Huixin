"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../../app/lib/relay");
const { PiSdkAdapter, detectPiRuntime } = require("../adapters/pi-sdk");
const { createToolEvidenceStore } = require("../lib/pi-tool-evidence");
const { compactOldToolResults, planToolCycleConsolidation } = require("../lib/pi-context-transform");

const runtimePath = path.resolve(__dirname, "../../runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
const compatible = detectPiRuntime(runtimePath).compatible;
const zlib = require("node:zlib");
function makePng(r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  const idat = zlib.deflateSync(Buffer.from([0, r, g, b]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const PNG = makePng(255, 0, 0);

const delta = (value, finish_reason = null, usage = undefined) => ({
  id: "budget-fixture",
  choices: [{ index: 0, delta: value, finish_reason }],
  ...(usage ? { usage } : {}),
});
const sse = rows => new Response(
  rows.map(row => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } }
);
const toolCallSse = (id, name, args) => sse([
  delta({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }),
  delta({}, "tool_calls", { prompt_tokens: 500, completion_tokens: 20, total_tokens: 520 }),
]);
const answerSse = (content, promptTokens = 600) => sse([
  delta({ content }),
  delta({}, "stop", { prompt_tokens: promptTokens, completion_tokens: 30, total_tokens: promptTokens + 30 }),
]);

test("110-step single-turn tool replay stays within working budget, preserves errors & pairing, deduplicates unchanged reads, and keeps prefix stable between boundaries", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mh-110-step-replay-"));
  t.after(async () => { await fsp.rm(root, { recursive: true, force: true }); });

  const ownerSessionId = "11111111-2222-4333-8444-555555555555";
  const store = createToolEvidenceStore({
    sessionRoot: root,
    ownerSessionId,
    mhSessionId: "s_replay",
    toolResultProjection: "stable-v1",
  });

  const messages = [{ role: "user", content: "Single user constraint: DO NOT modify prod.json; inspect all 110 modules." }];
  let consolidated = new Set();
  let deduped = new Map();
  let boundaryCount = 0;
  let stableStepsBetweenBoundaries = 0;
  let prevProjected = null;
  let firstStepReference = null;

  const sameVersionText = "SAME_FILE_CONTENT_VERSION_".repeat(350); // ~9,100 chars (~2,275 tokens)

  for (let step = 1; step <= 110; step++) {
    const callId = `call_${step}`;
    const isDuplicateRead = step % 5 === 0;
    const isUnresolvedError = step === 17;
    const toolName = isUnresolvedError ? "mh_run_command" : "mh_read_file";
    const bodyText = isUnresolvedError
      ? "Exit code: 1\nCRITICAL_UNRESOLVED_BUILD_ERROR_AT_STEP_17"
      : isDuplicateRead
        ? sameVersionText
        : `MODULE_${step}_BODY_` + "X".repeat(8000);

    const rawResult = {
      content: [{ type: "text", text: bodyText }],
      details: isUnresolvedError ? { exitCode: 1 } : { path: isDuplicateRead ? "shared.js" : `mod_${step}.js` },
    };
    const proof = await store.capture({
      turnId: "turn_single",
      taskId: "t_single",
      toolCallId: callId,
      toolName,
      result: rawResult,
    });
    if (step === 1) firstStepReference = proof.reference;

    messages.push({
      role: "assistant",
      content: [{
        type: "toolCall",
        id: callId,
        name: toolName,
        arguments: isUnresolvedError ? { command: "npm run broken-check" } : { path: isDuplicateRead ? "shared.js" : `mod_${step}.js` },
      }],
    });
    messages.push({
      role: "toolResult",
      toolCallId: callId,
      toolName,
      content: rawResult.content,
      details: { ...rawResult.details, toolEvidence: proof },
    });

    const plan = planToolCycleConsolidation(messages, {
      ownerSessionId,
      existingConsolidatedCallIds: consolidated,
      existingDedupedReadMap: deduped,
      toolHistoryBudgetTokens: 16000,
      keepRecentToolTokens: 5000,
    });
    if (plan.triggered) {
      boundaryCount++;
      consolidated = plan.consolidatedCallIds;
      deduped = plan.dedupedReadMap;
    }

    const projected = compactOldToolResults(messages, null, {
      ownerSessionId,
      consolidatedCallIds: consolidated,
      dedupedReadMap: deduped,
    });

    if (!plan.triggered && prevProjected) {
      // Prefix of prior messages must remain 100% byte-identical between stage boundaries!
      assert.equal(
        JSON.stringify(projected.slice(0, prevProjected.length)),
        JSON.stringify(prevProjected)
      );
      stableStepsBetweenBoundaries++;
    }
    prevProjected = projected;
  }

  // 1) Consolidated in discrete stage batches (not every turn, and not 0 times!)
  assert.ok(boundaryCount >= 3 && boundaryCount <= 25, `expected batch boundaries, got ${boundaryCount}`);
  assert.ok(stableStepsBetweenBoundaries >= 80, `expected >=80 cache-stable steps, got ${stableStepsBetweenBoundaries}`);

  // 2) Total LLM-visible content across 110 8KB steps (~880KB raw) stays strictly bounded (< 95KB!)
  const rawContentBytes = Buffer.byteLength(JSON.stringify(messages.map(m => m.content)), "utf8");
  const projectedContentBytes = Buffer.byteLength(JSON.stringify(prevProjected.map(m => m.content)), "utf8");
  assert.ok(rawContentBytes > 850000, `expected raw >850KB, got ${rawContentBytes}`);
  assert.ok(projectedContentBytes < 95000, `expected bounded LLM content <95KB, got ${projectedContentBytes} bytes`);

  // 3) User constraint at index 0, every assistant->toolResult pair, and unresolved step 17 error are 100% intact!
  assert.match(prevProjected[0].content, /DO NOT modify prod\.json/);
  assert.equal(prevProjected.length, messages.length);
  const step17Result = prevProjected.find(m => m.role === "toolResult" && m.toolCallId === "call_17");
  assert.match(step17Result.content[0].text, /CRITICAL_UNRESOLVED_BUILD_ERROR_AT_STEP_17/);

  // 4) Duplicate reads of shared.js were detected by contentHash
  assert.ok(deduped.size >= 15, `expected duplicate contentHash detection, got ${deduped.size}`);

  // 5) Step 1's full 8KB evidence remains 100% retrievable via store.read!
  const recovered = await store.read({ reference: firstStepReference, offset: 0, limit: 8192 });
  assert.match(recovered.content[0].text, /MODULE_1_BODY_X+/);
});

test("real Pi SDK pre-request budget inspector, compaction failure safety, concurrent input preservation, and 4-state image lifecycle", { skip: !compatible }, async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mh-stage3-wire-"));
  const project = path.join(root, "project");
  await fsp.mkdir(project);
  fs.writeFileSync(path.join(project, "sample.txt"), "SAMPLE_LINE\n".repeat(400));

  const source = {
    id: "stage3-src",
    revision: 1,
    api: "openai-completions",
    baseUrl: "https://synthetic.invalid/v1",
    models: [{ id: "vision-model", input: ["text", "image"], contextWindow: 32768, reasoning: { mode: "disabled" } }],
  };
  let failCompaction = false;
  let compactionCalls = 0;
  let viewAttachmentCalled = false;
  const payloads = [];
  const adapters = [];
  const scanner = { peek: () => [], subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };

  const relay = createRelay({
    dataDir: path.join(root, "data"),
    modelSources: {
      get: id => (id === source.id ? source : null),
      listMetadata: () => [source],
      resolve: async () => ({ ...source, apiKey: "synthetic-key" }),
      getModels: async () => source.models,
      list: async () => [],
    },
    resolveEngines: () => [],
    harnessScanner: scanner,
    engineScanner: scanner,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    integrationEnv: {},
    skillRoots: [],
    mcpSources: [],
    libraryHome: path.join(root, "home"),
    createPi: opts => {
      const adapter = new PiSdkAdapter({
        ...opts,
        runtimePath,
        imageRetentionTriggerTokens: 100, // Force archival once >2 image turns exist to test mh_view_attachment!
        recoveryTransport: {
          fetch: async (_url, init) => {
            const payload = JSON.parse(init.body);
            payloads.push(payload);
            // Detect compaction request (has no tools)
            if (!payload.tools || !payload.tools.length) {
              compactionCalls++;
              if (failCompaction) {
                return new Response(JSON.stringify({ error: { message: "SYNTHETIC_COMPACTOR_DOWN" } }), { status: 400 });
              }
              return answerSse("## Goal\nKeep image & constraints intact.", 300);
            }
            const allText = JSON.stringify(payload.messages);
            if (allText.includes("Loaded session image") && !viewAttachmentCalled) {
              viewAttachmentCalled = true;
              return answerSse("Re-inspected archived reference image successfully.");
            }
            if (allText.includes("RE_INSPECT_ARCHIVED_FIRST_IMAGE") && !allText.includes("Loaded session image")) {
              const match = /attachmentId=\\?"(a_[a-f0-9]+)\\?"/.exec(allText);
              assert.ok(match, "archived image placeholder must expose attachmentId");
              return toolCallSse("view-img-1", "mh_view_attachment", { attachmentId: match[1] });
            }
            return answerSse("Turn ok. " + "CONTEXT_BODY_".repeat(160), 800);
          },
        },
      });
      adapters.push(adapter);
      return adapter;
    },
  });

  t.after(async () => {
    await relay.close();
    await fsp.rm(root, { recursive: true, force: true });
  });
  relay.patchSettings({
    autoCollectArtifacts: false,
    piContextPolicy: { contextWindow: 8192, autoCompactTokens: 6000, autoCompactRatio: null, keepRecentTokens: 1024, autoCompactEnabled: true },
  });

  const session = relay.createSession({
    engine: "pi",
    project,
    model: "vision-model",
    sourceConnectionId: source.id,
    sourceConnectionRevision: 1,
    executionMode: "read-only",
  });

  // 1) Upload, queue, recall-to-edit, and resend image #1
  const img1 = relay.addAttachment(session.id, { name: "ref-design.png", mime: "image/png", data: PNG.toString("base64") });
  let lifecycle = relay.getSessionAttachmentLifecycle(session.id);
  assert.equal(lifecycle.find(x => x.id === img1.id)?.messageLinkState, "draft");

  // Pause session via busy simulation or test recallQueued directly:
  relay.store.state.settings.maxConcurrentTasks = 1;
  const blocker = relay.createSession({ engine: "pi", project, model: "vision-model", sourceConnectionId: source.id, sourceConnectionRevision: 1 });
  // Direct send Turn 1 with img1
  const prepared1 = await relay.prepareImageInput(session.id, { sessionId: session.id, text: "Turn 1 reference image", engine: "pi", attachments: [img1.id] });
  const t1 = relay.enqueueTask(prepared1);
  for (let i = 0; i < 400 && relay.getTask(t1.id).status !== "completed"; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(relay.getTask(t1.id).status, "completed");

  // Verify pre-request budget inspector recorded tokens + UTF-8 bytes across categories!
  const budget = adapters[0].lastRequestBudget;
  assert.ok(budget);
  assert.ok(budget.components.systemPrompt.utf8Bytes > 0 && budget.components.systemPrompt.tokens > 0);
  assert.ok(budget.components.toolDefinitions.utf8Bytes > 0);
  assert.ok(budget.components.newImages.tokens >= 1200);
  assert.equal(budget.withinHardWindow, true);

  // Verify 4-state lifecycle after delivery
  lifecycle = relay.getSessionAttachmentLifecycle(session.id);
  const state1 = lifecycle.find(x => x.id === img1.id);
  assert.equal(state1.fileState, "stored");
  assert.equal(state1.messageLinkState, "linked_message");
  assert.equal(state1.modelVisibility, "active");
  assert.ok(Object.keys(state1.deliveries).length >= 1);

  // 2) Test recallQueued preserving attachment link!
  session.busy = true;
  const imgRecall = relay.addAttachment(session.id, { name: "recall.png", mime: "image/png", data: PNG.toString("base64") });
  const prepRecall = await relay.prepareImageInput(session.id, { sessionId: session.id, text: "Queued with image", engine: "pi", attachments: [imgRecall.id], clearDraft: true });
  const queuedTask = relay.enqueueTask({ ...prepRecall, clearDraft: true });
  assert.equal(relay.getSessionAttachmentLifecycle(session.id).find(x => x.id === imgRecall.id)?.messageLinkState, "queued");
  const recalled = relay.recallQueuedTask(queuedTask.id, { sessionId: session.id });
  assert.ok(session.draftAttachments.some(a => a.id === imgRecall.id));
  session.busy = false;
  session.draftAttachments = [];

  // 3) Send 2 more image turns so img1 becomes older than the latest 2 image turns, then ask model to re-inspect img1 via mh_view_attachment!
  for (const n of [2, 3]) {
    const imgN = relay.addAttachment(session.id, { name: `step-${n}.png`, mime: "image/png", data: makePng(0, n * 60, 200).toString("base64") });
    const prepN = await relay.prepareImageInput(session.id, { sessionId: session.id, text: `Image turn ${n}`, engine: "pi", attachments: [imgN.id] });
    const tn = relay.enqueueTask(prepN);
    for (let i = 0; i < 400 && relay.getTask(tn.id).status !== "completed"; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(relay.getTask(tn.id).status, "completed");
  }

  const tReinspect = relay.enqueueTask({ sessionId: session.id, text: "RE_INSPECT_ARCHIVED_FIRST_IMAGE", engine: "pi" });
  for (let i = 0; i < 400 && relay.getTask(tReinspect.id).status !== "completed"; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(relay.getTask(tReinspect.id).status, "completed");
  assert.equal(viewAttachmentCalled, true, "model must re-read archived image via mh_view_attachment");
  // Original file bytes still intact for UI /api/files/:id!
  assert.deepEqual(relay.files.readBuffer(img1.id), PNG);
  assert.equal(relay.getSessionAttachmentLifecycle(session.id).find(x => x.id === img1.id)?.modelVisibility, "archived_re_readable");

  // 4) Compaction failure leaves original history completely intact, and subsequent manual compaction succeeds with snapshot proof!
  const runCompact = () => relay.executeNativeCommand(session.id, {
    engine: "pi",
    command: "compact",
    expectedBinding: relay.listNativeCommands({ engine: "pi", sessionId: session.id }).binding,
  });
  failCompaction = true;
  const branchBeforeFail = adapters[0].session.sessionManager.getBranch().map(e => e.id);
  const failedCompact = await runCompact();
  assert.equal(failedCompact.command.status, "failed");
  assert.equal(adapters[0].lastCompactionSnapshot?.outcome, "failed");
  assert.equal(adapters[0].lastCompactionSnapshot?.originalHistoryIntact, true);
  const branchAfterFail = adapters[0].session.sessionManager.getBranch().map(e => e.id);
  assert.deepEqual(branchAfterFail, branchBeforeFail);

  // Now allow compaction AND enqueue a follow-up requirement while /compact is running!
  failCompaction = false;
  const compactPromise = runCompact();
  await new Promise(r => setTimeout(r, 15));
  const postCompactReq = relay.enqueueTask({ sessionId: session.id, text: "POST_COMPACT_NEW_USER_REQUIREMENT", engine: "pi" });
  const okCompact = await compactPromise;
  for (let i = 0; i < 600 && relay.getTask(postCompactReq.id).status !== "completed"; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(okCompact.command.status, "completed");
  assert.equal(relay.getTask(postCompactReq.id).status, "completed");
  assert.equal(adapters[0].lastCompactionSnapshot?.outcome, "completed");
  assert.ok(JSON.stringify(payloads.at(-1).messages).includes("POST_COMPACT_NEW_USER_REQUIREMENT"));
  void blocker;
});
