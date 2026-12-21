"use strict";

const fs = require("fs");
const path = require("path");
const { sha256Buffer } = require("./files");

function walkFiles(root, out = [], relBase = "") {
  if (!fs.existsSync(root)) return out;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const abs = path.join(root, entry.name);
    let lstat;
    try {
      lstat = fs.lstatSync(abs);
    } catch (_) {
      continue;
    }
    if (lstat.isDirectory() && !lstat.isSymbolicLink()) {
      walkFiles(abs, out, rel);
    } else {
      out.push({ rel: rel.replace(/\\/g, "/"), abs, lstat });
    }
  }
  return out;
}

function snapshotTree(root) {
  const files = {};
  for (const item of walkFiles(root)) {
    let sha256 = null;
    let bytes = 0;
    try {
      if (item.lstat.isSymbolicLink()) {
        sha256 = `symlink:${fs.readlinkSync(item.abs)}`;
      } else if (item.lstat.isFile()) {
        const buf = fs.readFileSync(item.abs);
        bytes = buf.length;
        sha256 = sha256Buffer(buf);
      } else {
        sha256 = `other:${item.lstat.mode}`;
      }
    } catch (err) {
      sha256 = `unreadable:${err.code || "err"}`;
    }
    files[item.rel] = { sha256, bytes };
  }
  return { root, files };
}

function diffTrees(before, after) {
  const added = [];
  const removed = [];
  const modified = [];
  const beforeFiles = (before && before.files) || {};
  const afterFiles = (after && after.files) || {};
  for (const rel of Object.keys(afterFiles)) {
    if (!beforeFiles[rel]) added.push(rel);
    else if (beforeFiles[rel].sha256 !== afterFiles[rel].sha256) modified.push(rel);
  }
  for (const rel of Object.keys(beforeFiles)) {
    if (!afterFiles[rel]) removed.push(rel);
  }
  return { added, removed, modified, changed: added.length + removed.length + modified.length > 0 };
}

module.exports = { snapshotTree, diffTrees, walkFiles };
