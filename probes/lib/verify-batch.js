"use strict";

const fs = require("fs");
const path = require("path");
const { REQUIRED_ENGINE_PROBES, REQUIRED_HANDOFF } = require("./probe-spec");
const { hasRealStreaming: codexHasStream, rpcParts, assembleAgentText } = require("./codex-events");
const { hasRealStreaming: grokHasStream, hasReadEvidence, assembleGrokText } = require("./grok-events");
const { evaluateHandoff } = require("./handoff-eval");
const { validatePacket } = require("./handoff");
const { snapshotFile } = require("./files");
const { snapshotTree, diffTrees } = require("./tree");
const { isBusinessEvent } = require("./business-events");

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch (_) {
      return { type: "parse_error", line };
    }
  });
}

function eventsHaveParseError(events) {
  return (events || []).some((e) => e && e.type === "parse_error");
}

function findCreatedNativeId(events, engine) {
  for (const e of events || []) {
    if (e.type === "rpc_in" && e.message && e.message.result) {
      const r = e.message.result;
      if (engine === "codex" && r.thread && r.thread.id) return r.thread.id;
      if (engine === "grok" && r.sessionId) return r.sessionId;
    }
    if (e.method === "thread/started" && e.params && e.params.thread && e.params.thread.id) {
      return e.params.thread.id;
    }
  }
  return null;
}

function hasResumeCall(events, engine, nativeId) {
  return (events || []).some((e) => {
    const msg = e.message || e;
    const method = msg.method || e.method;
    const params = msg.params || e.params || {};
    if (engine === "codex" && method === "thread/resume") {
      return params.threadId === nativeId;
    }
    if (engine === "grok" && method === "session/load") {
      return params.sessionId === nativeId;
    }
    return false;
  });
}

function hasInterruptRequest(events, engine, nativeId) {
  return (events || []).some((e) => {
    const msg = e.message || e;
    const method = msg.method || e.method;
    const params = msg.params || e.params || {};
    if (engine === "codex" && method === "turn/interrupt") {
      return !nativeId || params.threadId === nativeId;
    }
    if (engine === "grok" && method === "session/cancel") {
      return !nativeId || params.sessionId === nativeId;
    }
    return false;
  });
}

function hasInterruptConfirm(events, engine, nativeId) {
  return (events || []).some((e) => {
    if (!isBusinessEvent(e) && e.type !== "rpc_in") return false;
    const { method, params } = rpcParts(e);
    if (engine === "codex" && method === "turn/completed") {
      const st = params.turn && params.turn.status;
      const th = params.threadId || (params.turn && params.turn.threadId);
      return st === "interrupted" && (!nativeId || !th || th === nativeId);
    }
    if (engine === "grok" && e.type === "rpc_in" && e.message && e.message.result) {
      const sr = e.message.result.stopReason || e.message.result.stop_reason;
      return /cancel/i.test(String(sr || ""));
    }
    return false;
  });
}

function hasApprovalDecision(events, accept) {
  const want = accept ? ["accept", "allow_once"] : ["decline", "reject_once", "cancelled"];
  return (events || []).some((e) => {
    if (e.type === "approval_response" || e.type === "permission_response") {
      const d = e.decision || (e.outcome && (e.outcome.optionId || e.outcome.outcome));
      const kind = e.kind;
      if (accept) return d === "accept" || kind === "allow_once" || (e.outcome && e.outcome.outcome === "selected" && kind === "allow_once");
      return d === "decline" || kind === "reject_once" || (e.outcome && e.outcome.outcome === "selected" && kind === "reject_once");
    }
    if (e.type === "rpc_out" && e.message && e.message.result && e.message.result.decision) {
      return want.includes(e.message.result.decision);
    }
    return false;
  });
}

function hasFileChangeEvent(events) {
  return (events || []).some((e) => {
    const { method, params } = rpcParts(e);
    if (method === "item/started" || method === "item/completed") {
      return params.item && params.item.type === "fileChange";
    }
    if (method === "session/update") {
      const u = params.update || {};
      return /edit|write|replace/i.test(JSON.stringify(u));
    }
    return method === "fs/write_text_file";
  });
}

function checkEngine(engine, runDir, required, batch) {
  const items = [];
  const missingEvidence = [];
  if (!runDir || !fs.existsSync(runDir)) {
    return {
      engine,
      overall: "NOT_RUN",
      items: required.map((id) => ({ id, status: "NOT_RUN", note: "run dir missing" })),
      missingEvidence: [`${engine} run directory`],
    };
  }
  const eventsFile = path.join(runDir, "events.jsonl");
  const summaryFile = path.join(runDir, "summary.json");
  const snapFile = path.join(runDir, "file-snapshots.json");
  if (!fs.existsSync(eventsFile)) missingEvidence.push(`${engine}/events.jsonl`);
  if (!fs.existsSync(summaryFile)) missingEvidence.push(`${engine}/summary.json`);
  const summary = readJson(summaryFile) || { probes: {} };
  const events = readJsonl(eventsFile);
  const snapshots = readJson(snapFile);
  const workspace = batch && batch.manifest.workspaces && batch.manifest.workspaces[engine];
  const claimed = summary.probes || {};
  const nativeFromEvents = findCreatedNativeId(events, engine);
  const native = nativeFromEvents || summary.nativeThreadId || summary.nativeSessionId;
  const scope = engine === "codex" ? { threadId: native } : { sessionId: native };

  if (eventsHaveParseError(events)) missingEvidence.push(`${engine}/events.jsonl parse error`);

  const sourcePath = workspace ? path.join(workspace, "SOURCE.txt") : null;
  const targetPath = workspace ? path.join(workspace, "TARGET.txt") : null;
  const denyPath = workspace ? path.join(workspace, "DENY.txt") : null;
  const sourceSnap = sourcePath ? snapshotFile(sourcePath) : { exists: false };
  const marker = sourceSnap.exists && sourceSnap.content
    ? (sourceSnap.content.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/) || [])[1]
    : null;

  function push(id, status, note) {
    const was = claimed[id] && claimed[id].status;
    if (was === "PASS" && status !== "PASS") {
      note = `${note} (summary claimed PASS, evidence rejected)`;
    }
    items.push({ id, claimed: was || "NOT_RUN", status, note });
  }

  for (const id of required) {
    if (id === "session_create") {
      if (!nativeFromEvents) push(id, "FAIL", "no create event with native id");
      else if (summary.nativeThreadId && engine === "codex" && summary.nativeThreadId !== nativeFromEvents) {
        push(id, "FAIL", "summary thread id conflicts with events");
      } else if (summary.nativeSessionId && engine === "grok" && summary.nativeSessionId !== nativeFromEvents) {
        push(id, "FAIL", "summary session id conflicts with events");
      } else push(id, "PASS", `native=${nativeFromEvents}`);
      continue;
    }
    if (id === "stream") {
      const streamed = engine === "codex" ? codexHasStream(events, scope) : grokHasStream(events, scope);
      push(id, streamed ? "PASS" : "FAIL", streamed ? "incremental deltas" : "no incremental stream events for this session");
      continue;
    }
    if (id === "read_file") {
      const text = engine === "codex" ? assembleAgentText(events, scope) : assembleGrokText(events, scope);
      const quoted = marker && text.includes(marker);
      const readEv = engine === "grok" ? hasReadEvidence(events, scope, "SOURCE.txt") : quoted;
      if (!sourceSnap.exists) push(id, "FAIL", "SOURCE.txt missing");
      else if (quoted || readEv) push(id, "PASS", "file content corroborated");
      else push(id, "FAIL", "marker not in session text and no read evidence");
      continue;
    }
    if (id === "write_file") {
      if (!snapshots || !snapshots.target) {
        push(id, "FAIL", "file-snapshots.json target missing");
        continue;
      }
      const disk = targetPath ? snapshotFile(targetPath) : { exists: false };
      const before = snapshots.target.before || snapshots.target;
      const after = snapshots.target.after || snapshots.target;
      const beforeHash = before.sha256;
      const afterHash = after.sha256 || (disk.exists ? disk.sha256 : null);
      if (!disk.exists) push(id, "FAIL", "TARGET.txt missing");
      else if (!afterHash || disk.sha256 !== afterHash) push(id, "FAIL", "TARGET.txt does not match recorded after hash");
      else if (!beforeHash || beforeHash === afterHash) push(id, "FAIL", "no hash change recorded");
      else if (!hasFileChangeEvent(events) && engine === "codex") push(id, "FAIL", "no fileChange events");
      else push(id, "PASS", "write corroborated by disk and snapshot");
      continue;
    }
    if (id === "approval_allow") {
      push(id, hasApprovalDecision(events, true) ? "PASS" : "FAIL", hasApprovalDecision(events, true) ? "accept/allow_once recorded" : "no allow approval evidence");
      continue;
    }
    if (id === "approval_deny") {
      const denyDisk = denyPath ? snapshotFile(denyPath) : { exists: false };
      const unchanged = denyDisk.exists && /DENY_UNCHANGED/.test(denyDisk.content || "");
      const declined = hasApprovalDecision(events, false);
      if (!declined) push(id, "FAIL", "no decline/reject evidence");
      else if (!unchanged) push(id, "FAIL", "DENY.txt not in original unchanged state");
      else push(id, "PASS", "decline and file unchanged");
      continue;
    }
    if (id === "interrupt") {
      const req = hasInterruptRequest(events, engine, native);
      const conf = hasInterruptConfirm(events, engine, native);
      if (!req) push(id, "FAIL", "no interrupt request in events");
      else if (!conf) push(id, "PENDING_VERIFY", "interrupt requested but not confirmed");
      else push(id, "PASS", "interrupt requested and confirmed");
      continue;
    }
    if (id === "resume_explicit_id") {
      const resumed = hasResumeCall(events, engine, native);
      const nonce = summary.historyNonce;
      const text = engine === "codex" ? assembleAgentText(events, scope) : assembleGrokText(events, scope);
      const leakedInFiles = workspace && nonce && fs.existsSync(workspace)
        ? require("./test-project").filesContainToken(workspace, nonce)
        : false;
      if (!resumed) push(id, "FAIL", "no explicit resume/load call for native id");
      else if (!nonce) push(id, "FAIL", "history nonce not stored for verification");
      else if (leakedInFiles) push(id, "FAIL", "history nonce leaked into files");
      else if (!text.includes(nonce)) push(id, "FAIL", "history nonce not in resumed session text");
      else push(id, "PASS", "explicit id resume recalled nonce");
      continue;
    }
    if (id === "resume_negative") {
      const createdIds = [];
      for (const e of events) {
        if (e.type === "rpc_in" && e.message && e.message.result) {
          const r = e.message.result;
          if (r.thread && r.thread.id) createdIds.push(r.thread.id);
          if (r.sessionId) createdIds.push(r.sessionId);
        }
      }
      const others = createdIds.filter((id2) => id2 !== native);
      const nonce = summary.historyNonce;
      if (!others.length) {
        push(id, "FAIL", "no distinct new session/thread for negative control");
        continue;
      }
      const otherScope = engine === "codex" ? { threadId: others[others.length - 1] } : { sessionId: others[others.length - 1] };
      const otherText = engine === "codex" ? assembleAgentText(events, otherScope) : assembleGrokText(events, otherScope);
      const evalN = require("./handoff-eval").evaluateResumeNegative({
        expectedNonce: nonce,
        newSessionText: otherText,
        turnOk: Boolean(otherText && otherText.trim()),
        nativeIdMatched: true,
      });
      push(id, evalN.status, evalN.errors.join("; ") || "negative control ok");
      continue;
    }
    push(id, "NOT_RUN", "no verifier for probe");
  }

  const statuses = items.map((i) => i.status);
  const overall = statuses.every((s) => s === "PASS") ? "PASS" : statuses.includes("FAIL") ? "FAIL"
    : statuses.includes("BLOCKED") ? "BLOCKED"
      : statuses.includes("PENDING_VERIFY") ? "PENDING_VERIFY"
        : statuses.includes("UNSUPPORTED") ? "UNSUPPORTED"
          : "NOT_RUN";
  return { engine, overall, items, missingEvidence, nativeId: native };
}

function checkHandoff(batch) {
  const runDir = batch.manifest.runs && batch.manifest.runs.handoff;
  const missingEvidence = [];
  if (!runDir || !fs.existsSync(runDir)) {
    return { overall: "NOT_RUN", items: REQUIRED_HANDOFF.map((id) => ({ id, status: "NOT_RUN" })), missingEvidence: ["handoff run dir"] };
  }
  const packet = fs.existsSync(path.join(runDir, "handoff-packet.json"))
    ? JSON.parse(fs.readFileSync(path.join(runDir, "handoff-packet.json"), "utf8"))
    : null;
  const result = readJson(path.join(runDir, "handoff-result.json"));
  const summary = readJson(path.join(runDir, "summary.json")) || {};
  if (!packet) missingEvidence.push("handoff-packet.json");
  if (!result) missingEvidence.push("handoff-result.json");
  const workspace = batch.manifest.workspaces && batch.manifest.workspaces.handoff;
  const packetCheck = packet
    ? validatePacket(packet, {
      authorizedRoot: workspace,
      allowedEngines: ["grok"],
      allowedExecutionEnvironments: ["windows-native-stdio"],
    })
    : { ok: false, errors: ["no packet"] };

  const source = workspace ? snapshotFile(path.join(workspace, "SOURCE.txt")) : { exists: false };
  const fileMarker = source.exists
    ? (source.content.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/) || [])[1]
    : null;
  const fileChallenge = source.exists
    ? (source.content.match(/AGENT_RELAY_PHASE0_FILE_CHALLENGE=(\S+)/) || [])[1]
    : null;

  const aEvents = readJsonl(path.join(runDir, "codex", "events.jsonl"));
  const grokEvents = readJsonl(path.join(runDir, "grok", "events.jsonl")).length
    ? readJsonl(path.join(runDir, "grok", "events.jsonl"))
    : readJsonl(path.join(runDir, "events-grok.jsonl"));

  const aFailed = aEvents.some((e) => e.failed) || (result && result.aFailed);
  const bFailed = grokEvents.some((e) => e.failed) || (result && result.bFailed);
  const aText = assembleAgentText(aEvents, {});
  const bTextFromEvents = assembleGrokText(grokEvents, { sessionId: summary.bSessionId });
  const bText = bTextFromEvents || (result && result.agentBExcerpt) || "";
  const aKeyFromText = (aText.match(/^KEY_FINDING:\s*(.+)$/mi) || [])[1];
  const aKey = aKeyFromText || (packet && packet.previousResult && packet.previousResult.keyFinding);
  const bRead = hasReadEvidence(grokEvents, { sessionId: summary.bSessionId }, "SOURCE.txt");

  const treeBeforeFile = path.join(runDir, "tree-before.json");
  let treeDiff = { changed: true, added: ["missing-baseline"], removed: [], modified: [] };
  if (fs.existsSync(treeBeforeFile) && workspace) {
    const before = readJson(treeBeforeFile);
    const after = snapshotTree(workspace);
    treeDiff = diffTrees(before, after);
  }

  const items = [];
  items.push({
    id: "packet_valid",
    status: packetCheck.ok ? "PASS" : "FAIL",
    note: packetCheck.ok ? "" : packetCheck.errors.join("; "),
  });
  items.push({
    id: "a_key_finding",
    status: !aFailed && aKey ? "PASS" : "FAIL",
    note: aFailed ? "A turn failed/unconfirmed" : (aKey ? "" : "A KEY_FINDING missing from events"),
  });
  items.push({
    id: "b_independent_read",
    status: !bFailed && bRead ? "PASS" : "FAIL",
    note: bFailed ? "B turn failed/unconfirmed" : (bRead ? "" : "no independent read evidence in B events"),
  });
  const evald = evaluateHandoff({
    aKeyFinding: aKey,
    fileMarker,
    fileChallenge,
    bText,
    bReadEvidence: bRead,
    treeDiff,
  });
  items.push({
    id: "verdict_consistent",
    status: aFailed || bFailed ? "FAIL" : evald.status,
    note: aFailed || bFailed ? "A/B turn not successful" : evald.errors.join("; "),
  });
  items.push({
    id: "readonly_tree",
    status: fs.existsSync(treeBeforeFile) ? (treeDiff.changed ? "FAIL" : "PASS") : "FAIL",
    note: fs.existsSync(treeBeforeFile) ? (treeDiff.changed ? JSON.stringify(treeDiff) : "") : "tree-before.json missing",
  });

  if (result && result.status === "PASS" && !items.every((i) => i.status === "PASS")) {
    items.push({ id: "summary_override", status: "FAIL", note: "handoff-result claimed PASS but evidence failed" });
  }
  const overall = items.every((i) => i.status === "PASS") ? "PASS" : (items.some((i) => i.status === "FAIL") ? "FAIL" : "NOT_RUN");
  return { overall, items, missingEvidence, packetCheck };
}

function verifyBatch(batchDir) {
  const manifestFile = path.join(batchDir, "batch.json");
  if (!fs.existsSync(manifestFile)) {
    return {
      passed: false,
      overall: "FAIL",
      exitCode: 2,
      errors: ["batch.json missing; refusing to guess latest run"],
      engines: {},
      handoff: { overall: "NOT_RUN" },
    };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const batch = { batchDir, manifest };
  const engines = {};
  for (const engine of ["codex", "grok"]) {
    engines[engine] = checkEngine(engine, manifest.runs && manifest.runs[engine], REQUIRED_ENGINE_PROBES, batch);
  }
  const handoff = checkHandoff(batch);
  const enginePass = Object.values(engines).every((e) => e.overall === "PASS");
  const missing = [
    ...engines.codex.missingEvidence,
    ...engines.grok.missingEvidence,
    ...handoff.missingEvidence,
  ];
  const passed = enginePass && handoff.overall === "PASS" && missing.length === 0;
  return {
    passed,
    overall: passed ? "PASS" : (enginePass ? handoff.overall : engines.codex.overall === "FAIL" || engines.grok.overall === "FAIL" ? "FAIL" : "NOT_RUN"),
    exitCode: passed ? 0 : 2,
    missingEvidence: missing,
    engines,
    handoff,
    batchId: manifest.batchId,
    batchDir,
  };
}

module.exports = {
  verifyBatch,
  checkEngine,
  checkHandoff,
  readJson,
  readJsonl,
};
