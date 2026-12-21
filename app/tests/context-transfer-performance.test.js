"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { planTransfer } = require("../lib/context");
const { planExecutionEvidence } = require("../lib/context-evidence");

test("compacted transfer checks history in linear work and keeps external rows in chronological input order", () => {
  let idReads = 0;
  const rows = Array.from({ length: 512 }, (_, i) => ({
    get id() { idReads++; return String(i); },
    role: "user", text: "row " + i,
  }));
  const duplicate = { id: "20", role: "user", text: "later duplicate" };
  const external = { id: "external", role: "user", text: "team result" };
  const session = { id: "synthetic", messages: [...rows, duplicate] };
  const options = { session, engine: "codex", currentText: "next", compact: { throughMessageId: "255", summary: "summary" } };
  const full = planTransfer({ ...options, unseen: [...rows, external, duplicate] });
  assert.ok(idReads < rows.length * 10, "the compact checkpoint or prefix must not be rescanned for each row");
  assert.deepEqual(full.included, [...rows.slice(256), external]);
  assert.deepEqual(full.fullyIncluded, full.included);
  assert.equal(full.lastIncludedId, "external");
  // Unseen history can also be much smaller than its compacted prefix.
  const incremental = planTransfer({ ...options, unseen: [rows[0], duplicate, rows[511], external] });
  assert.deepEqual(incremental.included, [rows[511], external]);
  const streamed = planTransfer({ ...options, unseen: new Set([rows[0], external]) });
  assert.deepEqual(streamed.included, [external]);
  const missing = planTransfer({ ...options, compact: { throughMessageId: "gone", summary: "summary" }, unseen: [rows[0], external] });
  assert.deepEqual(missing.included, [rows[0], external]);
});

test("evidence scans the newest 128 agent rows and counts every older agent occurrence in mixed history", () => {
  const old = { id: "old", role: "agent" };
  const messages = [old, null, old, { role: "user" }];
  for (let i = 0; i < 128; i++) messages.push({ id: String(i), role: "agent" }, { role: "user" });
  const result = planExecutionEvidence({ session: { id: "synthetic" }, messages, maxChars: 4000 });
  assert.equal(result.coverage.unknownMessages, 2);
  assert.equal(result.coverage.projectionComplete, false);
  assert.deepEqual([...result.incompleteMessages], [old]);
});
