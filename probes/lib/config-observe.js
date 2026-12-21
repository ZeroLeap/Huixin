"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

function observeLines(file, testFn) {
  if (!fs.existsSync(file)) {
    return {
      status: "unknown",
      reason: "file_missing",
      observedAt: null,
      source: file,
      lines: [],
    };
  }
  const text = fs.readFileSync(file, "utf8");
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (/key|token|secret|password|cookie/i.test(trimmed)) continue;
    if (testFn(trimmed)) lines.push(trimmed);
  }
  return {
    status: "observed",
    observedAt: new Date().toISOString(),
    source: file,
    lines,
  };
}

function observeLocalModels() {
  const grok = observeLines(
    path.join(os.homedir(), ".grok", "config.toml"),
    (line) => /^(default|permission_mode)\s*=/.test(line) || /^default_reasoning_effort\s*=/.test(line)
  );
  const grokModels = observeLines(
    path.join(os.homedir(), ".grok", "config.toml"),
    (line) => /^default\s*=/.test(line)
  );
  const codex = observeLines(
    path.join(os.homedir(), ".codex", "config.toml"),
    (line) => /^(model|approval_policy|sandbox_mode)\s*=/.test(line)
  );
  return { grok, grokModels, codex };
}

module.exports = { observeLines, observeLocalModels };
