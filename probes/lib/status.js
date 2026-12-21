"use strict";

function item(id, status, evidence, note) {
  return { id, status, evidence, note: note || "" };
}

function worst(statuses) {
  const rank = { FAIL: 5, BLOCKED: 4, PENDING_VERIFY: 3, UNSUPPORTED: 2, NOT_RUN: 1, PASS: 0 };
  let cur = "PASS";
  for (const s of statuses) {
    if ((rank[s] || 0) > (rank[cur] || 0)) cur = s;
  }
  return cur;
}

function quotedContains(haystack, needle) {
  if (!haystack || !needle) return false;
  return String(haystack).includes(String(needle));
}

function statusDespiteSideEffects({ waitError, failed, wouldPass }) {
  if (waitError || failed) return "PENDING_VERIFY";
  return wouldPass ? "PASS" : "FAIL";
}

function isGatePass(status) {
  return status === "PASS";
}

function exitCodeForStatus(status) {
  return status === "PASS" ? 0 : 2;
}

module.exports = { item, worst, quotedContains, isGatePass, exitCodeForStatus, statusDespiteSideEffects };
