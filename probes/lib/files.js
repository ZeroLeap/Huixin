"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { isPathInside, assertInsideAuthorized } = require("./paths");

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text), "utf8"));
}

function snapshotFile(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    return {
      path: abs,
      exists: false,
      sha256: null,
      bytes: 0,
      content: null,
    };
  }
  const buf = fs.readFileSync(abs);
  const content = buf.toString("utf8");
  return {
    path: abs,
    exists: true,
    sha256: sha256Buffer(buf),
    bytes: buf.length,
    content,
  };
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function writeText(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, "utf8");
}

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}



function jsonlAppend(filePath, obj) {
  ensureDir(path.dirname(filePath));
  fs.appendFileSync(filePath, `${JSON.stringify(obj)}\n`, "utf8");
}

function writeJson(filePath, obj) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function aliasId(kind, raw) {
  if (!raw) return null;
  const short = sha256Text(String(raw)).slice(0, 12);
  return `${kind}_${short}`;
}

module.exports = {
  sha256Buffer,
  sha256Text,
  snapshotFile,
  ensureDir,
  writeText,
  readText,
  isPathInside,
  assertInsideAuthorized,
  jsonlAppend,
  writeJson,
  aliasId,
};
