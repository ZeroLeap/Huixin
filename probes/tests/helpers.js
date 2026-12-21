"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { ensureDir, writeJson, writeText } = require("../lib/files");

function tmpDir(prefix) {
  const dir = path.join(os.tmpdir(), `agent-relay-r1-${prefix}-${crypto.randomBytes(4).toString("hex")}`);
  ensureDir(dir);
  return dir;
}

function writeTree(root, files) {
  ensureDir(root);
  for (const [rel, content] of Object.entries(files)) {
    writeText(path.join(root, rel), content);
  }
}

module.exports = { tmpDir, writeTree, writeJson, ensureDir };
