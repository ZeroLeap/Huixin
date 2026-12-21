"use strict";
// Optional installed first-party codec; never boot the DSH host, SDK or agent.
const fs = require("node:fs/promises"), path = require("node:path"), crypto = require("node:crypto");
const { pathToFileURL } = require("node:url"), zlib = require("node:zlib");
const fail = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const statIdentity = stat => [String(stat.dev), String(stat.ino), stat.size, stat.mtimeMs, stat.ctimeMs];
const encodeSegment = raw => raw === "." ? "~002E" : raw === ".." ? "~002E~002E" : raw.split("").map(ch => /^[A-Za-z0-9._-]$/.test(ch) ? ch : "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")).join("");
function projectKey(cwd) {
  let result = "", separator = false;
  for (const ch of cwd.split("")) {
    if (/[\\/:]/.test(ch)) { if (!separator) result += "-"; separator = true; }
    else { result += encodeSegment(ch); separator = false; }
  }
  return `--${(result.replace(/^-+/, "") || "root").slice(0, 251)}--`;
}
function generationOf(name) {
  const match = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/.exec(name);
  if (!match) return null;
  const version = match[1] ? Number(match[1]) : 0;
  return Number.isSafeInteger(version) ? { version, compression: match[2] ? "zstd" : "none" } : null;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isSafeCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}
const DSH_HEADER_REQUIRED = ["type", "version", "id", "createdAt", "isSeeded", "delegationDepth"];
const DSH_HEADER_ALLOWED = new Set([...DSH_HEADER_REQUIRED, "cwd", "parentSession", "origin", "agentPreset"]);
const DSH_SURFACE_TYPES = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);

function decodeSourceEventSeqs(raw, seq) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0) throw Error("invalid sourceEventSeqs");
  const out = [], seen = new Set();
  for (const item of raw) {
    if (isSafeCount(item)) {
      if (item >= seq || seen.has(item)) throw Error("invalid sourceEventSeqs item");
      seen.add(item); out.push(item);
    } else if (Array.isArray(item) && item.length === 2 && isSafeCount(item[0]) && isSafeCount(item[1]) && item[0] <= item[1] && item[1] < seq) {
      if (item[1] - item[0] > 200000) throw Error("sourceEventSeqs range too large");
      for (let n = item[0]; n <= item[1]; n++) {
        if (seen.has(n)) throw Error("duplicate sourceEventSeqs");
        seen.add(n); out.push(n);
      }
    } else throw Error("invalid sourceEventSeqs entry");
  }
  return out;
}

function createBuiltinDshV4Codec() {
  function validateHeader(header) {
    if (!isPlainObject(header) || header.type !== "session" || !isSafeCount(header.version)) throw Error("invalid header");
    if (header.version > 4) return { status: "unsupported" };
    if (header.version < 4) return { status: "migration-required" };
    for (const key of DSH_HEADER_REQUIRED) if (!Object.hasOwn(header, key)) throw Error("missing header field " + key);
    for (const key of Object.keys(header)) if (!DSH_HEADER_ALLOWED.has(key)) throw Error("unexpected header field " + key);
    if (typeof header.id !== "string" || !header.id) throw Error("invalid header id");
    if (!isSafeCount(header.createdAt) || !isSafeCount(header.delegationDepth)) throw Error("invalid header counts");
    if (typeof header.isSeeded !== "boolean") throw Error("invalid header isSeeded");
    if (header.cwd !== undefined && (typeof header.cwd !== "string" || !path.isAbsolute(header.cwd))) throw Error("invalid header cwd");
    if (header.parentSession !== undefined && typeof header.parentSession !== "string") throw Error("invalid parentSession");
    if (header.agentPreset !== undefined && typeof header.agentPreset !== "string") throw Error("invalid agentPreset");
    if (header.origin !== undefined && header.origin !== "subagent") throw Error("invalid origin");
    return { status: "current" };
  }
  function createRestore(header) {
    if (validateHeader(header).status !== "current") throw Error("invalid v4 header");
    const events = [];
    let lastInheritedMarker = undefined;
    return {
      decodeRow(row) {
        if (!isPlainObject(row) || typeof row.type !== "string" || !row.type) throw Error("invalid row");
        if (!isSafeCount(row.seq) || row.seq !== events.length) throw Error("non-contiguous seq");
        if (!isSafeCount(row.time)) throw Error("invalid row time");
        const event = row.sourceEventSeqs !== undefined ? { ...row, sourceEventSeqs: decodeSourceEventSeqs(row.sourceEventSeqs, row.seq) } : row;
        if (event.type === "session/end-seed" && isPlainObject(event.data) && event.data.inherited === true) lastInheritedMarker = event.seq;
        events.push(event);
      },
      finish() {
        if (header.isSeeded && lastInheritedMarker === undefined) throw Error("seeded session missing end-seed");
        if (!header.isSeeded && lastInheritedMarker !== undefined) throw Error("unseeded session has inherited end-seed");
        return { header, events, inheritedEventCount: lastInheritedMarker === undefined ? 0 : lastInheritedMarker };
      },
    };
  }
  function fold(events) {
    const nodes = [], projectedMessages = new Map();
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (event.seq !== i) throw Error("non-contiguous seq");
      if (!DSH_SURFACE_TYPES.has(event.type)) {
        if (event.ignorable !== true && (event.surfaceOp !== undefined || event.sourceEventSeqs !== undefined)) throw Error("unexpected surfaceOp");
        continue;
      }
      const op = event.surfaceOp;
      if (op === "append") {
        if (event.type === "assistant/message" && event.sourceEventSeqs !== undefined) throw Error("assistant/message cannot carry sourceEventSeqs");
        nodes.push(event.seq);
      } else if (isPlainObject(op) && Object.keys(op).length === 3 && op.op === "replace" && isSafeCount(op.startSeq) && isSafeCount(op.endSeq)) {
        if (event.type === "assistant/message" && event.sourceEventSeqs !== undefined) throw Error("assistant/message cannot carry sourceEventSeqs");
        const startIdx = nodes.indexOf(op.startSeq), endIdx = nodes.indexOf(op.endSeq);
        if (startIdx < 0 || endIdx < 0 || startIdx > endIdx) throw Error("invalid replace range");
        const shadowed = nodes.slice(startIdx, endIdx + 1);
        const sources = new Set(event.sourceEventSeqs || []);
        for (const seq of shadowed) if (!sources.has(seq)) throw Error("missing shadowed seq in sourceEventSeqs");
        nodes.splice(startIdx, endIdx - startIdx + 1, event.seq);
      } else throw Error("invalid surfaceOp");
    }
    return { nodes, projectedMessages };
  }
  function derive(event, projectedMessages) {
    const projected = projectedMessages?.get(event.seq);
    if (projected !== undefined) return projected;
    switch (event.type) {
      case "user/message":
        if (typeof event.data?.id === "string" && event.data.id.startsWith("rewind-")) return null;
        return event.data || null;
      case "system/message":
      case "developer/message":
      case "assistant/message":
        if (!Array.isArray(event.data?.message?.content) || event.data.message.content.length === 0) return null;
        return event.data.message;
      case "tool/result":
        return event.data?.message || null;
      default:
        return null;
    }
  }
  return { catalog: { readHeader: validateHeader, createRestore }, fold, derive, projections: [] };
}

function createDshHistory(options) {
  const maxBytes = Math.max(1024, Math.min(32 * 1024 * 1024, options.dshMaxSourceBytes || 8 * 1024 * 1024));
  const maxDecoded = Math.max(1024, Math.min(64 * 1024 * 1024, options.dshMaxDecodedBytes || 32 * 1024 * 1024));
  const maxRows = Math.max(1, Math.min(200000, options.dshMaxRows || 200000));
  const pageChars = Math.max(1024, Math.min(1024 * 1024, options.pageTextChars || 256 * 1024));
  const builtinCodec = createBuiltinDshV4Codec();
  const explicitPackageRoot = typeof options.dshPackageRoot === "string" && options.dshPackageRoot ? options.dshPackageRoot : null;
  let codecPromise, queue = Promise.resolve(), closed = false;
  function serialized(work) { const result = queue.then(() => { if (closed) throw fail(503, "native_history_reader_closed"); return work(); }); queue = result.catch(() => {}); return result; }
  async function codec() {
    if (!explicitPackageRoot) return builtinCodec;
    if (!codecPromise) codecPromise = (async () => {
      const root = explicitPackageRoot;
      try {
        for (const name of ["dsh-session", "dsh-session-format-catalog"]) {
          const pkg = JSON.parse(await fs.readFile(path.join(root, name, "package.json"), "utf8"));
          if (pkg.name !== "@deepseek-ai/" + name) throw Error("unsupported package");
        }
        const catalog = await import(pathToFileURL(path.join(root, "dsh-session-format-catalog/lib/index.js")).href);
        const session = await import(pathToFileURL(path.join(root, "dsh-session/lib/index.js")).href);
        const projections = await import(pathToFileURL(path.join(root, "dsh-session-format-catalog/lib/types/message-projections.js")).href);
        if (session.SESSION_FORMAT_VERSION !== 4 || catalog.sessionFormatCatalog.currentVersion !== 4) throw Error("unsupported format");
        return { catalog: catalog.sessionFormatCatalog, fold: session.foldSurface, derive: session.deriveEventMessage, projections: projections.currentSessionMessageProjections };
      } catch (_) { throw fail(501, "dsh_history_codec_unavailable"); }
    })();
    return codecPromise;
  }
  async function inventory(source) {
    await options.safeStat(source.root, source.directory);
    const children = await fs.opendir(source.directory), result = [];
    let count = 0, unsupportedEncoding = false;
    for await (const child of children) {
      if (++count > options.maxEntries) throw fail(501, "dsh_history_scan_limit");
      if (/^session(?:\.v[1-9]\d*)?\.jsonl\./.test(child.name) && !generationOf(child.name)) unsupportedEncoding = true;
      const generation = generationOf(child.name); if (!generation) continue;
      const file = path.join(source.directory, child.name), stat = await options.safeStat(source.root, file);
      if (!stat.isFile() || child.isSymbolicLink()) throw fail(403, "native_history_link_unsafe");
      result.push({ ...generation, file, stat });
    }
    result.sort((a, b) => a.version - b.version);
    if (!result.length) throw fail(unsupportedEncoding ? 501 : 409, unsupportedEncoding ? "dsh_history_encoding_unsupported" : "native_history_source_unavailable");
    if (new Set(result.map(row => row.compression)).size !== 1) throw fail(501, "dsh_history_encoding_mismatch");
    return result;
  }
  const inventoryRevision = rows => digest(rows.map(row => [row.file, row.version, row.compression, statIdentity(row.stat)]));
  async function decode(source, selected, headerOnly = false) {
    if (selected.stat.size > maxBytes) throw fail(501, "dsh_history_source_limit");
    const data = await options.readBounded(source.root, selected.file, maxBytes);
    if (data.truncated || digest(statIdentity(data.stat)) !== digest(statIdentity(selected.stat))) throw fail(409, "native_history_source_changed");
    let buffer = data.buffer;
    if (selected.compression === "zstd") {
      if (typeof zlib.zstdDecompressSync !== "function") throw fail(501, "dsh_history_zstd_unavailable");
      try { buffer = zlib.zstdDecompressSync(buffer, { maxOutputLength: maxDecoded }); }
      catch (error) { throw fail(error.code === "ERR_BUFFER_TOO_LARGE" ? 501 : 422, error.code === "ERR_BUFFER_TOO_LARGE" ? "dsh_history_decoded_limit" : "dsh_history_corrupt"); }
    }
    if (buffer.length > maxDecoded) throw fail(501, "dsh_history_decoded_limit");
    if (buffer.length === 0 || buffer[buffer.length - 1] !== 10) throw fail(422, "dsh_history_corrupt");
    let decoded;
    try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
    catch (_) { throw fail(422, "dsh_history_corrupt"); }
    const rows = decoded.split("\n"); rows.pop();
    if (rows.length > maxRows) throw fail(501, "dsh_history_row_limit");
    let header;
    try { header = JSON.parse(rows[0]); } catch (_) { throw fail(422, "dsh_history_corrupt"); }
    if (!header || header.type !== "session" || header.version !== selected.version || typeof header.id !== "string" || !header.id || header.id.length > 256 || /[\u0000-\u001f]/.test(header.id)) throw fail(422, "dsh_history_identity_invalid");
    if (header.cwd !== undefined && (typeof header.cwd !== "string" || !path.isAbsolute(header.cwd) || header.cwd.includes("\0") || /^[\\/]{2}/.test(header.cwd))) throw fail(422, "dsh_history_identity_invalid");
    if (path.basename(source.directory) !== encodeSegment(header.id) || path.basename(path.dirname(source.directory)) !== (header.cwd === undefined ? "_no-cwd" : projectKey(header.cwd))) throw fail(422, "dsh_history_owner_mismatch");
    if ((header.version !== 4 && !headerOnly) || header.version > 4) throw fail(501, "dsh_history_format_unsupported");
    const official = await codec();
    try {
      const headerStatus = official.catalog.readHeader(header).status;
      if (headerOnly && headerStatus === "unsupported") throw fail(501, "dsh_history_format_unsupported");
      if (headerStatus !== "current" && !(headerOnly && headerStatus === "migration-required")) throw Error("invalid header");
      if (headerOnly) return { header };
      const restore = official.catalog.createRestore(header, { recovery: "strict", validation: "current" });
      for (const row of rows.slice(1)) restore.decodeRow(JSON.parse(row));
      const artifact = restore.finish(), surface = official.fold(artifact.events, official.projections);
      const messages = [];
      for (const seq of surface.nodes) {
        const event = artifact.events[seq], message = official.derive(event, surface.projectedMessages);
        if (!message || !["user", "assistant"].includes(message.role)) continue;
        if (message.role === "user" && message.source?.kind !== "user") continue;
        const text = options.parts(message.content); if (!text) continue;
        messages.push({ seq, role: message.role === "assistant" ? "agent" : "user", text, createdAt: new Date(event.time).toISOString(), model: message.role === "assistant" ? message.source.model || null : null });
      }
      let title = "", model = null, modelSelection = null, updatedAt = header.createdAt;
      for (const event of artifact.events) {
        if (event.type === "session/title") title = event.data.title;
        if (event.type === "request/header") model = event.data.header?.config?.model || model;
        if (event.type === "model/selection") modelSelection = event.data.model;
        if (event.type === "user/message" && event.data.source?.kind === "user") updatedAt = Math.max(updatedAt, event.time);
      }
      const fallback = messages.find(message => message.role === "user")?.text || "";
      return { header, messages, nativeId: header.id, project: header.cwd === undefined ? null : path.resolve(header.cwd), title: title || fallback, titleSource: title ? "native-title" : fallback ? "canonical-user" : "unavailable", model, modelSelection, createdAt: new Date(header.createdAt).toISOString(), updatedAt: new Date(updatedAt).toISOString(), excluded: header.origin === "subagent" || header.delegationDepth > 0 };
    } catch (error) { if (error.statusCode) throw error; throw fail(422, "dsh_history_corrupt"); }
  }
  async function load(source) {
    const generations = await inventory(source), revision = inventoryRevision(generations), selected = generations.at(-1);
    const parsed = await decode(source, selected);
    if (revision !== inventoryRevision(await inventory(source))) throw fail(409, "native_history_source_changed");
    return { ...parsed, generations, selected, revision };
  }
  async function loadMetadata(source, metaCache) {
    const generations = await inventory(source), revision = inventoryRevision(generations), selected = generations.at(-1);
    const cacheKey = "dsh:" + source.directory;
    if (metaCache) {
      const cached = metaCache.get(cacheKey);
      if (cached && cached.revision === revision && cached.file === selected.file) {
        return { ...cached.meta, selected, revision };
      }
    }
    const parsed = await decode(source, selected);
    if (revision !== inventoryRevision(await inventory(source))) throw fail(409, "native_history_source_changed");
    const meta = {
      nativeId: parsed.nativeId, project: parsed.project, title: parsed.title, titleSource: parsed.titleSource,
      model: parsed.model, modelSelection: parsed.modelSelection, createdAt: parsed.createdAt,
      updatedAt: parsed.updatedAt, excluded: parsed.excluded,
    };
    if (metaCache) metaCache.set(cacheKey, { revision, file: selected.file, meta });
    return { ...meta, selected, revision };
  }
  async function discover(roots, discoverOptions = {}) {
    return serialized(async () => {
      const metaCache = discoverOptions.metaCache || null;
      const entries = [], status = { engine: "dsh", status: "ready", files: 0, skipped: 0, excluded: 0, reason: null };
      let visited = 0, present = false, truncated = false;
      const identities = new Map(), duplicates = new Set(), directories = new Map(), duplicateDirectories = new Set();
      const found = [];
      for (const root of roots) {
        try {
          await options.safeStat(root, root); present = true;
          const projects = await fs.opendir(root);
          for await (const project of projects) {
            if (++visited > options.maxEntries) { truncated = true; break; }
            if (!project.isDirectory() || project.isSymbolicLink() || project.name === ".mh-session-trash") continue;
            const group = path.join(root, project.name); await options.safeStat(root, group);
            const sessions = await fs.opendir(group);
            for await (const session of sessions) {
              if (++visited > options.maxEntries || status.files >= options.maxFiles) { truncated = true; break; }
              if (!session.isDirectory() || session.isSymbolicLink()) { if (session.isSymbolicLink()) status.skipped++; continue; }
              const source = { root, directory: path.join(group, session.name), format: "dsh-v4" }; status.files++;
              // A conflicting owner directory must not become invisible merely
              // because its latest generation is corrupt or unsupported.
              if (directories.has(session.name) && directories.get(session.name) !== source.directory) duplicateDirectories.add(session.name);
              directories.set(session.name, source.directory);
              found.push(source);
            }
            if (truncated) break;
          }
        } catch (error) { if (error.code !== "ENOENT") { status.skipped++; status.reason = error.code || "native_history_root_unavailable"; } }
      }
      if (found.length) {
        let codecError = null;
        try { await codec(); } catch (error) { codecError = error; }
        if (codecError) {
          status.skipped += found.length;
          status.reason = codecError.code || "dsh_history_codec_unavailable";
        } else {
          const concurrency = 6;
          let cursor = 0;
          const outcomes = new Array(found.length);
          const worker = async () => {
            while (cursor < found.length) {
              const i = cursor++;
              const source = found[i];
              try {
                const parsed = await loadMetadata(source, metaCache);
                outcomes[i] = { ok: true, source, parsed };
              } catch (error) {
                outcomes[i] = { ok: false, error };
              }
            }
          };
          await Promise.all(Array.from({ length: Math.min(concurrency, found.length) }, worker));
          for (const outcome of outcomes) {
            if (!outcome) continue;
            if (!outcome.ok) { status.skipped++; status.reason = outcome.error.code || "dsh_history_unavailable"; continue; }
            const { source, parsed } = outcome;
            if (identities.has(parsed.nativeId)) duplicates.add(parsed.nativeId);
            identities.set(parsed.nativeId, true);
            if (parsed.excluded) { status.excluded++; continue; }
            entries.push({ source: { ...source, file: parsed.selected.file, revision: parsed.revision }, parsed });
          }
        }
      }
      if (duplicates.size || duplicateDirectories.size) { status.skipped += Math.max(duplicates.size, duplicateDirectories.size); status.reason = "native_history_identity_ambiguous"; }
      status.status = !present ? status.skipped ? "error" : "missing" : status.skipped || truncated ? "partial" : "ready";
      if (truncated) status.reason = "native_history_scan_limit";
      return { entries: entries.filter(entry => !duplicates.has(entry.parsed.nativeId) && !duplicateDirectories.has(path.basename(entry.source.directory))), status, truncated };
    });
  }
  async function resolve(entry) {
    const loaded = await load(entry.source);
    if (loaded.nativeId !== entry.item.nativeId || loaded.project !== entry.item.project || loaded.excluded) throw fail(409, "native_history_source_changed");
    const sourceRevision = loaded.revision;
    const publicEntry = { ...entry.item, title: options.titleOf(loaded.title), titleSource: loaded.titleSource, model: loaded.model, modelSelection: loaded.modelSelection, updatedAt: loaded.updatedAt, catalogUpdatedAt: entry.item.updatedAt, sourceRevision, canResume: false, reason: "dsh_native_history_view_only" };
    return { ...publicEntry, root: entry.source.root, file: loaded.selected.file, size: loaded.selected.stat.size, historyStat: loaded.selected.stat, format: "dsh-v4", sourceOwnedDirectory: entry.source.directory, sourceOwnerCwd: loaded.header.cwd ?? null, generationInventory: loaded.generations, generationRevision: sourceRevision, source: entry.source, public: publicEntry, loaded };
  }
  async function check(context) { if (context.generationRevision !== inventoryRevision(await inventory(context.source))) throw fail(409, "native_history_source_changed"); }
  async function mutation(context) {
    for (const row of context.generationInventory) {
      const { header } = await decode(context.source, row, true);
      if (header.id !== context.nativeId || (header.cwd === undefined ? null : path.resolve(header.cwd)) !== context.project) throw fail(409, "native_history_source_changed");
    }
    await check(context);
    const { loaded, source, ...descriptor } = context;
    return descriptor;
  }
  async function readPage(id, params, resolveContext) {
    return serialized(async () => {
      const raw = params?.limit ?? 50;
      if (!/^[0-9]+$/.test(String(raw)) || !["number", "string"].includes(typeof raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1 || Number(raw) > 100) throw fail(400, "native_history_page_limit_invalid");
      let cursor = null;
      if (params?.cursor != null && params.cursor !== "") {
        if (typeof params.cursor !== "string" || params.cursor.length > 2048 || !/^nd_[A-Za-z0-9_-]+$/.test(params.cursor)) throw fail(400, "native_history_page_cursor_invalid");
        try { cursor = JSON.parse(Buffer.from(params.cursor.slice(3), "base64url").toString("utf8")); } catch (_) { throw fail(400, "native_history_page_cursor_invalid"); }
        if (cursor.v !== 1 || cursor.id !== id || cursor.engine !== "dsh" || !Number.isSafeInteger(cursor.r) || cursor.r < 0 || cursor.e !== null && (!Number.isSafeInteger(cursor.e) || cursor.e < 1)) throw fail(400, "native_history_page_cursor_invalid");
      }
      const context = await resolveContext(id);
      if (cursor && cursor.rev !== context.sourceRevision) throw fail(409, "native_history_page_cursor_stale");
      const all = context.loaded.messages, messages = [];
      let r = cursor ? cursor.r : all.length - 1, e = cursor?.e ?? null, budget = pageChars;
      if (cursor && r >= all.length) throw fail(400, "native_history_page_cursor_invalid");
      while (r >= 0 && messages.length < Number(raw) && budget > 0) {
        const record = all[r], stop = e ?? record.text.length;
        if (stop > record.text.length) throw fail(400, "native_history_page_cursor_invalid");
        let start = Math.max(0, stop - budget);
        if (start > 0 && /[\uDC00-\uDFFF]/.test(record.text[start]) && /[\uD800-\uDBFF]/.test(record.text[start - 1])) start--;
        const text = record.text.slice(start, stop);
        messages.unshift({ id: "nm_" + digest([id, record.seq]), ordinal: r, role: record.role, text, createdAt: record.createdAt, engine: "dsh", model: record.model, segment: { start, end: stop, total: record.text.length } });
        budget -= text.length;
        if (start) e = start; else { r--; e = null; }
      }
      await check(context);
      const nextCursor = r >= 0 ? "nd_" + Buffer.from(JSON.stringify({ v: 1, id, engine: "dsh", rev: context.sourceRevision, r, e })).toString("base64url") : null;
      return { ...context.public, messages, nextCursor, sourceRevision: context.sourceRevision, truncated: false, coverage: { history: "complete", reasons: [], pagination: "source", toolDetails: "not_imported", context: "native_adapter_only" } };
    });
  }
  async function close() { await queue; closed = true; }
  return { discover, resolve, check, mutation, readPage, close };
}
module.exports = { createDshHistory, encodeSegment, projectKey, generationOf };
