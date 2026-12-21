"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

function tmpDir(prefix) {
  const dir = path.join(os.tmpdir(), `agent-relay-app-${prefix}-${crypto.randomBytes(4).toString("hex")}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function waitUntil(fn, ms = 1000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (fn()) {
          resolve();
          return;
        }
      } catch (_) {}
      if (Date.now() - started > ms) {
        reject(new Error("waitUntil timeout"));
        return;
      }
      setTimeout(tick, 5);
    };
    tick();
  });
}

function lastJson(adapter) {
  const line = adapter.client.written[adapter.client.written.length - 1];
  return JSON.parse(line);
}

function parseWritten(adapter) {
  return (adapter.client.written || []).map((line, i) => ({ i, msg: JSON.parse(line) }));
}

async function replyMethod(adapter, method, result, answered) {
  let req = null;
  await waitUntil(() => {
    req = parseWritten(adapter).map((x) => x.msg).find((m) => m.method === method && m.id != null && !answered.has(m.id));
    return Boolean(req);
  }, 2000);
  answered.add(req.id);
  adapter.client.ingestLine(JSON.stringify({ id: req.id, result }));
  return req;
}

async function cleanupFakeSend(holder, sendP) {
  const adapter = holder && holder.adapter;
  if (adapter && adapter.client && typeof adapter.client.ingestLine === "function") {
    try {
      adapter.client.ingestLine(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "thr_1", turn: { id: "u1", status: "interrupted" } },
      }));
    } catch (_) {}
  }
  if (sendP) {
    try { await sendP; } catch (_) {}
  }
  if (adapter && typeof adapter.close === "function") {
    try { await adapter.close(); } catch (_) {}
  }
}

module.exports = { tmpDir, waitUntil, lastJson, parseWritten, replyMethod, cleanupFakeSend };
