"use strict";
const crypto = require("node:crypto");

// Only trusted scheduler code may attach a frozen execution binding to a send.
const NATIVE_EXECUTION_BINDING = Symbol("nativeExecutionBinding");
const MODEL_TOOL_CONFIGURATION_BINDING = Symbol("modelToolConfigurationBinding");

function connectionBinding(connections, engine, protocol) {
  const connection = connections?.[engine] || {};
  if (connection.enabled === false) throw Object.assign(new Error("接入已停用，请启用后重新提交"), { statusCode: 409, code: "ENGINE_UNAVAILABLE" });
  // Labels and version-scan timestamps do not change the configured entry point.
  // Never persist or expose the original command, args or identity values here.
  return crypto.createHash("sha256").update(JSON.stringify({
    version: 1, engine, protocol,
    command: connection.command || null, args: connection.args || null,
    acpCommand: connection.acpCommand || null, acpArgs: connection.acpArgs || null,
    accountConnectionId: connection.accountConnectionId || "local-native",
    identityRevision: connection.identityRevision ?? null,
    enabled: true,
  })).digest("hex");
}

function bindingConflict() {
  return Object.assign(new Error("接入执行配置已变化，原任务未启动；请核对配置后重新提交"), { statusCode: 409, code: "NATIVE_BINDING_CHANGED" });
}

module.exports = { NATIVE_EXECUTION_BINDING, MODEL_TOOL_CONFIGURATION_BINDING, connectionBinding, bindingConflict };
