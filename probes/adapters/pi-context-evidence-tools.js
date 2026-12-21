"use strict";

// One read-only schema is shared by native MCP and the embedded Pi SDK.
// Session/owner authorization belongs to the trusted host closure, never args.
const MAX_PAGE_CHARS = 8192, DEFAULT_PAGE_CHARS = 4096, MAX_REFERENCE_CHARS = 4096;
const CONTEXT_EVIDENCE_TOOL = {
  name: "mh_read_context_evidence",
  description: "Retrieve a bounded page of the exact version of stored execution evidence referenced by mh-context-evidence:? in this conversation's context. Pass the reference unchanged. kind=message references list tool references when the handoff summary omitted tools; then retrieve the precise tool reference. offset is a zero-based UTF-16 character position, limit is a character budget (default 4096, maximum 8192); use nextOffset to continue. This reads a bounded persisted projection, not a complete original log, arbitrary file, live command, or current workspace substitute. Missing, changed or foreign evidence fails explicitly. Only this conversation's history and exact host-authorized team references are accessible; model arguments cannot choose credentials, owner, engine or filesystem paths.",
  inputSchema: { type: "object", additionalProperties: false, required: ["reference"], properties: {
    reference: { type: "string", minLength: 1, maxLength: MAX_REFERENCE_CHARS, description: "The exact mh-context-evidence:? reference supplied in this conversation's context." },
    offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: MAX_PAGE_CHARS },
  } },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
function validateContextEvidenceParams(value) {
  const fail = () => { throw Object.assign(new Error("上下文证据引用或分页无效"), { statusCode: 400, code: "CONTEXT_EVIDENCE_INVALID" }); };
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["reference", "offset", "limit"].includes(key))) fail();
  if (typeof value.reference !== "string" || !value.reference || value.reference.length > MAX_REFERENCE_CHARS || /[\x00-\x1f\x7f]/.test(value.reference)) fail();
  const offset = value.offset === undefined ? 0 : value.offset, limit = value.limit === undefined ? DEFAULT_PAGE_CHARS : value.limit;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_CHARS) fail();
  return { reference: value.reference, offset, limit };
}
function createContextEvidenceTools({ host } = {}) {
  if (!host || typeof host.read !== "function") return [];
  return [{ name: CONTEXT_EVIDENCE_TOOL.name, label: "Read versioned context evidence", description: CONTEXT_EVIDENCE_TOOL.description,
    parameters: CONTEXT_EVIDENCE_TOOL.inputSchema,
    async execute(_id, params, signal) {
      const args = validateContextEvidenceParams(params);
      if (signal?.aborted) throw Object.assign(new Error("上下文证据检索已取消"), { code: "ABORT_ERR" });
      const page = await host.read(args, signal);
      if (signal?.aborted) throw Object.assign(new Error("上下文证据检索已取消"), { code: "ABORT_ERR" });
      return { content: [{ type: "text", text: JSON.stringify(page) }], details: page };
    },
  }];
}
module.exports = { createContextEvidenceTools, CONTEXT_EVIDENCE_TOOL, validateContextEvidenceParams, MAX_PAGE_CHARS, DEFAULT_PAGE_CHARS };
