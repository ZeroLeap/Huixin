"use strict";

// Source-backed paging. Temporary files contain offsets, counts and branch
// hashes only; conversation text is read from its original native file.
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path"), crypto = require("node:crypto");
const { classifyClaudeNotice, isExplicitClaudeHuman } = require("./native-history-notices");
const MAX_LINE_BYTES = 32 * 1024 * 1024, MESSAGE_BYTES = 72, NODE_BYTES = 144;
const fail = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
const digest = value => crypto.createHash("sha256").update(String(value)).digest();
const stamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const clean = value => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "") : "";
const parts = value => typeof value === "string" ? clean(value) : Array.isArray(value) ? value.filter(p => p && ["text", "input_text", "output_text"].includes(p.type) && typeof p.text === "string").map(p => clean(p.text)).join("\n") : "";
const roleCode = value => value === "user" ? 1 : value === "agent" || value === "assistant" ? 2 : 0;
const phaseCode = value => value === "commentary" ? 1 : value === "final_answer" ? 2 : 0;
const phaseName = value => value === 1 ? "commentary" : value === 2 ? "final_answer" : undefined;
const number = (buffer, offset) => Number(buffer.readBigUInt64LE(offset));
const putNumber = (buffer, value, offset) => buffer.writeBigUInt64LE(BigInt(value), offset);
function grokNotification(row) {
  if (row.method !== undefined) {
    if (!["session/update", "_x.ai/session/update"].includes(row.method) || !row.params || typeof row.params !== "object") return null;
    return { ...row.params, isXai: row.method === "_x.ai/session/update" };
  }
  return { ...row, isXai: false };
}

async function scan(handle, start, end, consume, malformed) {
  let position = start, lineStart = start, chunks = [], length = 0, line = 0;
  async function finish(at) {
    line++;
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, length); chunks = []; length = 0;
    const value = bytes.toString("utf8").trim(); if (!value) return;
    let row;
    try { row = JSON.parse(value); } catch (_) { malformed?.(); return; }
    if (!row || typeof row !== "object" || Array.isArray(row)) { malformed?.(); return; }
    await consume(row, { start: lineStart, end: at, line });
  }
  while (position < end) {
    const buffer = Buffer.alloc(Math.min(64 * 1024, end - position)), next = await handle.read(buffer, 0, buffer.length, position);
    if (!next.bytesRead) throw fail(409, "native_history_source_changed");
    const bytes = buffer.subarray(0, next.bytesRead); let from = 0;
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10) {
      const piece = bytes.subarray(from, i); if (piece.length) { chunks.push(piece); length += piece.length; }
      if (length > MAX_LINE_BYTES) throw fail(413, "native_history_record_too_large");
      await finish(position + i + 1); lineStart = position + i + 1; from = i + 1;
    }
    if (from < bytes.length) { chunks.push(bytes.subarray(from)); length += bytes.length - from; }
    if (length > MAX_LINE_BYTES) throw fail(413, "native_history_record_too_large");
    position += next.bytesRead;
  }
  if (length) await finish(end);
}

class NumberStack {
  constructor(handle) { this.handle = handle; this.count = 0; }
  async push(value) { const b = Buffer.alloc(8); putNumber(b, value, 0); await this.handle.write(b, 0, 8, this.count * 8); this.count++; }
  async get(index) { if (index < 0 || index >= this.count) throw fail(500, "native_history_index_invalid"); const b = Buffer.alloc(8); const result = await this.handle.read(b, 0, 8, index * 8); if (result.bytesRead !== 8) throw fail(500, "native_history_index_invalid"); return number(b, 0); }
  async truncate(count) { this.count = Math.max(0, Math.min(this.count, count)); await this.handle.truncate(this.count * 8); }
}
class Messages {
  constructor(handle) { this.handle = handle; this.count = 0; }
  async write(index, row) {
    const b = Buffer.alloc(MESSAGE_BYTES); putNumber(b, row.start, 0); putNumber(b, row.end, 8); putNumber(b, row.totalChars, 16);
    b[24] = roleCode(row.role); b[25] = phaseCode(row.phase); b[26] = row.kind === "kimi2-step" ? 1 : 0;
    if (row.stepHash && /^[a-f0-9]{64}$/.test(row.stepHash)) Buffer.from(row.stepHash, "hex").copy(b, 32);
    await this.handle.write(b, 0, b.length, index * MESSAGE_BYTES);
  }
  async push(row) { await this.write(this.count, row); this.count++; }
  async replaceTail(row) { if (!this.count) return this.push(row); await this.write(this.count - 1, row); }
  async get(index) {
    if (index < 0 || index >= this.count) throw fail(500, "native_history_index_invalid");
    const b = Buffer.alloc(MESSAGE_BYTES), result = await this.handle.read(b, 0, b.length, index * MESSAGE_BYTES);
    if (result.bytesRead !== b.length) throw fail(500, "native_history_index_invalid");
    return { start: number(b, 0), end: number(b, 8), totalChars: number(b, 16), role: b[24] === 1 ? "user" : "agent", phase: phaseName(b[25]), ...(b[26] === 1 ? { kind: "kimi2-step", stepHash: b.subarray(32, 64).toString("hex") } : {}) };
  }
  async truncate(count) { this.count = Math.max(0, Math.min(this.count, count)); await this.handle.truncate(this.count * MESSAGE_BYTES); }
}
class Nodes {
  constructor(handle, createStack, partial) { this.handle = handle; this.createStack = createStack; this.partial = partial; this.buckets = Buffer.alloc(65536 * 8); this.count = 0; this.lastVisible = null; }
  async put(id, parentId, row) {
    if (typeof id !== "string" || !id || id.length > 2048) { this.partial("invalid_branch_id"); return; }
    const hash = digest(id), bucket = hash.readUInt16LE(0) * 8, b = Buffer.alloc(NODE_BYTES), pointer = this.count * NODE_BYTES + 1;
    hash.copy(b, 0); if (typeof parentId === "string" && parentId) digest(parentId).copy(b, 32);
    putNumber(b, number(this.buckets, bucket), 64); putNumber(b, row.start, 72); putNumber(b, row.end, 80); putNumber(b, row.totalChars || 0, 88);
    b[96] = roleCode(row.role); b[97] = row.visible ? 1 : 0; b[98] = phaseCode(row.phase); putNumber(b, row.line || 0, 136);
    await this.handle.write(b, 0, b.length, this.count * NODE_BYTES); this.count++; putNumber(this.buckets, pointer, bucket);
    if (row.visible) this.lastVisible = hash;
  }
  async lookup(hash) {
    let pointer = number(this.buckets, hash.readUInt16LE(0) * 8), remaining = this.count + 1;
    while (pointer && remaining-- > 0) {
      const b = Buffer.alloc(NODE_BYTES), result = await this.handle.read(b, 0, b.length, pointer - 1);
      if (result.bytesRead !== b.length) throw fail(500, "native_history_index_invalid");
      if (b.subarray(0, 32).equals(hash)) return { hash, parent: b.subarray(32, 64), start: number(b, 72), end: number(b, 80), totalChars: number(b, 88), role: b[96] === 1 ? "user" : "agent", visible: b[97] === 1, phase: phaseName(b[98]), line: number(b, 136), pointer };
      pointer = number(b, 64);
    }
    return null;
  }
  async *chain(options = {}) {
    let current = options.leafId ? await this.lookup(digest(options.leafId)) : this.lastVisible ? await this.lookup(this.lastVisible) : null;
    const reverse = await this.createStack(); let previous = Infinity;
    while (current) {
      if (current.start >= previous) { this.partial("branch_cycle_or_out_of_order"); break; }
      previous = current.start;
      if (options.includeInvisible || current.visible) await reverse.push(current.pointer);
      if (current.parent.equals(Buffer.alloc(32))) break;
      const parent = await this.lookup(current.parent);
      if (!parent) this.partial("branch_parent_unavailable"); current = parent;
    }
    for (let i = reverse.count - 1; i >= 0; i--) {
      const b = Buffer.alloc(NODE_BYTES), pointer = await reverse.get(i); await this.handle.read(b, 0, b.length, pointer - 1);
      yield { start: number(b, 72), end: number(b, 80), totalChars: number(b, 88), role: b[96] === 1 ? "user" : "agent", visible: b[97] === 1, phase: phaseName(b[98]), line: number(b, 136) };
    }
  }
  async selectLatestBranch(messages, options) { for await (const row of this.chain(options)) if (row.visible && row.totalChars) await messages.push(row); }
}

function extract(row, context, descriptor, additional) {
  if (["pi", "kimi2", "cursor", "antigravity"].includes(context.format)) return additional?.extractAdditional(row, context, descriptor) || null;
  if (context.engine === "codex") {
    if (row.type === "event_msg" && ["user_message", "agent_message"].includes(row.payload?.type)) return { role: row.payload.type === "user_message" ? "user" : "agent", text: clean(row.payload.message), createdAt: stamp(row.timestamp), model: null, phase: row.payload.phase };
    if (row.type === "response_item" && row.payload?.type === "message" && ["user", "assistant"].includes(row.payload.role)) return { role: row.payload.role === "user" ? "user" : "agent", text: parts(row.payload.content), createdAt: stamp(row.timestamp), model: null, phase: row.payload.phase };
  }
  if (context.engine === "grok" && row.sessionId === context.nativeId) {
    const u = row.update;
    if (["user_message_chunk", "agent_message_chunk"].includes(u?.sessionUpdate)) return { role: u.sessionUpdate === "user_message_chunk" ? "user" : "agent", text: parts([u.content]), createdAt: null, model: context.model || null };
  }
  if (context.engine === "claude" && ["user", "assistant"].includes(row.type) && !row.isSidechain && !row.teamName) {
    const text = parts(row.message?.content), classification = classifyClaudeNotice(row, text);
    if (row.isMeta && !classification && !isExplicitClaudeHuman(row)) return null;
    return { role: row.type === "user" ? "user" : "agent", text, createdAt: stamp(row.timestamp), model: row.message?.model || null, ...(classification || {}) };
  }
  if (context.engine === "kimi" && ["user", "assistant"].includes(row.role)) return { role: row.role === "user" ? "user" : "agent", text: parts(row.content), createdAt: stamp(row.timestamp), model: null };
  return null;
}

function createNativeHistoryPager(options) {
  const tempRoot = path.resolve(options.pageIndexDir || os.tmpdir()), cache = new Map(), orphaned = new Set(), failedSourceHandles = new Set(), released = new Set(), idle = new Set(), slots = new Set();
  const pageTextChars = Math.max(1024, Math.min(1024 * 1024, options.pageTextChars || 256 * 1024));
  let queue = Promise.resolve(), closing = false, closed = false, activeReads = 0, reading = 0, closePromise = null;
  function wakeReleased() { for (const resolve of released) resolve(); released.clear(); }
  function additionalModule() {
    try { return require("./native-history-additional"); } catch (error) { if (error.code === "MODULE_NOT_FOUND" && error.message.includes("native-history-additional")) return null; throw error; }
  }
  async function dispose(index) {
    const failures = [];
    for (const handle of index.handles) try { await handle.close(); } catch (error) { failures.push(error); }
    if (failures.length) throw fail(503, "native_history_index_close_failed");
    index.handles = [];
    if (path.dirname(index.dir) !== tempRoot || !path.basename(index.dir).startsWith("mh-native-offset-")) throw fail(500, "native_history_index_cleanup_unsafe");
    await fs.rm(index.dir, { recursive: true, force: true });
  }
  async function build(context) {
    const dir = await fs.mkdtemp(path.join(tempRoot, "mh-native-offset-")), handles = [], reasons = new Set();
    const partial = reason => reasons.add(reason); let suffix = 0;
    const openIndex = async name => { const h = await fs.open(path.join(dir, name), "wx+", 0o600); handles.push(h); return h; };
    const index = { dir, handles, context, reasons, used: Date.now(), messages: null, readers: 0 };
    let source;
    try {
      const messages = new Messages(await openIndex("messages.bin")), turns = new NumberStack(await openIndex("turns.bin")); index.messages = messages;
      const nodes = new Nodes(await openIndex("branches.bin"), async () => new NumberStack(await openIndex(`chain-${++suffix}.bin`)), partial);
      source = await options.open(context);
      const additional = additionalModule(); let canonicalUser = false, canonicalAgent = false, metadataVerified = context.engine !== "codex";
      if (context.engine === "codex" && !context.format) {
        await scan(source, 0, context.size, async row => {
          if (row.type === "session_meta") {
            if (row.payload?.id !== context.nativeId || path.normalize(row.payload?.cwd || "") !== path.normalize(context.project || "")) throw fail(409, "native_history_source_changed");
            const s = row.payload.source; if (s && typeof s === "object" && (Object.hasOwn(s, "subagent") || Object.hasOwn(s, "internal"))) throw fail(404, "native_history_not_found"); metadataVerified = true;
          }
          if (row.type === "event_msg" && row.payload?.type === "user_message") canonicalUser = true;
          if (row.type === "event_msg" && row.payload?.type === "agent_message") canonicalAgent = true;
        }, () => partial("malformed_records"));
        if (!metadataVerified) throw fail(409, "native_history_source_changed");
        if (!canonicalUser || !canonicalAgent) partial("legacy_message_fallback");
      }
      const tools = { messages, turns, nodes, markPartial: partial, readRows: (loc, consume) => scan(source, loc.start, loc.end, (row, location) => consume(row, { ...location, line: (loc.line || 1) + location.line - 1 }), () => partial("malformed_records")) };
      const custom = context.format && additional?.createAdditionalReducer(context, tools);
      if (context.format && !custom) throw fail(501, "native_history_format_not_connected");
      let currentOpen = false, explicit = false, compactionEmpty = false, lastRange = null;
      let seenPromptMarker = false, inUserRun = false, currentPromptIndex = null;
      const beginTurn = async () => { await turns.push(messages.count); currentOpen = true; };
      await scan(source, 0, context.size, async (row, loc) => {
        if (custom) return custom.consume(row, loc);
        if (context.engine === "claude") {
          if (row.sessionId && row.sessionId !== context.nativeId) { partial("foreign_session_records"); return; }
          if (row.isSidechain || row.teamName || !["user", "assistant", "system", "progress", "attachment"].includes(row.type) || typeof row.uuid !== "string") return;
          const value = extract(row, context), visible = Boolean(value?.text);
          await nodes.put(row.uuid, row.parentUuid, { ...loc, role: value?.role, totalChars: value?.text.length || 0, visible }); return;
        }
        if (context.engine === "codex") {
          const p = row.payload;
          if (row.type === "event_msg" && ["task_started", "turn_started"].includes(p?.type)) { await beginTurn(); explicit = true; compactionEmpty = false; return; }
          if (row.type === "event_msg" && ["task_complete", "turn_complete", "turn_aborted"].includes(p?.type)) { currentOpen = false; explicit = false; return; }
          if (row.type === "event_msg" && p?.type === "thread_rolled_back") {
            const n = p.num_turns; if (!Number.isSafeInteger(n) || n < 0) { partial("invalid_rollback"); return; }
            const keep = Math.max(0, turns.count - n); if (keep < turns.count) { await messages.truncate(await turns.get(keep)); await turns.truncate(keep); }
            currentOpen = false; explicit = false; return;
          }
          if (row.type === "compacted" || p?.type === "context_compacted") { if (!currentOpen) await beginTurn(); compactionEmpty = true; return; }
          const candidate = extract(row, context);
          if (!candidate?.text) return;
          const isCanonical = row.type === "event_msg";
          if (candidate.role === "user" ? canonicalUser !== isCanonical : canonicalAgent !== isCanonical) return;
          if (!currentOpen || candidate.role === "user" && !explicit && !compactionEmpty) await beginTurn();
          compactionEmpty = false;
          await messages.push({ ...loc, totalChars: candidate.text.length, role: candidate.role, phase: candidate.phase }); return;
        }
        if (context.engine === "grok") {
          const notification = grokNotification(row);
          if (!notification) { lastRange = null; inUserRun = false; currentPromptIndex = null; return; }
          if (notification.sessionId !== context.nativeId) { partial("foreign_session_records"); lastRange = null; inUserRun = false; currentPromptIndex = null; return; }
          const u = notification.update;
          if (notification.isXai && u?.sessionUpdate === "rewind_marker") {
            const target = u.target_prompt_index;
            if (!Number.isSafeInteger(target) || target < 0) { partial("invalid_rewind"); lastRange = null; return; }
            if (target < turns.count) { await messages.truncate(await turns.get(target)); await turns.truncate(target); }
            lastRange = null; inUserRun = false; currentPromptIndex = null; return;
          }
          let countedTurn = false;
          if (!notification.isXai && u?.sessionUpdate === "user_message_chunk" && u._meta?.hostTurn !== true) {
            const promptIndex = Number.isSafeInteger(u._meta?.promptIndex) && u._meta.promptIndex >= 0 ? u._meta.promptIndex : null;
            if (promptIndex !== null) seenPromptMarker = true;
            const newRun = !inUserRun || seenPromptMarker && promptIndex !== currentPromptIndex;
            countedTurn = newRun && (!seenPromptMarker || promptIndex !== null);
            if (newRun) currentPromptIndex = promptIndex;
            inUserRun = true;
            if (countedTurn) await turns.push(messages.count);
          } else { inUserRun = false; currentPromptIndex = null; }
          const candidate = extract(notification, context);
          if (!candidate?.text) { lastRange = null; return; }
          if (lastRange && lastRange.role === candidate.role && !countedTurn) { lastRange.end = loc.end; lastRange.totalChars += candidate.text.length; await messages.replaceTail(lastRange); }
          else {
            lastRange = { ...loc, totalChars: candidate.text.length, role: candidate.role }; await messages.push(lastRange);
          }
          return;
        }
        const candidate = extract(row, context); if (candidate?.text) await messages.push({ ...loc, totalChars: candidate.text.length, role: candidate.role });
      }, () => partial("malformed_records"));
      if (custom) await custom.finish?.();
      else if (context.engine === "claude") await nodes.selectLatestBranch(messages);
      else if (context.engine === "kimi") partial("legacy_context_semantics_unconfirmed");
      await options.check(context); await source.close(); source = null;
      // The branch hash table is bounded in memory and is no longer needed once
      // the final byte-range index has been selected.
      nodes.buckets = null;
      return index;
    } catch (error) {
      if (source) try { await source.close(); } catch (closeError) { index.handles.push(source); }
      try { await dispose(index); } catch (cleanupError) { orphaned.add(index); throw cleanupError; }
      throw error;
    }
  }
  async function getIndex(context) {
    const work = queue.then(async () => {
      if (closing || closed) throw fail(503, "native_history_reader_closed");
      const existing = cache.get(context.id);
      if (existing?.context.sourceRevision === context.sourceRevision) { existing.used = Date.now(); existing.readers++; return existing; }
      if (existing) {
        while (existing.readers) { await new Promise(resolve => released.add(resolve)); if (closing) throw fail(503, "native_history_reader_closed"); }
        await dispose(existing); cache.delete(context.id);
      }
      while (cache.size >= 2) {
        const oldest = [...cache.values()].filter(index => !index.readers).sort((a, b) => a.used - b.used)[0];
        if (oldest) { await dispose(oldest); cache.delete(oldest.context.id); }
        else { await new Promise(resolve => released.add(resolve)); if (closing) throw fail(503, "native_history_reader_closed"); }
      }
      const result = await build(context); result.readers++; cache.set(context.id, result); return result;
    });
    // The caller receives work's rejection; this continuation only lets a later
    // independent request enter the serialized index-acquisition queue.
    queue = work.then(() => undefined, () => undefined);
    return work;
  }
  async function segment(handle, context, record, begin, end, additional) {
    const low = Math.max(0, begin - 1), pieces = []; let at = 0, first = null;
    await scan(handle, record.start, record.end, async row => {
      const normalized = context.engine === "grok" ? grokNotification(row) : row;
      const value = normalized && extract(normalized, context, record, additional); if (!value || value.role !== record.role) return;
      if (!first) first = value;
      const next = at + value.text.length;
      if (next > low && at < end) pieces.push(value.text.slice(Math.max(0, low - at), Math.min(value.text.length, end - at)));
      at = next;
    });
    if (at !== record.totalChars) throw fail(409, "native_history_source_changed");
    const combined = pieces.join(""); let start = begin, value;
    if (begin > 0 && combined.length >= 2 && /[\uD800-\uDBFF]/.test(combined[0]) && /[\uDC00-\uDFFF]/.test(combined[1])) { start--; value = combined; }
    else value = combined.slice(begin - low);
    return { text: value, start, createdAt: first?.createdAt || null, model: first?.model || null, ...(first?.kind === "native_notice" ? { kind: first.kind, notice: first.notice } : {}) };
  }
  async function readPageImpl(id, params = {}) {
    if (closing || closed) throw fail(503, "native_history_reader_closed");
    const rawLimit = params.limit == null ? 50 : params.limit;
    if (!(typeof rawLimit === "number" || typeof rawLimit === "string") || !/^\d+$/.test(String(rawLimit)) || !Number.isSafeInteger(Number(rawLimit)) || Number(rawLimit) < 1 || Number(rawLimit) > 100) throw fail(400, "native_history_page_limit_invalid");
    const limit = Number(rawLimit); let cursor = null;
    if (params.cursor != null && params.cursor !== "") {
      if (typeof params.cursor !== "string" || params.cursor.length > 2048 || !/^np_[A-Za-z0-9_-]+$/.test(params.cursor)) throw fail(400, "native_history_page_cursor_invalid");
      try { cursor = JSON.parse(Buffer.from(params.cursor.slice(3), "base64url").toString("utf8")); } catch (_) { throw fail(400, "native_history_page_cursor_invalid"); }
      if (cursor.id !== id || cursor.v !== 1 || !Number.isSafeInteger(cursor.r) || cursor.r < 0 || cursor.e !== null && (!Number.isSafeInteger(cursor.e) || cursor.e < 0)) throw fail(400, "native_history_page_cursor_invalid");
    }
    const context = await options.resolve(id);
    if (cursor && cursor.engine !== context.engine) throw fail(400, "native_history_page_cursor_invalid");
    if (cursor && cursor.rev !== context.sourceRevision) throw fail(409, "native_history_page_cursor_stale");
    const additional = additionalModule(), index = await getIndex(context), messages = [];
    let recordIndex = cursor ? cursor.r : index.messages.count - 1, end = cursor?.e ?? null, budget = pageTextChars, source;
    try {
      if (cursor && recordIndex >= index.messages.count) throw fail(400, "native_history_page_cursor_invalid");
      source = await options.open(context);
      while (recordIndex >= 0 && messages.length < limit && budget > 0) {
        const record = await index.messages.get(recordIndex), stop = end === null ? record.totalChars : end;
        if (stop > record.totalChars || stop === 0) throw fail(400, "native_history_page_cursor_invalid");
        const begin = Math.max(0, stop - budget), piece = await segment(source, context, record, begin, stop, additional);
        const messageId = "nm_" + digest([context.id, record.start, record.kind || "", record.stepHash || ""].join("\0")).toString("hex");
        messages.unshift({ id: messageId, ordinal: recordIndex, role: record.role, text: piece.text, createdAt: piece.createdAt, engine: context.engine, model: piece.model, ...(record.phase ? { phase: record.phase } : {}), ...(piece.kind === "native_notice" ? { kind: piece.kind, notice: piece.notice } : {}), segment: { start: piece.start, end: stop, total: record.totalChars } });
        budget -= piece.text.length;
        if (piece.start > 0) end = piece.start; else { recordIndex--; end = null; }
      }
      await options.check(context);
    } finally {
      try {
        if (source) try { await source.close(); } catch (error) { failedSourceHandles.add(source); throw fail(503, "native_history_source_close_failed"); }
      }
      finally { index.readers--; wakeReleased(); }
    }
    const nextCursor = recordIndex >= 0 ? "np_" + Buffer.from(JSON.stringify({ v: 1, id, engine: context.engine, rev: context.sourceRevision, r: recordIndex, e: end })).toString("base64url") : null;
    return { ...context.public, messages, nextCursor, sourceRevision: context.sourceRevision, truncated: false, coverage: { history: index.reasons.size ? "partial" : "complete", reasons: [...index.reasons], pagination: "source", toolDetails: "not_imported", context: "native_adapter_only" } };
  }
  async function readPage(id, params) {
    if (closing || closed) throw fail(503, "native_history_reader_closed");
    activeReads++; let acquired = false;
    try {
      while (reading >= 2) { await new Promise(resolve => slots.add(resolve)); if (closing) throw fail(503, "native_history_reader_closed"); }
      if (closing) throw fail(503, "native_history_reader_closed");
      reading++; acquired = true;
      return await readPageImpl(id, params);
    } finally {
      if (acquired) { reading--; for (const resolve of slots) resolve(); slots.clear(); }
      activeReads--; if (!activeReads) { for (const resolve of idle) resolve(); idle.clear(); }
    }
  }
  async function closeImpl() {
    closing = true; wakeReleased();
    for (const resolve of slots) resolve(); slots.clear();
    while (activeReads) await new Promise(resolve => idle.add(resolve));
    await queue;
    const failures = [];
    for (const handle of failedSourceHandles) try { await handle.close(); failedSourceHandles.delete(handle); } catch (error) { failures.push(error); }
    for (const index of cache.values()) try { await dispose(index); cache.delete(index.context.id); } catch (error) { failures.push(error); }
    for (const index of orphaned) try { await dispose(index); orphaned.delete(index); } catch (error) { failures.push(error); }
    if (failures.length) throw fail(503, "native_history_index_cleanup_failed");
    closed = true;
  }
  async function close() {
    if (closed) return;
    if (closePromise) return closePromise;
    const work = closeImpl(); closePromise = work;
    try { return await work; } finally { if (closePromise === work) closePromise = null; }
  }
  async function forgetSources(ids) {
    const selected = new Set(ids);
    const work = queue.then(async () => {
      for (const index of [...cache.values(), ...orphaned].filter(index => selected.has(index.context.id))) {
        while (index.readers) await new Promise(resolve => released.add(resolve));
        await dispose(index); cache.delete(index.context.id); orphaned.delete(index);
      }
    });
    queue = work.catch(() => {});
    return work;
  }
  return { readPage, close, forgetSources };
}

module.exports = { createNativeHistoryPager };
