"use strict";

const TRANSPORT_TYPES = new Set([
  "rpc_in",
  "rpc_out",
  "stderr",
  "process_spawn",
  "process_exit",
  "process_error",
  "stdout_non_json",
  "notification_handler_error",
]);

function isBusinessEvent(event) {
  if (!event || typeof event !== "object") return false;
  if (event.type && TRANSPORT_TYPES.has(event.type)) return false;
  if (event.type === "notification" || event.type === "server_request" || event.type === "approval_response" || event.type === "permission_response") {
    return true;
  }
  return Boolean(event.method);
}

function businessEvents(events) {
  return (events || []).filter(isBusinessEvent);
}

module.exports = { isBusinessEvent, businessEvents, TRANSPORT_TYPES };
