"use strict";
const { acpPromptCapability } = require("./attachments");

function resolveSubagentCapabilities(protocol, adapter, engineId, managedSubagents) {
  if (protocol === "pi-sdk") {
    const hostCreate = adapter ? Boolean(managedSubagents) : true;
    return {
      supported: true,
      hostCreate,
      observable: true,
      controllable: true,
      provenance: "host",
      detailSource: "mh-managed",
      emptyStateNote: null,
    };
  }
  if (protocol === "codex") {
    return {
      supported: true,
      hostCreate: false,
      observable: true,
      controllable: false,
      provenance: "native",
      detailSource: "codex-collab-events",
      emptyStateNote: null,
    };
  }
  if (engineId === "claude") {
    return {
      supported: true,
      hostCreate: false,
      observable: true,
      controllable: false,
      provenance: "native",
      detailSource: "claude-task-events",
      emptyStateNote: null,
    };
  }
  if (engineId === "antigravity" && protocol === "acp" && (!adapter || adapter.antigravityTransport === "native-acp")) {
    return {
      supported: true, hostCreate: false, observable: true, controllable: false, provenance: "native",
      detailSource: "antigravity-tool-results", emptyStateNote: "引擎返回子代理编号后会显示在这里",
    };
  }
  if (engineId === "dsh") {
    return {
      supported: true,
      hostCreate: false,
      observable: false,
      controllable: false,
      provenance: "native",
      detailSource: "none",
      emptyStateNote: "该运行时未提供子任务明细",
    };
  }
  return {
    supported: null,
    hostCreate: false,
    observable: false,
    controllable: false,
    provenance: "native",
    detailSource: "none",
    emptyStateNote: "该运行时未提供子任务明细",
  };
}

// Product capabilities are distinct from raw protocol metadata. Unknown is false.
function engineCapabilities(protocol, adapter, engineId, connection) {
  const base = {
    protocol, resume: false, branch: false, image: false, canSteer: false,
    approvals: false, backgroundTasks: false, nativeSubAgents: false,
    managedPlan: false, managedSubagents: false,
    restrictionGuarantee: "none", executionModes: ["read-only"],
  };
  if (protocol === "codex") Object.assign(base, {
    resume: true, image: true, canSteer: true, approvals: true, userInput: true,
    restrictionGuarantee: "native_policy", executionModes: ["read-only", "project", "full"],
  });
  if (protocol === "acp") {
    const caps = adapter && typeof adapter.agentCapabilities === "function" ? adapter.agentCapabilities() : {};
    if (engineId === "antigravity" && !adapter && connection) {
      // Before the first turn the UI reads the configured wire. A live
      // adapter below remains authoritative (including old agy-N sessions).
      const { isAgyBinary, isInternalLegacyAgyWire } = require("./harnesses");
      const args = connection.acpArgs ?? connection.args;
      base.canSteer = (isAgyBinary(connection.command) && isInternalLegacyAgyWire(connection))
        || (isAgyBinary(connection.acpCommand || connection.command) && (!args?.length || args[0] === "acp"));
    }
    Object.assign(base, { resume: Boolean(caps.loadSession), image: acpPromptCapability(adapter, "image"),
      imageUpload: engineId !== "dsh", imageRequiresNegotiation: engineId !== "dsh",
      approvals: true, ...(engineId === "claude" ? { userInput: true } : {}), restrictionGuarantee: "native_policy", executionModes: ["read-only", "project", "full"] });
  }
  if (protocol === "pi-sdk") Object.assign(base, {
    resume: true, image: adapter ? adapter.capabilities?.image === true : true, canSteer: true, approvals: true, userInput: true, restrictionGuarantee: "controlled_tools",
    executionModes: ["read-only", "project", "full"], livePermissions: true, autoApproval: false, isolation: "in_process", shell: true, mcp: false, skills: true,
    managedPlan: adapter?.capabilities?.managedPlan === true,
    managedSubagents: adapter?.capabilities?.managedSubagents === true,
  });
  if (engineId === "dsh") {
    const caps = adapter && typeof adapter.agentCapabilities === "function" ? adapter.agentCapabilities() : {};
    Object.assign(base, { resume: Boolean(caps.sessionCapabilities && caps.sessionCapabilities.resume), image: false,
      nativeSubAgents: false, restrictionGuarantee: "none", executionModes: ["native"] });
  }
  if (engineId === "antigravity" && adapter?.antigravityTransport === "native-acp") {
    // No verified native mapping for MH's restricted execution policies yet.
    Object.assign(base, { restrictionGuarantee: "none", executionModes: ["full"] });
  }
  if (adapter) base.canSteer = adapter.canSteer === true && typeof adapter.turnSteer === "function";
  base.subagentCapabilities = resolveSubagentCapabilities(protocol, adapter, engineId, base.managedSubagents);
  return base;
}

module.exports = { engineCapabilities, resolveSubagentCapabilities };
