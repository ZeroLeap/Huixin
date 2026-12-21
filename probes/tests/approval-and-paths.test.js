"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { tmpDir, writeTree } = require("./helpers");
const { lexicalInside, assertInsideAuthorized, isPathInside } = require("../lib/paths");
const { selectPermissionOption, permissionOutcome, ALLOW_ONCE, REJECT_ONCE, matchCodexApproval, indexFileChangeItem } = require("../lib/approval");

function legacyIsPathInside(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

test("legacy lexical inside accepts junction escape; strict check refuses", () => {
  const root = tmpDir("proj");
  const outside = tmpDir("outside");
  fs.writeFileSync(path.join(outside, "secret.txt"), "nope");
  const link = path.join(root, "link");
  fs.symlinkSync(outside, link, "junction");
  const escaped = path.join(link, "secret.txt");
  assert.equal(legacyIsPathInside(root, escaped), true);
  const strict = assertInsideAuthorized(root, escaped, { create: false });
  assert.equal(strict.ok, false);
  assert.equal(strict.reason, "realpath_outside");
});

test("new file whose parent is missing is refused", () => {
  const root = tmpDir("proj2");
  const target = path.join(root, "missing-parent", "file.txt");
  const check = assertInsideAuthorized(root, target, { create: true });
  assert.equal(check.ok, false);
  assert.equal(check.reason, "parent_missing");
});

test("allow_once does not upgrade to allow_always", () => {
  const options = [
    { optionId: "always", kind: "allow_always", name: "Always" },
    { optionId: "rej", kind: "reject_once", name: "Reject" },
  ];
  const selected = selectPermissionOption(ALLOW_ONCE, options);
  assert.equal(selected.ok, false);
  assert.equal(selected.status, "UNSUPPORTED");
  assert.match(selected.reason, /upgrade/);
  const outcome = permissionOutcome(ALLOW_ONCE, options);
  assert.equal(outcome.outcome.outcome, "cancelled");
});

test("exact allow_once is selected when present", () => {
  const options = [
    { optionId: "once", kind: "allow_once" },
    { optionId: "always", kind: "allow_always" },
  ];
  const selected = selectPermissionOption(ALLOW_ONCE, options);
  assert.equal(selected.ok, true);
  assert.equal(selected.option.optionId, "once");
});

test("codex approval declines other-thread and outside-path requests", () => {
  const root = tmpDir("ok");
  writeTree(root, { "TARGET.txt": "x" });
  const miss = matchCodexApproval(
    { threadId: "thr_other", cwd: root },
    { threadId: "thr_mine", projectRoot: root, allowPaths: [path.join(root, "TARGET.txt")], decision: "accept" }
  );
  assert.equal(miss.ok, false);
  assert.equal(miss.decision, "decline");
});

test("move_path and stale cached item are declined", () => {
  const root = tmpDir("move");
  const target = path.join(root, "TARGET.txt");
  fs.writeFileSync(target, "x");
  const idx = new Map();
  indexFileChangeItem(idx, {
    threadId: "t1",
    turnId: "u3",
    item: {
      id: "item-move",
      type: "fileChange",
      changes: [{ path: target, kind: { type: "update", move_path: path.join(root, "..", "out.txt") }, diff: "" }],
    },
  }, "item/started");
  const expected = {
    threadId: "t1",
    turnId: "u3",
    projectRoot: root,
    allowPaths: [target],
    allowedActions: ["write"],
    decision: "accept",
  };
  const moved = matchCodexApproval({ threadId: "t1", turnId: "u3", itemId: "item-move" }, expected, idx);
  assert.equal(moved.ok, false);

  idx.set("item-old", {
    kind: "fileChange",
    paths: [target],
    hasMove: false,
    threadId: "t-other",
    turnId: "u-old",
  });
  const stale = matchCodexApproval({ threadId: "t1", turnId: "u3", itemId: "item-old" }, expected, idx);
  assert.equal(stale.ok, false);
});
