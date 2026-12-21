"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { ClaudeSession } = require("../lib/claude-acp-shim");
const { tmpDir } = require("./helpers");

function acpFixture(t, { engine = "antigravity", advertiseCompact = false, failCompact = false, reportUsageTokens = [] } = {}) {
  const root = tmpDir("acp-auto-compact");
  const project = path.join(root, "project");
  const dataDir = path.join(root, "data");
  fs.mkdirSync(project);
  let sessionSeq = 0;
  let promptSeq = 0;
  const calls = { newIds: [], loadIds: [], compactIds: [], prompts: [] };

  const relay = createRelay({
    dataDir,
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    resolveEngines: () => [{ id: engine, name: engine, found: true, protocol: "acp", command: "synthetic-" + engine, args: ["acp"] }],
    nativeHistory: { home: root, roots: { codex: [], grok: [], claude: [], kimi: [], pi: [], antigravity: [] } },
    createGrok(options) {
      let currentSessionId = null;
      return {
        antigravityTransport: engine === "antigravity" ? "native-acp" : null,
        client: { closed: false },
        capabilities: { image: true },
        initializeResult: { agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } },
        async start() {},
        async initialize() { return this.initializeResult; },
        async authenticate() { return {}; },
        async close() { return { exited: true, processExitConfirmed: true }; },
        listCommands(sid) {
          if (!advertiseCompact || sid !== currentSessionId) return [];
          return [{ name: "compact", description: "Native compact" }];
        },
        async waitForCommandCatalog() {},
        async sessionNew() {
          currentSessionId = `${engine}-native-${++sessionSeq}`;
          calls.newIds.push(currentSessionId);
          return { sessionId: currentSessionId, models: { currentModelId: "demo-model", availableModels: [{ id: "demo-model", name: "Demo" }] } };
        },
        async sessionLoad({ sessionId }) {
          currentSessionId = sessionId;
          calls.loadIds.push(sessionId);
          return { sessionId, models: { currentModelId: "demo-model", availableModels: [{ id: "demo-model", name: "Demo" }] } };
        },
        async setModel() { return {}; },
        async executeCommand({ name, nativeId }) {
          calls.compactIds.push({ name, nativeId });
          if (failCompact) throw Object.assign(new Error("native compact failed"), { code: "COMMAND_UNSUPPORTED" });
          return { acpTurn: { stopReason: "end_turn", text: "compacted" } };
        },
        async sessionPrompt({ sessionId, text, prompt }) {
          const idx = promptSeq++;
          calls.prompts.push({ sessionId, text, blocks: prompt });
          const used = reportUsageTokens[idx];
          if (Number.isSafeInteger(used)) {
            options.onEvent?.({
              type: "notification",
              method: "session/update",
              params: { sessionId, update: { sessionUpdate: "usage_update", used, size: 1048576 } },
            });
          }
          return { stopReason: "end_turn", text: `reply-${idx + 1}` };
        },
      };
    },
  });
  relay.patchSettings({ autoCollectArtifacts: false });
  relay.store.state.connections[engine] = { id: engine, protocol: "acp", command: "synthetic-" + engine, args: ["acp"], enabled: true };
  t.after(async () => {
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { relay, project, calls };
}

test("follow-native (autoCompactTokens unset) never auto-switches a heavy Antigravity session", async t => {
  const { relay, project, calls } = acpFixture(t, { engine: "antigravity", reportUsageTokens: [506700, 507200] });
  const s = relay.createSession({ engine: "antigravity", project, executionMode: "full" });
  await relay.send(s.id, "第一轮翻译");
  await relay.send(s.id, "第二轮翻译");
  assert.deepEqual(calls.newIds, ["antigravity-native-1"]);
  assert.deepEqual(calls.prompts.map(p => p.sessionId), ["antigravity-native-1", "antigravity-native-1"]);
  assert.equal(s.messages.at(-1).autoCompaction, undefined);
});

test("Antigravity custom threshold automatically switches to a clean text-summary session, records contextCompaction step, and does not loop", async t => {
  const { relay, project, calls } = acpFixture(t, { engine: "antigravity", reportUsageTokens: [260000, 9200, 12000] });
  relay.patchSettings({ agentDefaults: { antigravity: { autoCompactTokens: 200000 } } });
  const s = relay.createSession({ engine: "antigravity", project, executionMode: "full" });
  await relay.send(s.id, "翻译这段商务消息");
  assert.equal(s.nativeIds.antigravity, "antigravity-native-1");

  await relay.send(s.id, "继续翻译下一句");
  assert.equal(s.nativeIds.antigravity, "antigravity-native-2");
  assert.equal(calls.prompts[1].sessionId, "antigravity-native-2");
  assert.match(calls.prompts[1].text, /执行权交接包/);
  assert.match(calls.prompts[1].text, /继续翻译下一句/);
  const secondReply = s.messages.at(-1);
  assert.equal(secondReply.autoCompaction.mode, "slim-handoff");
  assert.equal(secondReply.autoCompaction.observedTokens, 260000);
  assert.equal(secondReply.autoCompaction.thresholdTokens, 200000);
  const compStep = secondReply.execution.items.find(it => it.type === "contextCompaction");
  assert.ok(compStep, "must record a subtle contextCompaction step instead of a banner");
  assert.equal(secondReply.execution.counts.tools, 0);
  assert.equal(s.archivedNativeIds.at(-1).nativeId, "antigravity-native-1");
  assert.equal(s.archivedNativeIds.at(-1).reason, "auto_compact_threshold");

  // Third turn has only 9.2k tokens on native-2: must stay on native-2 and not compact again.
  await relay.send(s.id, "第三句");
  assert.equal(s.nativeIds.antigravity, "antigravity-native-2");
  assert.equal(calls.prompts[2].sessionId, "antigravity-native-2");
  assert.equal(s.messages.at(-1).autoCompaction, undefined);
});

test("ACP engine advertising /compact prefers native /compact when text-only, and does not re-trigger when post-compact occupancy is absent", async t => {
  const { relay, project, calls } = acpFixture(t, { engine: "grok", advertiseCompact: true, reportUsageTokens: [180000, null] });
  relay.patchSettings({ agentDefaults: { grok: { autoCompactTokens: 150000 } } });
  const s = relay.createSession({ engine: "grok", project, executionMode: "project" });
  await relay.send(s.id, "turn 1");
  await relay.send(s.id, "turn 2");
  assert.deepEqual(calls.compactIds, [{ name: "compact", nativeId: "grok-native-1" }]);
  assert.equal(s.nativeIds.grok, "grok-native-1");
  assert.equal(s.nativeCompactSeq, 1);
  assert.equal(s.messages.at(-1).autoCompaction.mode, "native-compact");

  // Turn 3: turn 2 had no new usage_update after auto-compaction, so must NOT loop on stale 180k from turn 1.
  await relay.send(s.id, "turn 3");
  assert.equal(calls.compactIds.length, 1);
});

test("ACP native /compact failure cleanly falls back to slim-handoff without losing the user turn", async t => {
  const { relay, project, calls } = acpFixture(t, { engine: "grok", advertiseCompact: true, failCompact: true, reportUsageTokens: [190000, 8000] });
  relay.patchSettings({ agentDefaults: { grok: { autoCompactTokens: 150000 } } });
  const s = relay.createSession({ engine: "grok", project, executionMode: "project" });
  await relay.send(s.id, "first task");
  await relay.send(s.id, "second task");
  assert.equal(calls.compactIds.length, 1);
  assert.equal(s.nativeIds.grok, "grok-native-2");
  assert.equal(calls.prompts[1].sessionId, "grok-native-2");
  assert.equal(s.messages.at(-1).autoCompaction.mode, "slim-handoff");
  assert.equal(s.messages.at(-1).status, "completed");
});

test("Claude native bridge emits ACP usage_update from assistant prompt tokens and result modelUsage contextWindow", () => {
  const updates = [];
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const cs = new ClaudeSession({
    id: sessionId,
    cwd: process.cwd(),
    notify: msg => updates.push(msg),
  });
  cs.model = "claude-sonnet-4-6";
  let settled = null;
  cs.turn = { resolve: v => { settled = v; }, reject: err => { throw err; }, streamed: false, subagents: new Map() };
  cs.receive({
    type: "assistant",
    session_id: sessionId,
    message: {
      model: "claude-sonnet-4-6",
      usage: { input_tokens: 1200, cache_read_input_tokens: 160000, cache_creation_input_tokens: 800, output_tokens: 400 },
      content: [{ type: "text", text: "done" }],
    },
  });
  cs.receive({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    usage: { input_tokens: 1200, cache_read_input_tokens: 160000, cache_creation_input_tokens: 800, output_tokens: 400 },
    modelUsage: { "claude-sonnet-4-6": { contextWindow: 200000 } },
  });
  const usageEvents = updates.filter(m => m.params?.update?.sessionUpdate === "usage_update").map(m => m.params.update);
  assert.equal(usageEvents.length, 2);
  assert.deepEqual(usageEvents[0], { sessionUpdate: "usage_update", used: 162000 });
  assert.deepEqual(usageEvents[1], { sessionUpdate: "usage_update", used: 162000, size: 200000 });
  assert.equal(settled.stopReason, "end_turn");
});

test("percentage threshold (autoCompactRatio) triggers Antigravity slim-handoff based on reported capacity window", async t => {
  // 1M capacity * 30% = 314,572 tokens; turn 1 reports 330k -> turn 2 auto-compacts; turn 2 reports 10k -> turn 3 stays put.
  const { relay, project, calls } = acpFixture(t, { engine: "antigravity", reportUsageTokens: [330000, 10000, 15000] });
  relay.patchSettings({ agentDefaults: { antigravity: { autoCompactRatio: 0.3 } } });
  const saved = relay.getSettings().agentDefaults.antigravity;
  assert.equal(saved.autoCompactRatio, 0.3);
  assert.equal(saved.autoCompactTokens ?? null, null);
  const s = relay.createSession({ engine: "antigravity", project, executionMode: "full" });
  await relay.send(s.id, "第一轮长消息");
  await relay.send(s.id, "第二轮消息");
  assert.equal(s.nativeIds.antigravity, "antigravity-native-2");
  assert.equal(s.messages.at(-1).autoCompaction.mode, "slim-handoff");
  assert.equal(s.messages.at(-1).autoCompaction.ratio, 0.3);
  assert.equal(s.messages.at(-1).autoCompaction.thresholdTokens, Math.floor(1048576 * 0.3));
  const step = s.messages.at(-1).execution.items.find(it => it.type === "contextCompaction");
  assert.match(step.detail, /30%/);
  await relay.send(s.id, "第三轮消息");
  assert.equal(s.nativeIds.antigravity, "antigravity-native-2");
  assert.equal(calls.newIds.length, 2);
});

test("patchSettings enforces ratio bounds, rejects simultaneous tokens+ratio, and clears the other mode on switch", async t => {
  const { relay } = acpFixture(t, { engine: "antigravity" });
  relay.patchSettings({ agentDefaults: { antigravity: { autoCompactTokens: 200000 } } });
  assert.equal(relay.getSettings().agentDefaults.antigravity.autoCompactTokens, 200000);
  assert.equal(relay.getSettings().agentDefaults.antigravity.autoCompactRatio ?? null, null);

  // Switching to ratio clears fixed tokens automatically.
  relay.patchSettings({ agentDefaults: { antigravity: { autoCompactRatio: 0.5 } } });
  assert.equal(relay.getSettings().agentDefaults.antigravity.autoCompactRatio, 0.5);
  assert.equal(relay.getSettings().agentDefaults.antigravity.autoCompactTokens ?? null, null);

  // Reject both non-null simultaneously and out-of-range ratios.
  assert.throws(() => relay.patchSettings({ agentDefaults: { antigravity: { autoCompactRatio: 0.5, autoCompactTokens: 200000 } } }), /二选一/);
  assert.throws(() => relay.patchSettings({ agentDefaults: { antigravity: { autoCompactRatio: 0.05 } } }), /10%/);
  assert.throws(() => relay.patchSettings({ agentDefaults: { antigravity: { autoCompactRatio: 0.99 } } }), /95%/);

  // Clearing returns cleanly to follow-native.
  relay.patchSettings({ agentDefaults: { antigravity: { autoCompactRatio: null, autoCompactTokens: null } } });
  assert.equal(relay.getSettings().agentDefaults.antigravity.autoCompactRatio ?? null, null);
  assert.equal(relay.getSettings().agentDefaults.antigravity.autoCompactTokens ?? null, null);
});
