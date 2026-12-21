"use strict";
const fs = require("node:fs/promises"), constants = require("node:fs").constants;
const path = require("node:path"), crypto = require("node:crypto");
const MAX_RECORD_BYTES = 262144, DEFAULT_PAGE_BYTES = 8192, MAX_PAGE_BYTES = 16384;
const supported = new Set(["mh_read_file", "mh_read_files", "mh_run_command"]);
const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const referencePattern = /^ev_[a-f0-9]{64}$/;
const fault = (code, message) => Object.assign(new Error(message), { code });
const inputError = () => fault("PI_EVIDENCE_INPUT_INVALID", "不可变工具证据参数无效；仅接受本会话的reference与有界offset/limit");
const unavailable = () => fault("PI_EVIDENCE_UNAVAILABLE", "原版本工具证据不可恢复：引用缺失、归属不符或完整性校验失败；当前文件路径不能替代旧证据");
const identity = value => typeof value === "string" && value.length > 0 && value.length <= 512 && !value.includes("\0");
const STABLE_PROJECTION_POLICY = Object.freeze({ version: 1, mode: "stable-v1", maxChars: 16384 });
function isStableProjectionPolicy(value) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 3
    && value.version === STABLE_PROJECTION_POLICY.version && value.mode === STABLE_PROJECTION_POLICY.mode && value.maxChars === STABLE_PROJECTION_POLICY.maxChars;
}
function frozenProjectionPolicy(value) { if (!isStableProjectionPolicy(value)) throw inputError(); return Object.freeze({ ...STABLE_PROJECTION_POLICY }); }
function createToolEvidenceStore({ sessionRoot, ownerSessionId, mhSessionId = null, projectionPolicy = null } = {}) {
  if (!path.isAbsolute(sessionRoot || "") || !identity(ownerSessionId) || mhSessionId != null && !identity(mhSessionId)) throw inputError();
  const requestedProjection = projectionPolicy == null ? null : frozenProjectionPolicy(projectionPolicy);
  const root = path.resolve(sessionRoot), archive = path.join(root, "tool-evidence"), ownerDir = path.join(archive, digest(ownerSessionId));
  async function directory(target, create) {
    if (create && target !== root) await fs.mkdir(target).catch(error => { if (error.code !== "EEXIST") throw error; });
    const stat = await fs.lstat(target);
    if (!stat.isDirectory() || stat.isSymbolicLink() || path.resolve(await fs.realpath(target)) !== target) throw unavailable();
  }
  async function checkDirectories(create) { for (const target of [root, archive, ownerDir]) await directory(target, create); }
  function binding({ turnId = null, taskId = null, toolCallId, toolName }) {
    if (!identity(toolCallId) || !supported.has(toolName) || turnId != null && !identity(turnId) || taskId != null && !identity(taskId)) throw inputError();
    return { ownerSessionId, mhSessionId, turnId, taskId, toolCallId, toolName };
  }
  const referenceFor = (owner, contentHash, policy = null) => `ev_${digest(JSON.stringify([owner.ownerSessionId, owner.mhSessionId, owner.turnId, owner.taskId, owner.toolCallId, owner.toolName, contentHash,
    ...(policy ? ["projection-policy", policy] : [])]))}`;
  async function load(reference) {
    if (!referencePattern.test(reference || "")) throw inputError();
    let handle;
    try {
      await checkDirectories(false);
      const target = path.join(ownerDir, `${reference}.json`);
      handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES + 8192 || path.resolve(await fs.realpath(target)) !== target) throw unavailable();
      const bytes = Buffer.alloc(stat.size); let position = 0;
      while (position < bytes.length) { const read = await handle.read(bytes, position, bytes.length - position, position); if (!read.bytesRead) throw unavailable(); position += read.bytesRead; }
      const record = JSON.parse(bytes.toString("utf8"));
      const stableEnvelope = record.version === 2;
      if (![1, 2].includes(record.version) || stableEnvelope && !isStableProjectionPolicy(record.projectionPolicy)
        || !stableEnvelope && Object.prototype.hasOwnProperty.call(record, "projectionPolicy")
        || record.owner?.ownerSessionId !== ownerSessionId || record.owner?.mhSessionId !== mhSessionId
        || Object.keys(record.owner).some(key => !["ownerSessionId", "mhSessionId", "turnId", "taskId", "toolCallId", "toolName"].includes(key))
        || !referencePattern.test(record.reference) || record.reference !== reference || !/^[a-f0-9]{64}$/.test(record.contentHash)
        || record.bytes !== Buffer.byteLength(JSON.stringify(record.payload)) || digest(JSON.stringify(record.payload)) !== record.contentHash
        || referenceFor(record.owner, record.contentHash, stableEnvelope ? frozenProjectionPolicy(record.projectionPolicy) : null) !== reference
        || !Array.isArray(record.payload?.content) || record.payload.content.some(part => part?.type !== "text" || typeof part.text !== "string")) throw unavailable();
      await checkDirectories(false);
      const after = await fs.lstat(target);
      if (after.isSymbolicLink() || after.nlink !== 1 || after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size) throw unavailable();
      return record;
    } catch (error) { if (error.code === "PI_EVIDENCE_INPUT_INVALID") throw error; throw unavailable(); }
    finally { if (handle) { try { await handle.close(); } catch { throw unavailable(); } } }
  }
  function descriptor(record) { return { ...record.owner, reference: record.reference, contentHash: record.contentHash,
    recoverable: true, format: "tool-result-v1", bytes: record.bytes,
    ...(record.version === 2 ? { projectionPolicy: frozenProjectionPolicy(record.projectionPolicy) } : {}) }; }
  async function capture(args) {
    const owner = binding(args), result = args.result;
    const absent = reason => ({ ...owner, recoverable: false, reason, format: "tool-result-v1" });
    if (!Array.isArray(result?.content) || result.content.some(part => part?.type !== "text" || typeof part.text !== "string")) return absent("unsupported_content");
    const { toolEvidence: _previous, ...details } = result.details && typeof result.details === "object" && !Array.isArray(result.details) ? result.details : {};
    let encoded;
    try { encoded = JSON.stringify({ content: result.content, details }); } catch { return absent("unsupported_content"); }
    const bytes = Buffer.byteLength(encoded);
    if (bytes > MAX_RECORD_BYTES) return absent("result_too_large");
    const policy = requestedProjection && result.isError !== true && (details.exitCode == null || details.exitCode === 0) ? requestedProjection : null;
    const contentHash = digest(encoded), reference = referenceFor(owner, contentHash, policy);
    const record = { version: policy ? 2 : 1, reference, owner, contentHash, bytes, payload: JSON.parse(encoded),
      ...(policy ? { projectionPolicy: policy } : {}) };
    let handle, created = false;
    try {
      await checkDirectories(true);
      const target = path.join(ownerDir, `${reference}.json`);
      try { handle = await fs.open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600); created = true; }
      catch (error) { if (error.code !== "EEXIST") throw error; return descriptor(await load(reference)); }
      await handle.writeFile(JSON.stringify(record), "utf8"); await handle.sync(); await handle.close(); handle = null;
      return descriptor(await load(reference));
    } catch { return { ...absent(created ? "snapshot_incomplete" : "storage_unavailable"), contentHash }; }
    finally { if (handle) { try { await handle.close(); } catch { return { ...absent("snapshot_close_failed"), contentHash }; } } }
  }
  async function read(params = {}, signal) {
    if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(key => !["reference", "offset", "limit"].includes(key))) throw inputError();
    const { reference, offset = 0, limit = DEFAULT_PAGE_BYTES } = params;
    if (!referencePattern.test(reference || "") || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 4 || limit > MAX_PAGE_BYTES) throw inputError();
    if (signal?.aborted) throw fault("ABORT_ERR", "工具证据检索已取消");
    const record = await load(reference), chars = Array.from(record.payload.content.map(part => part.text).join("\n"));
    if (offset > chars.length) throw inputError();
    let end = offset, bytes = 0;
    while (end < chars.length) { const size = Buffer.byteLength(chars[end]); if (bytes + size > limit) break; bytes += size; end++; }
    if (signal?.aborted) throw fault("ABORT_ERR", "工具证据检索已取消");
    const proof = descriptor(record), nextOffset = end < chars.length ? end : null;
    const header = `[不可变工具证据 reference=${reference} contentHash=${record.contentHash} offset=${offset} nextOffset=${nextOffset ?? "end"} totalCharacters=${chars.length}]\n`;
    const sourceDetails = Object.fromEntries(Object.entries(record.payload.details || {}).filter(([_key, value]) =>
      value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || typeof value === "string" && value.length <= 512).slice(0, 20));
    return { content: [{ type: "text", text: header + chars.slice(offset, end).join("") }],
      details: { toolEvidence: proof, offset, nextOffset, totalCharacters: chars.length, pageBytes: bytes, sourceDetails } };
  }
  return { capture, read };
}
function createEvidenceTool(store) {
  return { name: "mh_read_tool_result", label: "Read original tool evidence",
    description: "Retrieve a bounded page of the exact immutable result from an earlier mh_read_file, mh_read_files or mh_run_command call in this native session. Use the reference in a compacted result; never substitute the current project file for old evidence. offset is a zero-based Unicode character index. limit is a byte budget (default 8192, maximum 16384); use nextOffset to continue. Missing/corrupt/foreign evidence returns an explicit unrecoverable error. This reads the original returned content, not an unbounded full file or command log.",
    parameters: { type: "object", additionalProperties: false, required: ["reference"], properties: {
      reference: { type: "string", pattern: "^ev_[a-f0-9]{64}$" }, offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 4, maximum: MAX_PAGE_BYTES },
    } },
    execute: (_id, params, signal) => store.read(params, signal),
  };
}
module.exports = { createToolEvidenceStore, createEvidenceTool, MAX_RECORD_BYTES, DEFAULT_PAGE_BYTES, MAX_PAGE_BYTES,
  STABLE_PROJECTION_POLICY, isStableProjectionPolicy };
