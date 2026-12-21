"use strict";

const REQUIRED_ENGINE_PROBES = [
  "session_create",
  "stream",
  "read_file",
  "write_file",
  "approval_allow",
  "approval_deny",
  "interrupt",
  "resume_explicit_id",
  "resume_negative",
];

const REQUIRED_HANDOFF = [
  "packet_valid",
  "a_key_finding",
  "b_independent_read",
  "verdict_consistent",
  "readonly_tree",
];

const GATE_BLOCKING = new Set(["FAIL", "BLOCKED", "NOT_RUN", "PENDING_VERIFY", "UNSUPPORTED"]);

module.exports = {
  REQUIRED_ENGINE_PROBES,
  REQUIRED_HANDOFF,
  GATE_BLOCKING,
};
