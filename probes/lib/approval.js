"use strict";

const { assertInsideAuthorized } = require("./paths");

const ALLOW_ONCE = "allow_once";
const ALLOW_SESSION = "allow_session";
const REJECT_ONCE = "reject_once";
const ALLOW_ALWAYS = new Set(["allow_always", "allow-always", "allowAlways"]);

function nativePermissionOptions(options) {
  const list = Array.isArray(options) ? options : [];
  const counts = new Map();
  for (const option of list) {
    if (option && typeof option.optionId === "string") counts.set(option.optionId, (counts.get(option.optionId) || 0) + 1);
  }
  return list.filter((option) => option && typeof option.optionId === "string"
    && option.optionId.length > 0 && option.optionId.length <= 4096 && counts.get(option.optionId) === 1
    && ["allow_once", "allow_always", "reject_once", "reject_always"].includes(option.kind))
    .map((option) => ({ optionId: option.optionId, kind: option.kind,
      name: typeof option.name === "string" && option.name.trim() ? option.name.slice(0, 1000) : option.kind }));
}

function acpApprovalDecisions(options) {
  const list = Array.isArray(options) ? options : [];
  const offered = (kind) => list.some((o) => o && o.kind === kind
    && typeof o.optionId === "string" && o.optionId.length > 0);
  const decisions = [];
  if (offered(ALLOW_ONCE)) decisions.push(ALLOW_ONCE);
  if (offered("allow_always")) decisions.push(ALLOW_SESSION);
  // ACP can cancel a permission request even when no rejection option is offered.
  decisions.push("reject");
  return decisions;
}

function selectPermissionOption(desiredKind, options) {
  const list = nativePermissionOptions(options);
  if (desiredKind === ALLOW_SESSION) {
    const option = list.find((o) => o && o.kind === "allow_always"
      && typeof o.optionId === "string" && o.optionId.length > 0);
    return option
      ? { ok: true, option, status: "PASS" }
      : { ok: false, option: null, status: "UNSUPPORTED", reason: "这个请求不支持总是允许" };
  }
  const exact = list.find((o) => o && o.kind === desiredKind);
  if (exact) return { ok: true, option: exact, status: "PASS" };
  if (desiredKind === ALLOW_ONCE && list.some((o) => o && ALLOW_ALWAYS.has(o.kind))) {
    return {
      ok: false,
      option: null,
      status: "UNSUPPORTED",
      reason: "one-shot allow requested but only allow_always is offered; refusing upgrade",
    };
  }
  return {
    ok: false,
    option: null,
    status: "UNSUPPORTED",
    reason: `no exact option for kind=${desiredKind}`,
  };
}

function permissionOutcome(desiredKind, options) {
  const selected = selectPermissionOption(desiredKind, options);
  if (!selected.ok) {
    return {
      ...selected,
      outcome: { outcome: "cancelled" },
    };
  }
  return {
    ...selected,
    outcome: { outcome: "selected", optionId: selected.option.optionId },
  };
}

function collectPaths(value, out = []) {
  if (!value) return out;
  if (typeof value === "string" && /[\\/]/.test(value) && value.length < 4096) {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, out);
    return out;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (/^(path|file|cwd|root)$/i.test(k) || (typeof v === "object" && v)) collectPaths(v, out);
    }
  }
  return out;
}

function samePath(a, b, root) {
  if (!a || !b) return false;
  const path = require("path");
  const ra = path.normalize(path.resolve(root || process.cwd(), a));
  const rb = path.normalize(path.resolve(root || process.cwd(), b));
  if (process.platform === "win32") return ra.toLowerCase() === rb.toLowerCase();
  return ra === rb;
}

function indexFileChangeItem(itemIndex, params, method) {
  if (!itemIndex || !params) return;
  if (method === "item/started" || method === "item/completed") {
    const item = params.item || {};
    if (item.type === "fileChange" && item.id) {
      const meta = collectFileChangeMeta(item.changes);
      itemIndex.set(item.id, {
        kind: "fileChange",
        paths: meta.paths,
        hasMove: meta.hasMove,
        threadId: params.threadId,
        turnId: params.turnId,
      });
    }
    if (item.type === "commandExecution" && item.id) {
      itemIndex.set(item.id, {
        kind: "command",
        command: item.command || (Array.isArray(item.commandActions) ? JSON.stringify(item.commandActions) : null),
        cwd: item.cwd,
        threadId: params.threadId,
        turnId: params.turnId,
      });
    }
  }
  if (method === "item/fileChange/patchUpdated") {
    const meta = collectFileChangeMeta(params.changes);
    if (params.itemId) {
      const prev = itemIndex.get(params.itemId) || { kind: "fileChange", paths: [] };
      itemIndex.set(params.itemId, {
        ...prev,
        kind: "fileChange",
        paths: [...new Set([...(prev.paths || []), ...meta.paths])],
        hasMove: Boolean(prev.hasMove || meta.hasMove),
        threadId: params.threadId || prev.threadId,
        turnId: params.turnId || prev.turnId,
      });
    }
  }
}

function collectFileChangeMeta(changes) {
  const paths = [];
  let hasMove = false;
  for (const change of changes || []) {
    if (!change) continue;
    if (change.path) paths.push(change.path);
    const kind = change.kind || {};
    const movePath = kind.move_path || kind.movePath;
    if (movePath) {
      hasMove = true;
      paths.push(movePath);
    }
    if (kind.type === "move" || kind.type === "rename") hasMove = true;
  }
  return { paths, hasMove };
}

function matchCodexApproval(params, expected, itemIndex) {
  const decline = (reason) => ({ ok: false, reason, decision: "decline" });
  if (!expected) return decline("no expected approval binding");
  if (!params) return decline("missing approval params");
  const threadId = params.threadId || (params.turn && params.turn.threadId);
  if (!expected.threadId) return decline("expected threadId required");
  if (!threadId || threadId !== expected.threadId) return decline("thread mismatch");
  if (expected.turnId) {
    const turnId = params.turnId || (params.turn && params.turn.id);
    if (!turnId || turnId !== expected.turnId) return decline("turn mismatch");
  }
  if (!params.itemId) return decline("itemId required");
  const turnId = params.turnId || (params.turn && params.turn.id);
  const recorded = itemIndex && typeof itemIndex.get === "function" ? itemIndex.get(params.itemId) : null;
  if (!recorded) return decline("unknown itemId");
  if (!recorded.threadId || recorded.threadId !== threadId) return decline("cached item thread mismatch");
  if (!recorded.turnId || !turnId || recorded.turnId !== turnId) return decline("cached item turn mismatch");

  const projectRoot = expected.projectRoot;
  if (recorded.kind === "fileChange" || (recorded.paths && recorded.paths.length)) {
    if (recorded.hasMove) return decline("move/rename not supported");
    const paths = recorded.paths || [];
    if (!paths.length) return decline("no verifiable file change for item");
    const allowPaths = expected.allowPaths || [];
    if (!allowPaths.length) return decline("no allowPaths bound");
    for (const p of paths) {
      if (projectRoot && !assertInsideAuthorized(projectRoot, p, { create: true }).ok) {
        return decline(`path outside project: ${p}`);
      }
      const allowed = allowPaths.some((a) => samePath(a, p, projectRoot));
      if (!allowed) return decline(`path not in allow list: ${p}`);
    }
    if (expected.allowedActions && expected.allowedActions.length && !expected.allowedActions.includes("write")) {
      return decline("file change action not allowed");
    }
    return { ok: true, decision: expected.decision || "accept" };
  }

  if (recorded.kind === "command") {
    const command = params.command || recorded.command;
    if (!command) return decline("command not reliably bound");
    const allowedCommands = expected.allowedCommands || [];
    if (!allowedCommands.length) return decline("command approval blocked: no allowedCommands");
    const hit = allowedCommands.some((c) => String(command) === String(c));
    if (!hit) return decline("command not in allowedCommands");
    if (recorded.cwd && projectRoot && !assertInsideAuthorized(projectRoot, recorded.cwd, { create: false }).ok) {
      return decline("command cwd outside project");
    }
    return { ok: true, decision: expected.decision || "accept" };
  }

  return decline("unsupported approval item kind");
}

function matchGrokPermission(params, expected) {
  if (!expected) return { ok: false, reason: "no expected permission binding" };
  const sessionId = params && params.sessionId;
  if (expected.sessionId && sessionId && sessionId !== expected.sessionId) {
    return { ok: false, reason: "session mismatch" };
  }
  const paths = collectPaths(params);
  if (expected.projectRoot) {
    for (const p of paths) {
      if (!assertInsideAuthorized(expected.projectRoot, p, { create: true }).ok) {
        return { ok: false, reason: `path outside project: ${p}` };
      }
    }
  }
  return { ok: true };
}

const CODEX_THREAD_START_PARAMS = {
  approvalPolicy: "untrusted",
  sandbox: "workspace-write",
  serviceName: "agent-relay-phase0",
};

module.exports = {
  ALLOW_ONCE,
  ALLOW_SESSION,
  REJECT_ONCE,
  ALLOW_ALWAYS,
  nativePermissionOptions,
  acpApprovalDecisions,
  selectPermissionOption,
  permissionOutcome,
  collectPaths,
  samePath,
  collectFileChangeMeta,
  indexFileChangeItem,
  matchCodexApproval,
  matchGrokPermission,
  CODEX_THREAD_START_PARAMS,
};
