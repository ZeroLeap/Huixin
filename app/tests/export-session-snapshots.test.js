"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { createStore } = require("../lib/store");
const { LOCK_NAME, CLAIM_NAME } = require("../lib/store-ownership");
const cli = require.resolve("../../tools/export-session-snapshots.cjs");
const { exportSessionSnapshots } = require(cli);

const MAIN = "state.json", BACKUP = MAIN + ".last-good";
const read = (dir, name = MAIN) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mh-snapshot-export-"));
  const source = path.join(base, "copy"), output = path.join(base, "flattened");
  fs.mkdirSync(source);
  t.after(() => {
    assert.equal(path.dirname(base), path.resolve(os.tmpdir()));
    assert.match(path.basename(base), /^mh-snapshot-export-/);
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, source, output };
}

test("offline export expands both cold generations and execution markers without restart recovery", t => {
  const { source, output } = fixture(t);
  const store = createStore(source);
  try {
    const cold = { id: "cold", archived: true, rev: 1, originalTask: "opening", messages: [
      { id: "first", role: "user", text: "opening" },
    ] };
    const reply = { id: "answer", role: "agent", memberId: "m", taskId: "task", status: "streaming",
      execution: { items: [{ id: "op", kind: "read", title: "example", status: "done" }] },
      tools: [{ id: "op", kind: "read", summary: "example", detail: "", status: "done" }] };
    const mirror = { ...structuredClone(reply), id: "mirror", laneSessionId: "lane", laneMessageId: "answer" };
    store.state.sessions = {
      cold,
      parent: { id: "parent", busy: true, groupLanes: { m: "lane" }, messages: [mirror] },
      lane: { id: "lane", busy: true, parentSessionId: "parent", groupLane: { parentSessionId: "parent", memberId: "m" }, messages: [reply] },
    };
    store.save();
    cold.rev++;
    cold.messages.push({ id: "second", role: "user", text: "new" });
    store.save();
  } finally { store.close(); }
  const before = [read(source), read(source, BACKUP)];
  assert.ok(before[0].sessions.cold._bodyV1);
  assert.ok(before[0].sessions.parent.messages[0]._laneItemsV1);
  assert.ok(before[0].sessions.lane.messages[0]._toolRowsV1);
  fs.writeFileSync(path.join(source, "ignore.txt"), "synthetic");
  const result = spawnSync(process.execPath, [cli, source, output], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(output).sort(), [MAIN, BACKUP]);
  for (const [name, count] of [[MAIN, 2], [BACKUP, 1]]) {
    const { cold, parent, lane } = read(output, name).sessions;
    assert.equal(cold.messages.length, count);
    assert.equal(cold.originalTask, "opening");
    assert.equal(cold._bodyV1, undefined);
    assert.equal(parent.busy, true);
    assert.equal(parent.messages[0].status, "streaming");
    assert.equal(parent.messages[0].execution.items[0].id, "op");
    assert.deepEqual(parent.messages[0].tools, lane.messages[0].tools);
    assert.equal(lane.messages[0].tools[0].summary, "example");
  }
  assert.deepEqual([read(source), read(source, BACKUP)], before);
});

test("legacy primary alone is copied intact and existing destinations, nested paths and locks are refused", t => {
  const { source, output } = fixture(t);
  const state = { version: 1, sessions: { old: { id: "old", messages: [] } } };
  fs.writeFileSync(path.join(source, MAIN), JSON.stringify(state));
  for (const file of [LOCK_NAME, CLAIM_NAME]) {
    fs.writeFileSync(path.join(source, file), "locked");
    assert.throws(() => exportSessionSnapshots(source, output), { code: "SOURCE_LOCKED" });
    fs.unlinkSync(path.join(source, file));
  }
  assert.throws(() => exportSessionSnapshots(source, path.join(source, "inside")), { code: "OUTPUT_INSIDE_SOURCE" });
  assert.deepEqual(exportSessionSnapshots(source, output), [MAIN]);
  assert.throws(() => exportSessionSnapshots(source, output), { code: "OUTPUT_EXISTS" });
  assert.throws(() => exportSessionSnapshots(source, path.join(output, MAIN)), { code: "OUTPUT_EXISTS" });
  assert.deepEqual(read(output), state);
});

test("a missing body or malformed backup never publishes a partial directory or prints source fragments", t => {
  const { source, output, base } = fixture(t);
  const store = createStore(source);
  try {
    store.state.sessions.cold = { id: "cold", archived: true, messages: [{ id: "a", role: "user", text: "body" }] };
    store.save();
  } finally { store.close(); }
  fs.renameSync(path.join(source, "sessions"), path.join(base, "missing"));
  assert.throws(() => exportSessionSnapshots(source, output));
  assert.equal(fs.existsSync(output), false);
  fs.renameSync(path.join(base, "missing"), path.join(source, "sessions"));
  fs.writeFileSync(path.join(source, BACKUP), "invalid JSON with private input");
  const result = spawnSync(process.execPath, [cli, source, output], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /private input/);
  assert.deepEqual(fs.readdirSync(base), ["copy"]);
});

test("a source modification during staging prevents publication", t => {
  const { source, output, base } = fixture(t);
  const file = path.join(source, MAIN);
  fs.writeFileSync(file, JSON.stringify({ sessions: {} }));
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (path.basename(to) === MAIN) fs.appendFileSync(file, "\n");
    return rename(from, to);
  });
  assert.throws(() => exportSessionSnapshots(source, output), { code: "SOURCE_CHANGED" });
  assert.deepEqual(fs.readdirSync(base), ["copy"]);
});
