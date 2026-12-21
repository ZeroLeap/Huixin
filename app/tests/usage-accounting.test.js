"use strict";
// Temporary state and injected scanners only: no service, credentials or model.
const {test} = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {inputAccounting, emptyInputAccounting, addInputAccounting} = require("../lib/usage-accounting");
const {createRelay} = require("../lib/relay");
const exclusive = {inputTokens: 178, cachedInputTokens: 15694222, cacheWriteInputTokens: 622000, outputTokens: 282000, inputIncludesCached: false};
const piMeta = (patch = {}) => ({ version: 1, basis: "provider_request_observer", requestCount: 1, coverageComplete: true, complete: true,
  promptInputTokens: 100, freshInputTokens: 55, cachedInputTokens: 40, cacheWriteInputTokens: 5,
  promptKnown: true, freshKnown: true, readKnown: true, writeKnown: true, ...patch });
const piUsage = (cacheAccounting, patch = {}) => ({ usageSource: "pi_turn", inputIncludesCached: false, usageComplete: true,
  inputTokens: 55, outputTokens: 10, totalTokens: 110, cachedInputTokens: 40, cacheWriteInputTokens: 5,
  ...(cacheAccounting ? { cacheAccounting } : {}), ...patch });

test("legacy Pi normalized defaults never establish a cache miss, while token facts remain", () => {
  const x = inputAccounting(piUsage(null, { inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0 }));
  assert.equal(x.hitInput, null); assert.equal(x.read, null); assert.equal(x.write, null);
  assert.equal(x.fresh, 100); assert.equal(x.output, 10); assert.equal(x.total, 110);
});

test("Pi raw inclusive prompt stays known independently of missing cache read/write/fresh fields", () => {
  const missingRead = inputAccounting(piUsage(piMeta({ complete: false, readKnown: false, cachedInputTokens: null, freshKnown: false, freshInputTokens: null }),
    { inputTokens: 95, cachedInputTokens: 0 }));
  assert.equal(missingRead.prompt, 100); assert.equal(missingRead.fresh, null); assert.equal(missingRead.hitRead, null); assert.equal(missingRead.output, 10);
  const missingWrite = inputAccounting(piUsage(piMeta({ writeKnown: false, cacheWriteInputTokens: null, freshKnown: false, freshInputTokens: null })));
  assert.equal(missingWrite.hitRead / missingWrite.hitInput, 0.4); assert.equal(missingWrite.write, null); assert.equal(missingWrite.fresh, null);
  assert.equal(missingWrite.breakdownKnown, false);
});

test("Pi explicit reported cache zero is known, partial/overflow and invalid observer metadata are not", () => {
  const zero = inputAccounting(piUsage(piMeta({ cachedInputTokens: 0, freshInputTokens: 95 }), { cachedInputTokens: 0, inputTokens: 95 }));
  assert.equal(zero.hitRead, 0); assert.equal(zero.hitInput, 100);
  for (const [meta, patch] of [[piMeta({ coverageComplete: false }), {}], [piMeta({ requestCount: 0 }), {}],
    [piMeta({ complete: false }), {}], [piMeta(), { usageComplete: false }], [piMeta({ basis: "sdk_default" }), {}]]) {
    assert.equal(inputAccounting(piUsage(meta, patch)).hitInput, null);
  }
});
test("exclusive cache-heavy input keeps fresh tokens and derives the full input and total", () => {
  const x = inputAccounting(exclusive);
  assert.equal(x.prompt, 16316400); assert.equal(x.fresh, 178); assert.equal(x.total, 16598400);
  assert.ok(Math.abs(x.hitRead / x.hitInput * 100 - 96.186789) < 0.00001);
  assert.equal(x.breakdownKnown, true);
});
test("inclusive input subtracts both cache buckets only for composition, never twice for the denominator", () => {
  const x = inputAccounting({inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 100, outputTokens: 20, inputIncludesCached: true});
  assert.equal(x.prompt, 1000); assert.equal(x.fresh, 300); assert.equal(x.hitRead / x.hitInput, 0.6); assert.equal(x.total, 1020);
});
test("mixed known semantics use paired sums; unknown input semantics cannot join just the numerator", () => {
  const acc = emptyInputAccounting(); addInputAccounting(acc, exclusive);
  addInputAccounting(acc, {inputTokens: 1000, cachedInputTokens: 600, cacheWriteInputTokens: 100, outputTokens: 20, inputIncludesCached: true});
  assert.equal(acc.cacheHitInputTokens, 16317400); assert.equal(acc.cacheHitReadTokens, 15694822); assert.equal(acc.cacheHitUnknownTurns, 0);
  addInputAccounting(acc, {inputTokens: 1, cachedInputTokens: 999999, outputTokens: 1});
  assert.equal(acc.cacheHitUnknownTurns, 1); assert.equal(acc.cacheHitInputTokens, 16317400); assert.equal(acc.cacheHitReadTokens, 15694822);
});
test("unknown, missing and conflicting counters never invent a denominator or a complete total", () => {
  for (const usage of [ {...exclusive, inputIncludesCached: undefined}, {...exclusive, cacheWriteInputTokens: undefined},
    {...exclusive, inputTokens: -1}, {...exclusive, inputTokens: Number.MAX_SAFE_INTEGER},
    {inputTokens: 100, cachedInputTokens: 200, cacheWriteInputTokens: 0, inputIncludesCached: true} ]) {
    const x = inputAccounting(usage); assert.equal(x.hitInput, null); assert.equal(x.breakdownKnown, false);
  }
  const noWrite = inputAccounting({inputTokens: 100, cachedInputTokens: 60, inputIncludesCached: true});
  assert.equal(noWrite.hitInput, 100); assert.equal(noWrite.fresh, null);
  assert.equal(inputAccounting({inputTokens: 10, outputTokens: 20}).total, null);
  assert.equal(inputAccounting({...exclusive, totalTokens: 123}).total, 123, "native total remains native evidence");
});
test("cache-only exclusive input and explicit zero measurements remain valid", () => {
  const x = inputAccounting({inputTokens: 0, cachedInputTokens: 900, cacheWriteInputTokens: 100, outputTokens: 0, inputIncludesCached: false});
  assert.equal(x.hitInput, 1000); assert.equal(x.hitRead, 900); assert.equal(x.total, 1000);
  assert.equal(inputAccounting({inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, inputIncludesCached: true}).total, 0);
});
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-usage-accounting-"));
  const scanner = {peek: () => [], scan: async () => [], scanHarnessesAsync: async () => [], commandFor: async () => {throw Error("NO_CLI");},
    subscribe: () => () => {}, status: () => ({scanning: false}), close: async () => {}};
  const relay = createRelay({dataDir: dir, modelSources: {listMetadata: () => [], close: async () => {}}, resolveEngines: () => [], harnessScanner: scanner, engineScanner: scanner,
    integrationEnv: {}, skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"), artifactTimer: false, schedules: {timer: false}, projectMenu: {timer: false},
    createCodex: () => {throw Error("NO_NATIVE");}, createGrok: () => {throw Error("NO_NATIVE");}, createPi: () => {throw Error("NO_MODEL");}});
  t.after(async () => {await relay.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("mh-usage-accounting-")); fs.rmSync(dir, {recursive: true, force: true});});
  return {relay, dir};
}

test("native turn latency uses the first observed text within the execution interval", t => {
  const { relay, dir } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "codex" });
  const startedAt = "2026-11-22T10:00:00.000Z";
  const finishedAt = "2026-11-22T10:00:04.000Z";
  for (const [id, firstTextAt] of [
    ["measured", "2026-11-22T10:00:01.250Z"], ["instant", startedAt], ["legacy", undefined],
    ["outside", "2026-11-22T10:00:05.000Z"], ["early", "2026-11-22T09:59:59.999Z"],
  ]) {
    session.messages.push({ id, role: "agent", engine: "codex", status: "completed",
      createdAt: "2026-11-22T09:55:00Z", startedAt, finishedAt, firstTextAt });
  }
  const rows = relay.getUsage({ sessionId: session.id }).requests;
  const latency = id => rows.find(row => row.id === `message:${session.id}:${id}`).ttftMs;
  assert.equal(latency("measured"), 1250);
  assert.equal(latency("instant"), 0);
  for (const id of ["legacy", "outside", "early"]) assert.equal(latency(id), null);
});

test("turn details preserve the same missing Pi cache evidence as the totals", t => {
  const { relay, dir } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "pi" });
  session.messages.push({ id: "legacy-pi", role: "agent", engine: "pi", status: "completed",
    usage: { usageSource: "pi_turn", inputTokens: 100, outputTokens: 20, totalTokens: 120,
      cachedInputTokens: 0, cacheWriteInputTokens: 0 } });
  const { totals, requests: [turn] } = relay.getUsage({ sessionId: session.id });
  assert.equal(totals.cacheHitUnknownTurns, 1);
  assert.equal(turn.inputTokens, totals.promptInputTokens);
  assert.equal(turn.totalTokens, 120);
  assert.equal(turn.cachedReadTokens, null);
  assert.equal(turn.cacheWriteTokens, null);
});

test("request rows keep partial counters and early stream events distinct from totals and first text", t => {
  const { relay, dir } = fixture(t);
  const session = relay.createSession({ project: dir, engine: "pi" });
  session.messages.push({ id: "partial-requests", role: "agent", engine: "pi", status: "completed",
    execution: { cacheObservations: [
      { requestId: "headers", identity: { api: "openai-responses" }, latency: { firstByteMs: 1, firstOutputTextMs: null },
        usage: { reported: true, counts: { prompt: 900 }, ttft: { clientFirstTextMs: 25 } } },
      { requestId: "fresh-only", latency: { firstModelEventKind: "text", firstModelEventMs: 0 },
        usage: { counts: { fresh: 15, output: 10, write: 0 } } },
    ] } });
  const rows = relay.getUsage({ sessionId: session.id }).requests;
  const headers = rows.find(row => row.id === "headers"), partial = rows.find(row => row.id === "fresh-only");
  assert.equal(headers.cachedReadTokens, null);
  assert.equal(headers.ttftMs, null);
  assert.equal(headers.totalTokens, null);
  assert.equal(partial.ttftMs, 0);
  assert.equal(partial.inputTokens, null);
  assert.equal(partial.totalTokens, null);
});

test("HTTP usage aggregation preserves unknown cache coverage without dropping input/output totals", async t => {
  const { relay, dir } = fixture(t), session = relay.createSession({ project: dir, engine: "pi", model: "synthetic-cache" });
  const rows = [piUsage(null, { inputTokens: 100, cachedInputTokens: 0, cacheWriteInputTokens: 0 }),
    piUsage(piMeta({ complete: false, readKnown: false, cachedInputTokens: null, freshKnown: false, freshInputTokens: null }), { inputTokens: 95, cachedInputTokens: 0 }),
    piUsage(piMeta({ cachedInputTokens: 0, freshInputTokens: 95 }), { inputTokens: 95, cachedInputTokens: 0 }), piUsage(piMeta()),
    piUsage(piMeta({ requestCount: 2, complete: false, promptInputTokens: 200, readKnown: false, cachedInputTokens: null,
      freshKnown: false, freshInputTokens: null, cacheWriteInputTokens: 10 }), { inputTokens: 150, outputTokens: 20, totalTokens: 220 })];
  rows.forEach((usage, index) => session.messages.push({ id: "cache-" + index, role: "agent", engine: "pi", confirmedModel: "synthetic-cache", usage }));
  const { Readable } = require("node:stream"), { createAppServer } = require("../lib/http");
  const server = createAppServer({ relay, port: 0 }), request = Readable.from([]); let status, result;
  Object.assign(request, { method: "GET", url: "/api/usage", headers: { host: "127.0.0.1" }, socket: { remoteAddress: "127.0.0.1" } });
  await server.listeners("request")[0](request, { writeHead(code) { status = code; }, end(value) { result = JSON.parse(Buffer.from(value).toString("utf8")); } });
  assert.equal(status, 200); assert.equal(result.totals.recordedTurns, 5);
  assert.equal(result.totals.inputTokens, 495); assert.equal(result.totals.outputTokens, 60); assert.equal(result.totals.totalTokens, 660);
  assert.equal(result.totals.cacheHitUnknownTurns, 3); assert.equal(result.totals.cacheHitInputTokens, 200); assert.equal(result.totals.cacheHitReadTokens, 40);
  assert.equal(result.totals.cachedInputTokens, 40, "SDK-only default zeros did not join the safe cache counters");
  assert.equal(result.totals.inputUnknownTurns, 1); assert.equal(result.totals.promptInputTokens, 500);
});
test("real usage aggregation carries matched input counters in totals, daily, engines and model groups", t => {
  const {relay, dir} = fixture(t), parent = relay.createSession({project: dir, engine: "pi", model: "current-setting-must-not-attribute-history"});
  const child = relay.createSession({project: dir, engine: "pi", parentSessionId: parent.id});
  const stamp = "2026-11-01T01:00:00Z";
  const msg = {id: "one", taskId: "task-one", role: "agent", engine: "pi", confirmedModel: "same-model", finishedAt: stamp,
    nativeRun: {sourceConnectionId: "source-a", sourceConnectionRevision: 1}, usage: exclusive};
  relay.store.state.tasks["task-one"] = {sessionId: child.id}; child.messages.push(msg); parent.messages.push({...msg, id: "mirror"});
  child.messages.push({id: "two", role: "agent", engine: "pi", model: "same-model", finishedAt: stamp,
    nativeRun: {sourceConnectionId: "source-b", sourceConnectionRevision: 1}, usage: {...exclusive, inputTokens: 0}});
  child.messages.push({id: "three", role: "agent", engine: "pi", model: "same-model", finishedAt: stamp,
    nativeRun: {sourceConnectionId: "source-a", sourceConnectionRevision: 2}, usage: {...exclusive, inputTokens: 0}});
  parent.messages.push({id: "unknown-model", role: "agent", engine: "pi", usage: null});
  const data = relay.getUsage({sessionId: parent.id});
  assert.equal(data.totals.recordedTurns, 3); assert.equal(data.totals.unknownTurns, 1);
  assert.equal(data.totals.promptInputTokens, 48948844); assert.equal(data.totals.cacheHitUnknownTurns, 1);
  assert.equal(data.models.length, 4); assert.equal(new Set(data.models.map(row => row.key)).size, 4);
  assert.equal(data.models.find(row => row.basis === "unknown").model, null);
  assert.ok(!data.models.some(row => row.model === parent.model));
  assert.equal(data.daily[0].day, "2026-11-01"); assert.equal(data.daily[0].models.length, 3);
  assert.equal(data.daily[0].totals.cacheHitUnknownTurns, 0); assert.equal(data.daily[0].totals.promptInputTokens, 48948844);
  assert.equal(data.engines[0].promptInputTokens, data.totals.promptInputTokens);
  assert.equal(data.undated.models.length, 1); assert.equal(data.undated.models[0].model, null);
  assert.equal(data.models.reduce((sum, row) => sum + row.recordedTurns, 0), 3);
});
test("models with the same long prefix never merge, and unproven totals stay partial", t => {
  const {relay, dir} = fixture(t), session = relay.createSession({project: dir, engine: "pi"});
  const prefix = "x".repeat(256);
  for (const suffix of ["a", "b"]) session.messages.push({id: suffix, role: "agent", engine: "pi", confirmedModel: prefix + suffix,
    nativeRun: {sourceConnectionId: "source", sourceConnectionRevision: 1}, usage: {inputTokens: 10, outputTokens: 20}});
  const data = relay.getUsage();
  assert.equal(data.models.length, 2); assert.notEqual(data.models[0].key, data.models[1].key);
  assert.equal(data.totals.totalTokens, null); assert.equal(data.totals.partialTurns, 2);
  assert.equal(data.totals.cacheHitUnknownTurns, 2);
});
test("source identity may use the frozen message binding but never the current session source", t => {
  const {relay, dir} = fixture(t), session = relay.createSession({project: dir, engine: "pi"});
  session.sourceConnectionId = "current-source-not-history";
  session.messages.push({id: "frozen", role: "agent", engine: "pi", model: "m", piContextSnapshot: {binding: {sourceConnectionId: "old-source", sourceConnectionRevision: 2}}, usage: exclusive});
  session.messages.push({id: "unrecorded", role: "agent", engine: "pi", model: "m", usage: exclusive});
  session.messages.push({id: "mismatched-revision", role: "agent", engine: "pi", model: "m", nativeRun: {sourceConnectionId: "source-a"},
    piContextSnapshot: {binding: {sourceConnectionId: "source-b", sourceConnectionRevision: 9}}, usage: exclusive});
  const rows = relay.getUsage().models;
  assert.ok(rows.some(row => row.sourceConnectionId === "old-source" && row.sourceConnectionRevision === 2));
  assert.ok(rows.some(row => row.sourceConnectionId === null && row.sourceName === "未记录来源"));
  assert.ok(!rows.some(row => row.sourceConnectionId === session.sourceConnectionId));
  assert.ok(rows.some(row => row.sourceConnectionId === "source-a" && row.sourceConnectionRevision === null));
  assert.ok(!rows.some(row => row.sourceConnectionId === "source-a" && row.sourceConnectionRevision === 9));
});

test("exclusive native_result auto-detects uncached input from exact total closure without conflating inclusive results", () => {
  const agy = inputAccounting({
    inputTokens: 181610, outputTokens: 40243, totalTokens: 5563626,
    cachedInputTokens: 5341773, cacheWriteInputTokens: 0, reasoningOutputTokens: 22688,
    usageComplete: false, usageSource: "native_result",
  });
  assert.equal(agy.prompt, 5523383);
  assert.equal(agy.fresh, 181610);
  assert.equal(agy.read, 5341773);
  assert.equal(agy.write, 0);
  assert.equal(agy.hitInput, 5523383);
  assert.equal(agy.hitRead, 5341773);
  assert.equal(agy.breakdownKnown, true);
  assert.equal(agy.total, 5563626);

  const inclusiveNative = inputAccounting({
    inputTokens: 120, outputTokens: 35, totalTokens: 155,
    cachedInputTokens: 40, usageSource: "native_result",
  });
  assert.equal(inclusiveNative.prompt, 120);
  assert.equal(inclusiveNative.fresh, 80);
  assert.equal(inclusiveNative.read, 40);
  assert.equal(inclusiveNative.breakdownKnown, true);
});

test("Pi overflowed or interrupted turns preserve exact SDK prompt totals without fabricating cache hit coverage", () => {
  const overflow = inputAccounting(piUsage(piMeta({ coverageComplete: false, complete: false, promptKnown: false, promptInputTokens: null, readKnown: false, cachedInputTokens: null, writeKnown: false, cacheWriteInputTokens: null, freshKnown: false, freshInputTokens: null }), {
    inputTokens: 296, cachedInputTokens: 24081296, cacheWriteInputTokens: 2595395, outputTokens: 809187, totalTokens: 27486174,
  }));
  assert.equal(overflow.prompt, 26676987);
  assert.equal(overflow.hitInput, null);
  assert.equal(overflow.read, null);
  assert.equal(overflow.breakdownKnown, false);
  assert.equal(overflow.total, 27486174);
});

test("relay usage aggregates native costUsd only when every turn in the bucket reported cost, and fixes exclusive native_result in requests", t => {
  const { relay, dir } = fixture(t);
  const claude = relay.createSession({ project: dir, engine: "claude" });
  const agy = relay.createSession({ project: dir, engine: "antigravity" });
  claude.messages.push({
    id: "c1", role: "agent", engine: "claude", confirmedModel: "claude-sonnet", status: "completed",
    finishedAt: "2026-11-22T10:00:00Z",
    usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 800, cacheWriteInputTokens: 50, totalTokens: 1000, inputIncludesCached: false, usageSource: "native_result", usageComplete: true, costUsd: 0.0125 },
  });
  claude.messages.push({
    id: "c2", role: "agent", engine: "claude", confirmedModel: "claude-sonnet", status: "completed",
    finishedAt: "2026-11-22T11:00:00Z",
    usage: { inputTokens: 200, outputTokens: 100, cachedInputTokens: 1600, cacheWriteInputTokens: 100, totalTokens: 2000, inputIncludesCached: false, usageSource: "native_result", usageComplete: true, costUsd: 0.025 },
  });
  agy.messages.push({
    id: "a1", role: "agent", engine: "antigravity", confirmedModel: "gemini-4-neon", status: "completed",
    finishedAt: "2026-11-22T12:00:00Z",
    usage: { inputTokens: 181610, outputTokens: 40243, cachedInputTokens: 5341773, cacheWriteInputTokens: 0, totalTokens: 5563626, usageSource: "native_result", usageComplete: false },
  });
  const data = relay.getUsage();
  const claudeEngine = data.engines.find(e => e.engine === "claude");
  const agyEngine = data.engines.find(e => e.engine === "antigravity");
  assert.ok(Math.abs(claudeEngine.costUsd - 0.0375) < 1e-9);
  assert.equal(agyEngine.costUsd, null);
  assert.equal(data.totals.costUsd, null, "mixed bucket with unpriced engine must not report partial spend as total");
  const agyReq = data.requests.find(r => r.engine === "antigravity");
  assert.equal(agyReq.inputTokens, 5523383);
  assert.equal(agyReq.cachedReadTokens, 5341773);
  const claudeReq = data.requests.find(r => r.engine === "claude" && r.costUsd === 0.025);
  assert.equal(claudeReq.inputTokens, 1900);
  assert.equal(claudeReq.cachedReadTokens, 1600);
});
