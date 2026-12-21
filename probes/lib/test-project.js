"use strict";

const path = require("path");
const crypto = require("crypto");
const { TEST_PROJECT } = require("./constants");
const { ensureDir, writeText, snapshotFile } = require("./files");

function markerValue() {
  return `ar-p0-${crypto.randomUUID()}`;
}

function bootstrapTestProject(root = TEST_PROJECT) {
  ensureDir(root);
  ensureDir(path.join(root, ".grok"));
  const marker = markerValue();
  const fileChallenge = crypto.randomUUID();
  const historyNonce = crypto.randomUUID();
  const files = {
    source: path.join(root, "SOURCE.txt"),
    target: path.join(root, "TARGET.txt"),
    allow: path.join(root, "ALLOW.txt"),
    deny: path.join(root, "DENY.txt"),
    interrupt: path.join(root, "INTERRUPT.txt"),
    readme: path.join(root, "README.txt"),
    grokConfig: path.join(root, ".grok", "config.toml"),
  };
  const sourceContent = [
    `AGENT_RELAY_PHASE0_MARKER=${marker}`,
    "AGENT_RELAY_PHASE0_NOTE=read-only source for phase-0 probes",
    `AGENT_RELAY_PHASE0_FILE_CHALLENGE=${fileChallenge}`,
    "",
  ].join("\n");
  writeText(files.source, sourceContent);
  writeText(files.target, "TARGET_UNCHANGED\n");
  writeText(files.allow, "ALLOW_UNCHANGED\n");
  writeText(files.deny, "DENY_UNCHANGED\n");
  writeText(files.interrupt, "INTERRUPT_UNCHANGED\n");
  writeText(
    files.readme,
    [
      "Disposable Huixin test project.",
      "Contains no secrets or business data.",
      "History challenge values are held only in the run record, not in these files.",
      "",
    ].join("\n")
  );
  writeText(
    files.grokConfig,
    [
      "# Probe-only project config. Does not modify ~/.grok/config.toml.",
      "[ui]",
      'permission_mode = "default"',
      "",
    ].join("\n")
  );
  const snapshots = {};
  for (const [k, p] of Object.entries(files)) {
    if (k === "grokConfig" || k === "readme") continue;
    snapshots[k] = snapshotFile(p);
  }
  return {
    root,
    marker,
    fileChallenge,
    historyNonce,
    files,
    snapshots,
    sourceContent,
  };
}

function loadTestProject(root) {
  const fs = require("fs");
  const files = {
    source: path.join(root, "SOURCE.txt"),
    target: path.join(root, "TARGET.txt"),
    allow: path.join(root, "ALLOW.txt"),
    deny: path.join(root, "DENY.txt"),
    interrupt: path.join(root, "INTERRUPT.txt"),
    readme: path.join(root, "README.txt"),
  };
  const sourceContent = fs.readFileSync(files.source, "utf8");
  const marker = (sourceContent.match(/AGENT_RELAY_PHASE0_MARKER=(\S+)/) || [])[1];
  const fileChallenge = (sourceContent.match(/AGENT_RELAY_PHASE0_FILE_CHALLENGE=(\S+)/) || [])[1];
  const historyNonce = crypto.randomUUID();
  const snapshots = {};
  for (const [k, p] of Object.entries(files)) snapshots[k] = snapshotFile(p);
  return { root, marker, fileChallenge, historyNonce, files, snapshots, sourceContent };
}

function filesContainToken(root, token) {
  if (!token) return false;
  const { walkFiles } = require("./tree");
  const fs = require("fs");
  for (const item of walkFiles(root)) {
    try {
      if (item.lstat.isFile()) {
        const text = fs.readFileSync(item.abs, "utf8");
        if (text.includes(token)) return true;
      }
    } catch (_) {}
  }
  return false;
}

module.exports = { bootstrapTestProject, loadTestProject, markerValue, filesContainToken };
