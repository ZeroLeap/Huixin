"use strict";

const path = require("path");
const crypto = require("crypto");
const { RUNS_DIR } = require("./constants");
const { ensureDir, writeJson, jsonlAppend, aliasId } = require("./files");
const { redact, redactRpcMessage, redactError } = require("./redact");

function newRunId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    d.getFullYear(),
    pad(d.getMonth() + 1),
    pad(d.getDate()),
    "-",
    pad(d.getHours()),
    pad(d.getMinutes()),
    pad(d.getSeconds()),
  ].join("");
  return `${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

function createRunContext(mode, options = {}) {
  const runId = options.runId || newRunId();
  const runDir = options.runDir || path.join(RUNS_DIR, runId);
  ensureDir(runDir);
  const aliases = {};
  const matrix = {
    runId,
    mode,
    startedAt: new Date().toISOString(),
    engines: {},
    handoff: { status: "NOT_RUN" },
  };
  writeJson(path.join(runDir, "matrix.json"), matrix);
  return { runId, runDir, aliases, matrix, cleanup: null };
}

function rememberAlias(ctx, kind, raw) {
  if (!raw) return null;
  const alias = aliasId(kind, raw);
  ctx.aliases[alias] = { kind, raw };
  return alias;
}

function engineDir(ctx, engine) {
  const dir = engine ? path.join(ctx.runDir, engine) : ctx.runDir;
  ensureDir(dir);
  return dir;
}

function logEvent(ctx, engine, event) {
  const file = path.join(engineDir(ctx, engine), "events.jsonl");
  jsonlAppend(file, redact({
    ts: new Date().toISOString(),
    ...event,
    message: event.message ? redactRpcMessage(event.message) : undefined,
    error: event.error ? redactError(event.error) : undefined,
    text: event.text ? require("./redact").redactString(event.text) : undefined,
  }));
}

function writeEngineSummary(ctx, engine, summary) {
  writeJson(path.join(engineDir(ctx, engine), "summary.json"), redact(summary));
  ctx.matrix.engines[engine] = redact(summary);
  writeJson(path.join(ctx.runDir, "matrix.json"), ctx.matrix);
}

function writeHandoff(ctx, packet, result) {
  writeJson(path.join(ctx.runDir, "handoff-packet.json"), redact(packet));
  writeJson(path.join(ctx.runDir, "handoff-result.json"), redact(result));
  ctx.matrix.handoff = redact(result);
  writeJson(path.join(ctx.runDir, "matrix.json"), ctx.matrix);
}

function finishRun(ctx, extra = {}) {
  ctx.matrix.finishedAt = new Date().toISOString();
  if (ctx.cleanup) ctx.matrix.cleanup = ctx.cleanup;
  Object.assign(ctx.matrix, extra);
  writeJson(path.join(ctx.runDir, "matrix.json"), redact(ctx.matrix));
  writeJson(path.join(ctx.runDir, "id-aliases.json"), {
    note: "Maps stable aliases to native session/thread IDs. Not credentials.",
    aliases: ctx.aliases,
  });
  return ctx.matrix;
}

module.exports = {
  newRunId,
  createRunContext,
  rememberAlias,
  engineDir,
  logEvent,
  writeEngineSummary,
  writeHandoff,
  finishRun,
};
