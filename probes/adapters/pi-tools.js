"use strict";
const fs = require("node:fs/promises");
const constants = require("node:fs").constants;
const path = require("node:path");
const {StringDecoder} = require("node:string_decoder");
const {createHash, randomUUID} = require("node:crypto");
const READ_PAGE_BYTES = 32 * 1024;
const READ_CONTENT_BYTES = READ_PAGE_BYTES - 1024;
const READ_DEFAULT_LINES = 400;
const READ_MAX_LINES = 2000;
const COMMAND_RESULT_BYTES = 16 * 1024;
const COMMAND_HEAD_BYTES = 4 * 1024;
const COMMAND_TAIL_BYTES = 12 * 1024;
const COMMAND_PROGRESS_INTERVAL_MS = 250;
const WRITE_BACKUP_MAX_BYTES = 16 * 1024 * 1024;
const WRITE_BACKUP_TOTAL_BYTES = 64 * 1024 * 1024;
const WRITE_BACKUP_MAX_FILES = 128;

function utf8Prefix(buffer, bytes) { return new StringDecoder("utf8").write(buffer.subarray(0, Math.max(0, bytes))); }
function utf8Suffix(buffer, bytes, partial = false) {
  let start = Math.max(0, buffer.length - bytes);
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return partial ? new StringDecoder("utf8").write(buffer.subarray(start)) : buffer.subarray(start).toString("utf8");
}
function commandOutput(head, tail, bytes, prefix, suffix, partial = false) {
  const available = COMMAND_RESULT_BYTES - Buffer.byteLength(prefix + suffix);
  if (available < 256) throw fault("Command output path is too long", "PI_OUTPUT_LOG_FAILED");
  const buffer = bytes <= COMMAND_HEAD_BYTES + COMMAND_TAIL_BYTES
    ? Buffer.concat([head, tail.subarray(Math.max(0, tail.length - Math.max(0, bytes - head.length)))]) : null;
  const complete = buffer === null ? null : partial ? utf8Prefix(buffer, buffer.length) : buffer.toString("utf8");
  let output, omittedBytes = 0;
  if (complete !== null && Buffer.byteLength(complete) <= available) output = complete;
  else {
    const markerBudget = Buffer.byteLength(`\n…[省略 ${bytes} 字节]…\n`);
    const first = utf8Prefix(Buffer.from(utf8Prefix(head, head.length)), Math.min(COMMAND_HEAD_BYTES, available - markerBudget));
    const last = utf8Suffix(Buffer.from(utf8Suffix(tail, tail.length, partial)), Math.min(COMMAND_TAIL_BYTES, available - markerBudget - Buffer.byteLength(first)));
    const renderedBytes = complete === null ? bytes : Buffer.byteLength(complete);
    omittedBytes = Math.max(1, Math.ceil(bytes * (1 - Buffer.byteLength(first + last) / renderedBytes)));
    output = `${first}\n…[省略 ${omittedBytes} 字节]…\n${last}`;
  }
  return { text: prefix + output + suffix, truncated: omittedBytes > 0, omittedBytes };
}

const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const denied = /^(?:\.git|\.ssh|\.aws|\.codex|\.pi|\.mh|\.mh-local-app|\.env(?:\..*)?|auth\.(?:json|toml|ya?ml)|credentials(?:\.(?:json|toml|ya?ml|bin))?|.*\.(?:pem|key)|node_modules)$/i;
function detectImageHeader(ext, header) {
  if (!Buffer.isBuffer(header) || header.length < 4) return null;
  if (ext === ".png" && header.length >= 24 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    const w = header.readUInt32BE(16), h = header.readUInt32BE(20);
    return { mime: "image/png", dimensions: w > 0 && h > 0 ? `${w}x${h}` : null };
  }
  if ((ext === ".jpg" || ext === ".jpeg") && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { mime: "image/jpeg", dimensions: null };
  }
  if (ext === ".webp" && header.length >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mime: "image/webp", dimensions: null };
  }
  return null;
}
function fault(message, code = "PI_TOOL_POLICY") { return Object.assign(new Error(message), { code }); }
function within(root, target) { const rel = path.relative(root, target); return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel)); }
async function safePath(root, input, missing = false) {
  if (typeof input !== "string" || !input || input.includes("\0") || input.includes(":") || path.isAbsolute(input)) throw fault("A project-relative path is required");
  const target = path.resolve(root, input);
  if (!within(root, target)) throw fault("Path is outside the authorized project");
  if ((await fs.lstat(root)).isSymbolicLink() || await fs.realpath(root) !== root) throw fault("Authorized project root changed");
  const parts = path.relative(root, target).split(path.sep).filter(Boolean);
  if (parts.some(p => denied.test(p.replace(/[. ]+$/, "")))) throw fault("Protected configuration path is not exposed to Pi tools");
  if (missing && parts[0]?.toLowerCase() === ".artifacts" && /^mh-workbench-/i.test(parts[1] || "")) {
    throw fault("Protected backup snapshot directory cannot be modified by Pi tools");
  }
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    let stat;
    try { stat = await fs.lstat(current); } catch (error) {
      if (missing && i === parts.length - 1 && error.code === "ENOENT") return target;
      throw error;
    }
    if (stat.isSymbolicLink()) throw fault("Symbolic links and junctions are not supported by restricted Pi tools");
    if (!within(root, await fs.realpath(current))) throw fault("Resolved path is outside the authorized project");
  }
  return target;
}
function schema(properties, required) { return { type: "object", properties, required, additionalProperties: false }; }
function checkAbort(signal) { if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : fault("Tool cancelled", "ABORT_ERR"); }
function result(text) { return { content: [{ type: "text", text }], details: {} }; }
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const regularFile = stat => stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
async function fileDigest(handle, guard) {
  const hash = createHash("sha256"), buffer = Buffer.alloc(65536);
  let position = 0;
  for (;;) {
    guard(); const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead)); position += bytesRead;
  }
  return hash.digest("hex");
}

// Host policy is checked at execution time, not captured at session creation.
// This is NOT an OS sandbox. A project-mode shell requires approval for the
// complete command, because no shell text classifier can constrain its effects.
async function createRestrictedTools({ projectRoot, sessionRoot, executionMode, approve, getPolicy, ownerSessionId, getExecutionContext, onCommandState, supportsImage }) {
  const root = await fs.realpath(projectRoot);
  const outputRoot = sessionRoot ? path.join(path.resolve(sessionRoot), "tool-output") : null;
  if (ownerSessionId != null && (typeof ownerSessionId !== "string" || !ownerSessionId || ownerSessionId.length > 512 || /[\x00-\x1f\x7f]/.test(ownerSessionId))) throw fault("A valid native session owner is required");
  const ownerDirectory = ownerSessionId == null ? null : createHash("sha256").update(ownerSessionId).digest("hex");
  const backupRoot = sessionRoot ? path.join(path.resolve(sessionRoot), "tool-write-backups") : null;
  const protectManagedStorage = async (input, writing, fullAccess) => {
    if (typeof input !== "string" || !input || input.includes("\0")) return;
    const candidate = path.resolve(root, input);
    const protectedPath = target => backupRoot && within(backupRoot, target) || writing && outputRoot && within(outputRoot, target);
    if (protectedPath(candidate)) throw fault("Managed logs and recovery evidence cannot be accessed as ordinary project files");
    if (!fullAccess) return;
    let canonical;
    try { canonical = await fs.realpath(candidate); }
    catch (err) {
      if (err.code !== "ENOENT") throw err;
      if (writing) canonical = path.join(await fs.realpath(path.dirname(candidate)), path.basename(candidate));
    }
    if (canonical && protectedPath(canonical)) throw fault("Managed logs and recovery evidence cannot be accessed through a file alias");
  };
  const checkBackupRoot = async (create = false) => {
    if (!backupRoot || !path.isAbsolute(sessionRoot)) throw fault("Existing-file writes require an explicit isolated recovery directory", "PI_WRITE_BACKUP_REQUIRED");
    const base = path.dirname(backupRoot), baseStat = await fs.lstat(base);
    if (!baseStat.isDirectory() || baseStat.isSymbolicLink() || await fs.realpath(base) !== base) throw fault("Isolated recovery directory changed");
    if (create) await fs.mkdir(backupRoot, { mode: 0o700 }).catch(err => { if (err.code !== "EEXIST") throw err; });
    const stat = await fs.lstat(backupRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(backupRoot) !== backupRoot) throw fault("Recovery directory changed");
  };
  const recoveryRecords = async () => {
    if (!backupRoot) return [];
    try { await checkBackupRoot(); } catch (err) { if (err.code === "ENOENT") return []; throw err; }
    const entries = await fs.readdir(backupRoot);
    if (entries.length > WRITE_BACKUP_MAX_FILES) throw fault("Recovery directory needs manual review before further file tools", "PI_WRITE_RECOVERY_REQUIRED");
    const records = [];
    for (const name of entries) {
      if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
      const file = path.join(backupRoot, name), stat = await fs.lstat(file);
      if (!regularFile(stat) || stat.size > 16384 || await fs.realpath(file) !== file) throw fault("Recovery record changed", "PI_WRITE_RECOVERY_REQUIRED");
      const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        if (!sameFile(await handle.stat(), stat)) throw fault("Recovery record changed while opening", "PI_WRITE_RECOVERY_REQUIRED");
        records.push(JSON.parse(await handle.readFile("utf8")));
      } finally { await handle.close(); }
    }
    return records;
  };
  const checkPendingWrite = async (target, openedIdentity) => {
    const canonical = await fs.realpath(target).catch(err => { if (err.code === "ENOENT") return target; throw err; });
    const identity = openedIdentity || await fs.stat(target).catch(err => { if (err.code === "ENOENT") return null; throw err; });
    const pathKey = value => typeof value === "string" ? process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value) : null;
    const pending = (await recoveryRecords()).find(entry => entry.state !== "committed" && entry.state !== "restored"
      && (pathKey(entry.target) === pathKey(target) || pathKey(entry.target) === pathKey(canonical)
        || identity && entry.fileDev === String(identity.dev) && entry.fileIno === String(identity.ino)));
    if (pending) {
      const reference = pending.nativeSessionId === (ownerSessionId ?? null) ? ` Recovery reference: ${pending.recoveryId}; metadata: ${path.join(backupRoot, `${pending.recoveryId}.json`)}` : " Review recovery in the original session.";
      throw fault(`This file has an unconfirmed write; its current bytes are not a confirmed result.${reference}`, "PI_WRITE_RECOVERY_REQUIRED");
    }
  };
  const writeExisting = async ({ id, target, parent, parentStat, original, originalStat, originalDigest, accepted, signal, content }) => {
    if (originalStat.size > WRITE_BACKUP_MAX_BYTES) throw fault("Existing file exceeds the 16 MiB recoverable-write budget; no bytes changed", "PI_WRITE_BACKUP_LIMIT");
    await checkBackupRoot(true);
    const names = await fs.readdir(backupRoot);
    let total = 0;
    for (const name of names) {
      const stat = await fs.lstat(path.join(backupRoot, name));
      if (!regularFile(stat)) throw fault("Recovery storage requires manual review", "PI_WRITE_RECOVERY_REQUIRED");
      total += stat.size;
    }
    // Reserve the temporary complete journal used for every atomic status update.
    if (names.length + 3 > WRITE_BACKUP_MAX_FILES || total + originalStat.size + 32768 > WRITE_BACKUP_TOTAL_BYTES) throw fault("Recoverable-write storage budget exhausted; no bytes changed", "PI_WRITE_BACKUP_LIMIT");
    const originalBytes = Buffer.alloc(originalStat.size);
    let read = 0;
    while (read < originalBytes.length) {
      guard(accepted, signal);
      const { bytesRead } = await original.read(originalBytes, read, originalBytes.length - read, read);
      if (!bytesRead) throw fault("Original file changed while preparing recovery");
      read += bytesRead;
    }
    if (createHash("sha256").update(originalBytes).digest("hex") !== originalDigest) throw fault("Original file changed while preparing recovery");
    const recoveryId = randomUUID(), backupPath = path.join(backupRoot, `${recoveryId}.bin`), journalPath = path.join(backupRoot, `${recoveryId}.json`);
    const context = getExecutionContext ? getExecutionContext(id) : {};
    if (typeof id !== "string" || !/^[a-zA-Z0-9_|-]{1,512}$/.test(id)) throw fault("A safe tool call identity is required for recoverable writes");
    for (const key of ["taskId", "turnId"]) if (context?.[key] != null && (typeof context[key] !== "string" || context[key].length > 512 || /[\x00-\x1f\x7f]/.test(context[key]))) throw fault("Invalid write execution ownership");
    const newBytes = Buffer.from(content, "utf8");
    const record = { version: 1, recoveryId, state: "prepared", target, projectRoot: root, nativeSessionId: ownerSessionId ?? null,
      taskId: context?.taskId ?? null, turnId: context?.turnId ?? null, toolCallId: id, toolName: "mh_write_file",
      fileDev: String(originalStat.dev), fileIno: String(originalStat.ino), originalBytes: originalBytes.length,
      originalHash: originalDigest, intendedHash: createHash("sha256").update(newBytes).digest("hex") };
    const recoveryFiles = new Map();
    const durableWrite = async (file, value, flags) => {
      if (!(flags & constants.O_EXCL)) throw fault("Recovery records require exclusive creation", "PI_WRITE_RECOVERY_REQUIRED");
      const handle = await fs.open(file, constants.O_WRONLY | flags | (constants.O_NOFOLLOW || 0), 0o600);
      try {
        const stat = await handle.stat(), entry = await fs.lstat(file);
        if (!regularFile(stat) || !regularFile(entry) || !sameFile(stat, entry)) throw fault("Recovery file identity changed", "PI_WRITE_RECOVERY_REQUIRED");
        recoveryFiles.set(file, stat);
        await handle.writeFile(value); await handle.sync();
      } finally { await handle.close(); }
    };
    const persistRecord = async state => {
      // Never truncate the only complete target/owner record. A failed update
      // leaves the last durable journal plus the original backup recoverable.
      const staged = path.join(backupRoot, `${recoveryId}.${randomUUID()}.tmp`);
      try {
        await durableWrite(staged, JSON.stringify({ ...record, state }), constants.O_CREAT | constants.O_EXCL);
        const current = await fs.lstat(journalPath);
        if (!regularFile(current) || !sameFile(current, recoveryFiles.get(journalPath))) throw fault("Recovery metadata changed before replacement", "PI_WRITE_RECOVERY_REQUIRED");
        await fs.rename(staged, journalPath);
        recoveryFiles.set(journalPath, recoveryFiles.get(staged)); recoveryFiles.delete(staged);
      } finally {
        if (recoveryFiles.has(staged)) {
          const existing = await fs.lstat(staged).catch(err => { if (err.code === "ENOENT") return null; throw err; });
          if (existing) {
            if (!regularFile(existing) || !sameFile(existing, recoveryFiles.get(staged))) throw fault("Recovery metadata cleanup requires verification", "PI_WRITE_RECOVERY_REQUIRED");
            await fs.unlink(staged);
          }
        }
      }
    };
    let prepared = false, modified = false, committed = false;
    const validateIdentity = async () => {
      const current = await fs.lstat(target), opened = await original.stat(), directory = await fs.lstat(parent);
      if (!regularFile(current) || !regularFile(opened) || !sameFile(current, originalStat) || !sameFile(opened, originalStat)
        || !sameFile(directory, parentStat) || directory.isSymbolicLink() || await fs.realpath(parent) !== parent) throw fault("Write target identity changed; recovery must be checked manually", "PI_WRITE_RECOVERY_REQUIRED");
    };
    const writeAt = async buffer => {
      let position = 0;
      while (position < buffer.length) {
        const { bytesWritten } = await original.write(buffer, position, buffer.length - position, position);
        if (!bytesWritten) throw fault("File write made no progress", "PI_WRITE_FAILED");
        position += bytesWritten;
      }
    };
    const removeRecoveryFile = async file => {
      if (!recoveryFiles.has(file)) return;
      const entry = await fs.lstat(file).catch(err => { if (err.code === "ENOENT") return null; throw err; });
      if (!entry) return;
      if (!regularFile(entry) || !sameFile(entry, recoveryFiles.get(file))) throw fault("Recovery cleanup requires manual verification", "PI_WRITE_RECOVERY_REQUIRED");
      await fs.unlink(file);
    };
    const removeRecovery = async () => { await removeRecoveryFile(backupPath); await removeRecoveryFile(journalPath); };
    try {
      await durableWrite(backupPath, originalBytes, constants.O_CREAT | constants.O_EXCL);
      await durableWrite(journalPath, JSON.stringify(record), constants.O_CREAT | constants.O_EXCL); prepared = true;
      guard(accepted, signal); await validateIdentity();
      if (await fileDigest(original, () => guard(accepted, signal)) !== originalDigest) throw fault("Write target changed before modification");
      await persistRecord("applying"); guard(accepted, signal); await validateIdentity();
      modified = true;
      await original.truncate(0); guard(accepted, signal);
      await original.writeFile(newBytes); guard(accepted, signal);
      await original.sync(); committed = true;
      await persistRecord("committed"); await removeRecovery();
    } catch (cause) {
      if (!prepared) {
        // No original bytes were touched. Any partial recovery metadata is
        // retained if cleanup itself fails, rather than risking the original.
        await removeRecovery();
        throw cause;
      }
      if (!modified) { await removeRecovery(); throw cause; }
      if (!committed) {
        try {
          await validateIdentity();
          const stat = await original.stat();
          if (stat.size > Math.max(newBytes.length, originalBytes.length)) throw fault("Current bytes exceed this write's recovery scope");
          const current = Buffer.alloc(stat.size);
          let offset = 0;
          while (offset < current.length) {
            const { bytesRead } = await original.read(current, offset, current.length - offset, offset);
            if (!bytesRead) throw fault("Current bytes changed during recovery verification");
            offset += bytesRead;
          }
          const ours = current.length <= newBytes.length && current.equals(newBytes.subarray(0, current.length));
          const unchanged = createHash("sha256").update(current).digest("hex") === originalDigest;
          if (!unchanged && !ours) throw fault("Current bytes were changed by another writer");
          // Undo only our own partial write, even if cancellation or a policy
          // downgrade requested the stop. Never follow a replacement pathname.
          if (!unchanged) { await original.truncate(0); await writeAt(originalBytes); await original.sync(); }
          if (await fileDigest(original, () => {}) !== originalDigest) throw fault("Restored bytes could not be verified");
          await persistRecord("restored"); await removeRecovery();
          throw Object.assign(cause, { writeRestored: true });
        } catch (recoveryError) {
          if (recoveryError === cause || recoveryError.writeRestored) throw recoveryError;
          throw Object.assign(fault(`File write failed and recovery is unconfirmed. Recovery reference: ${recoveryId}; metadata: ${journalPath}; original backup: ${backupPath}`, "PI_WRITE_RECOVERY_REQUIRED"),
            { recoveryId, recoveryPath: journalPath, executionEnded: true, cause, recoveryError });
        }
      }
      throw Object.assign(fault(`File contents were written, but recovery bookkeeping is unconfirmed. Recovery reference: ${recoveryId}; metadata: ${journalPath}; original backup: ${backupPath}`, "PI_WRITE_RECOVERY_REQUIRED"), { recoveryId, recoveryPath: journalPath, executionEnded: true, cause });
    }
  };
  const checkOutputRoot = async (create = false, subdirectories = []) => {
    if (!outputRoot || !path.isAbsolute(sessionRoot)) throw fault("Command output requires an explicit isolated session directory");
    const base = path.dirname(outputRoot);
    if ((await fs.lstat(base)).isSymbolicLink() || await fs.realpath(base) !== base) throw fault("Isolated session directory changed");
    if (create) await fs.mkdir(outputRoot, {recursive: false}).catch(err => { if (err.code !== "EEXIST") throw err; });
    const stat = await fs.lstat(outputRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(outputRoot) !== outputRoot) throw fault("Tool output directory changed");
    let current = outputRoot;
    for (const part of subdirectories) {
      if (!/^[a-f0-9]{64}$/.test(part)) throw fault("Invalid tool output ownership directory");
      current = path.join(current, part);
      if (create) await fs.mkdir(current).catch(err => { if (err.code !== "EEXIST") throw err; });
      const entry = await fs.lstat(current);
      if (!entry.isDirectory() || entry.isSymbolicLink() || await fs.realpath(current) !== current) throw fault("Tool output ownership directory changed");
    }
  };
  const outputFile = async id => {
    if (typeof id !== "string" || !/^[a-zA-Z0-9_|-]{1,512}$/.test(id)) throw fault("A safe tool call identity is required");
    // Responses tool IDs contain a call-id/item-id separator ('|'), which is
    // forbidden in Windows filenames. Hash composite/long IDs deterministically.
    const name = /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : `call-${createHash("sha256").update(id).digest("hex")}`;
    const context = getExecutionContext ? getExecutionContext(id) : {};
    const identity = { nativeSessionId: ownerSessionId ?? null, taskId: context?.taskId ?? null, turnId: context?.turnId ?? null, toolCallId: id, toolName: "mh_run_command" };
    for (const key of ["taskId", "turnId"]) if (identity[key] != null && (typeof identity[key] !== "string" || identity[key].length > 512 || /[\x00-\x1f\x7f]/.test(identity[key]))) throw fault("Invalid tool execution ownership");
    const directories = ownerDirectory ? [ownerDirectory, createHash("sha256").update(JSON.stringify([identity.taskId, identity.turnId])).digest("hex")] : [];
    await checkOutputRoot(true, directories);
    return { logPath: path.join(outputRoot, ...directories, `${name}.log`), identity };
  };
  const resolveOutput = async (input, allowExternalAlias = false) => {
    if (!outputRoot || typeof input !== "string" || !input || input.includes("\0")) return null;
    const candidate = path.resolve(root, input), lexicalMatch = within(outputRoot, candidate);
    if (!lexicalMatch && !allowExternalAlias) return null;
    const canonical = await fs.realpath(candidate);
    if (!within(outputRoot, canonical)) {
      if (lexicalMatch) throw fault("Command log resolves outside isolated output storage");
      return null;
    }
    const relative = path.relative(outputRoot, canonical).split(path.sep), directories = relative.slice(0, -1);
    if (!/^[a-zA-Z0-9_-]{1,128}\.log$/.test(path.basename(canonical))
      || ownerDirectory && (directories.length !== 2 || directories[0] !== ownerDirectory)
      || !ownerDirectory && directories.length) throw fault("Command log does not belong to this native session");
    await checkOutputRoot(false, directories);
    const target = canonical, stat = await fs.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1 || await fs.realpath(target) !== target) throw fault("Tool output file changed");
    if (!ownerDirectory) return { target, identity: stat };
    const manifestPath = `${target}.owner.json`, manifestStat = await fs.lstat(manifestPath);
    if (!regularFile(manifestStat) || manifestStat.size > 8192 || await fs.realpath(manifestPath) !== manifestPath) throw fault("Command log ownership is unavailable");
    const manifestHandle = await fs.open(manifestPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    let manifest;
    try {
      if (!sameFile(await manifestHandle.stat(), manifestStat)) throw fault("Command log ownership changed");
      manifest = JSON.parse(await manifestHandle.readFile("utf8"));
    } finally { await manifestHandle.close(); }
    const expectedDirectory = createHash("sha256").update(JSON.stringify([manifest.taskId ?? null, manifest.turnId ?? null])).digest("hex");
    const expectedName = typeof manifest.toolCallId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(manifest.toolCallId)
      ? manifest.toolCallId : `call-${createHash("sha256").update(String(manifest.toolCallId)).digest("hex")}`;
    if (manifest.nativeSessionId !== ownerSessionId || manifest.toolName !== "mh_run_command" || typeof manifest.toolCallId !== "string"
      || expectedDirectory !== directories[1] || path.basename(target) !== `${expectedName}.log`
      || manifest.fileDev !== String(stat.dev) || manifest.fileIno !== String(stat.ino)) throw fault("Command log ownership does not match this native session");
    return { target, identity: stat };
  };
  const policy = () => {
    const current = getPolicy ? getPolicy() : {mode: executionMode, revision: 0};
    if (!["read-only", "project", "full"].includes(current?.mode)) throw fault("Permission policy is unavailable");
    return {mode: current.mode, revision: current.revision || 0};
  };
  const guard = (accepted, signal) => {
    checkAbort(signal);
    const current = policy();
    if (current.mode !== accepted.mode || current.revision !== accepted.revision) throw fault("Permissions changed; retry this tool under the current policy", "PI_PERMISSION_CHANGED");
  };
  const resolve = async (accepted, input, missing = false) => {
    if (accepted.mode !== "full") return safePath(root, input, missing);
    if (typeof input !== "string" || !input || input.includes("\0")) throw fault("A valid file path is required");
    // Full access is intentionally not confined to the project. O_NOFOLLOW and
    // regular-file checks below still protect against accidental device writes.
    return path.resolve(root, input);
  };
  const properties = { path: { type: "string", description: "Project-relative path; absolute paths are accepted in full-access mode" } };
  const tools = [{
    name: "mh_read_file", label: "Read file", description: "Read a UTF-8 file in pages (offset starts at line 1; limit defaults to 400, maximum 2000; max 32 KiB per page) OR inspect a PNG/JPEG/WebP image file (up to 4 MiB, including preview screenshots under .artifacts/) directly as multimodal visual input when the active model supports images. Use the returned next offset/column to continue text files, including inside very long lines. This native session's command output logs, including its older turns, can be read using their returned path; other sessions' logs and host recovery storage are not ordinary files. Files with pending write recovery must first be reviewed. Project/read-only mode protects configuration and rejects symlinks; full access can read outside the project.",
    parameters: schema({...properties, offset: {type: "integer", minimum: 1}, limit: {type: "integer", minimum: 1, maximum: READ_MAX_LINES}, column: {type: "integer", minimum: 1, description: "1-based Unicode character within the starting line; use the continuation value returned for long lines"}}, ["path"]),
    async execute(id, params, signal, internalOptions) {
      const accepted = policy(); guard(accepted, signal);
      const offset = params.offset ?? 1, limit = params.limit ?? READ_DEFAULT_LINES, column = params.column ?? 1;
      if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > READ_MAX_LINES || !Number.isSafeInteger(column) || column < 1) throw fault("Read offset/column must be positive integers and limit must be 1..2000");
      await protectManagedStorage(params.path, false, accepted.mode === "full");
      const log = await resolveOutput(params.path, accepted.mode === "full");
      const target = log?.target || await resolve(accepted, params.path); guard(accepted, signal);
      if (!log) await checkPendingWrite(target);
      const handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink > 1) throw fault("File is not a regular non-hardlinked file");
        if (!log) await checkPendingWrite(target, stat);
        if (log && !sameFile(stat, log.identity)) throw fault("Command log changed while opening it");
        const openedPath = await fs.lstat(target);
        if (!regularFile(openedPath) || !sameFile(stat, openedPath)) throw fault("File identity changed while opening it");
        if (!log) await resolve(accepted, params.path);
        if (!log && accepted.mode === "full") {
          const reopenedLog = await resolveOutput(target, true);
          if (reopenedLog && !sameFile(stat, reopenedLog.identity)) throw fault("Command log changed while opening it");
        }
        guard(accepted, signal);
        const ext = !log ? path.extname(target).toLowerCase() : "";
        if ([".png", ".jpg", ".jpeg", ".webp"].includes(ext) && stat.size >= 4) {
          const headBuf = Buffer.alloc(Math.min(32, stat.size));
          const { bytesRead: headRead } = await handle.read(headBuf, 0, headBuf.length, 0);
          const imageMeta = detectImageHeader(ext, headBuf.subarray(0, headRead));
          if (imageMeta) {
            if (stat.size > IMAGE_MAX_BYTES) throw fault("Image file exceeds 4 MiB limit for multimodal inspection");
            if (internalOptions?.batchTextOnly) {
              return {
                content: [{ type: "text", text: `[图片文件 ${params.path}（${imageMeta.mime}${imageMeta.dimensions ? `，${imageMeta.dimensions}` : ""}，${stat.size} 字节）：请单独调用 mh_read_file({path:${JSON.stringify(params.path)}}) 查看视觉画面]` }],
                details: { kind: "image", mime: imageMeta.mime, bytes: stat.size, totalLines: 1, nextOffset: null, nextColumn: null },
              };
            }
            const canInspectImage = typeof supportsImage === "function" ? Boolean(supportsImage()) : Boolean(supportsImage);
            if (!canInspectImage) {
              throw fault("Current model does not declare image input capability; switch to a multimodal model to inspect PNG/JPEG/WebP files", "PI_IMAGE_UNSUPPORTED");
            }
            const imgBuf = Buffer.alloc(stat.size);
            let readPos = 0;
            while (readPos < stat.size) {
              guard(accepted, signal);
              const { bytesRead } = await handle.read(imgBuf, readPos, stat.size - readPos, readPos);
              if (!bytesRead) break;
              readPos += bytesRead;
            }
            if (readPos !== stat.size) throw fault("File changed during this read; retry against its current version");
            await checkPendingWrite(target, stat);
            const finalStat = await handle.stat(), finalEntry = await fs.lstat(target);
            if (!regularFile(finalStat) || !regularFile(finalEntry) || !sameFile(stat, finalStat) || !sameFile(stat, finalEntry)
              || finalStat.size !== stat.size || finalStat.mtimeMs !== stat.mtimeMs || finalStat.ctimeMs !== stat.ctimeMs) {
              throw fault("File changed during this read; retry against its current version");
            }
            const sha256 = createHash("sha256").update(imgBuf).digest("hex");
            return {
              content: [
                { type: "text", text: `[已加载图片文件 ${params.path}（${imageMeta.mime}${imageMeta.dimensions ? `，${imageMeta.dimensions}` : ""}，${imgBuf.length} 字节，sha256=${sha256}）]` },
                { type: "image", data: imgBuf.toString("base64"), mimeType: imageMeta.mime },
              ],
              details: { kind: "image", mime: imageMeta.mime, bytes: imgBuf.length, sha256, totalLines: 1, nextOffset: null, nextColumn: null },
            };
          }
        }
        const buffer = Buffer.alloc(65536), decoder = new StringDecoder("utf8"), content = [];
        let line = 1, charColumn = 1, bytes = 0, next = null, firstLine = null, lastLine = null, hasCharacters = false;
        const consume = text => {
          for (const char of text) {
            hasCharacters = char !== "\n";
            if (line >= offset && (line > offset || charColumn >= column) && !next) {
              const size = Buffer.byteLength(char);
              if (line - offset >= limit || bytes + size > READ_CONTENT_BYTES) next = {offset: line, column: charColumn};
              else { content.push(char); bytes += size; firstLine ??= line; lastLine = line; }
            }
            if (char === "\n") { line++; charColumn = 1; } else charColumn++;
          }
        };
        let position = 0;
        while (position < stat.size) {
          guard(accepted, signal);
          const {bytesRead} = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
          if (!bytesRead) break;
          position += bytesRead;
          consume(decoder.write(buffer.subarray(0, bytesRead)));
        }
        consume(decoder.end()); guard(accepted, signal);
        if (!log) {
          await checkPendingWrite(target, stat);
          const finalStat = await handle.stat(), finalEntry = await fs.lstat(target);
          if (!regularFile(finalStat) || !regularFile(finalEntry) || !sameFile(stat, finalStat) || !sameFile(stat, finalEntry)
            || finalStat.size !== stat.size || finalStat.mtimeMs !== stat.mtimeMs || finalStat.ctimeMs !== stat.ctimeMs) throw fault("File changed during this read; retry against its current version");
        }
        const totalLines = line - 1 + (hasCharacters ? 1 : 0);
        const footer = `\n[${firstLine === null ? "未显示内容" : `已显示第 ${firstLine}–${lastLine} 行`}，共 ${totalLines} 行；${next ? `用 offset=${next.offset}${next.column > 1 ? `, column=${next.column}` : ""} 继续读取` : "已到文件末尾"}]`;
        return {content: [{type: "text", text: content.join("") + footer}], details: {totalLines, nextOffset: next?.offset ?? null, nextColumn: next?.column ?? null}};
      } finally { await handle.close(); }
    },
  }, {
    name: "mh_list_directory", label: "List directory", description: "List up to 200 entries. Only full access can inspect protected or external directories.",
    parameters: schema(properties, ["path"]),
    async execute(id, params, signal) {
      const accepted = policy(); guard(accepted, signal);
      const target = await resolve(accepted, params.path); guard(accepted, signal);
      const entries = await fs.readdir(target, { withFileTypes: true }); guard(accepted, signal);
      return result(entries.filter(e => accepted.mode === "full" || !denied.test(e.name) && !e.isSymbolicLink()).slice(0, 200).map(e => `${e.isDirectory() ? "directory" : "file"}\t${e.name}`).join("\n"));
    },
  }];
  // Keep the original reader, before the SDK adds outer evidence/progress
  // wrappers. A batch is one model tool call, with each read using its guards.
  const readFileTool = tools[0], readOne = readFileTool.execute;
  tools.push({
    name: "mh_read_files", label: "Read independent files", description: "Read 1 to 4 independent UTF-8 file pages in one call, with at most 2 reads running together. Each entry uses the same authorization, ownership, file identity, recovery and pagination checks as mh_read_file. Return order matches the request; every entry states success, failure or not started, and has its own continuation offset/column. Use mh_read_file for one dependent follow-up page. Does not cache or skip duplicate reads. Cancellation or a permission change stops later entries.",
    parameters: schema({ files: { type: "array", minItems: 1, maxItems: 4, items: schema({ ...readFileTool.parameters.properties,
      path: { ...properties.path, minLength: 1, maxLength: 4096 } }, ["path"]) } }, ["files"]),
    async execute(id, params, signal) {
      const accepted = policy(); guard(accepted, signal);
      if (!params || typeof params !== "object" || Array.isArray(params) || !Object.prototype.hasOwnProperty.call(params, "files") || Object.keys(params).some(key => key !== "files")
        || !Array.isArray(params.files) || params.files.length < 1 || params.files.length > 4) throw fault("Batch reads require 1 to 4 file requests");
      // Validate the whole shape before starting any file, including later
      // entries. The copied requests cannot change while an earlier read waits.
      const requests = params.files.map(request => {
        if (!request || typeof request !== "object" || Array.isArray(request) || !Object.prototype.hasOwnProperty.call(request, "path") || Object.keys(request).some(key => !["path", "offset", "limit", "column"].includes(key))
          || typeof request.path !== "string" || !request.path || request.path.length > 4096 || request.path.includes("\0")) throw fault("Each batch item requires a valid file path and pagination fields only");
        for (const key of ["offset", "limit", "column"]) if (Object.prototype.hasOwnProperty.call(request, key) && !Number.isSafeInteger(request[key])) throw fault("Batch pagination fields must be integers when supplied");
        const offset = request.offset ?? 1, limit = request.limit ?? READ_DEFAULT_LINES, column = request.column ?? 1;
        if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > READ_MAX_LINES || !Number.isSafeInteger(column) || column < 1) throw fault("Batch pagination must use positive integers and limit 1..2000");
        return { path: request.path, offset, limit, column };
      });
      const items = new Array(requests.length), content = new Array(requests.length);
      let cursor = 0, blocked = null;
      const safeError = error => ({ code: typeof error?.code === "string" && /^[A-Z0-9_]{1,80}$/.test(error.code) ? error.code
        : error?.name === "AbortError" ? "ABORT_ERR" : "PI_TOOL_READ_FAILED",
        message: utf8Prefix(Buffer.from(String(error?.message || "File read failed")), 512) });
      const save = (index, status, value, error) => {
        const request = requests[index], metadata = { index, path: request.path, status, contentIndex: index };
        let text;
        if (status === "completed") {
          metadata.page = { totalLines: value.details.totalLines, nextOffset: value.details.nextOffset, nextColumn: value.details.nextColumn };
          text = value.content.filter(part => part.type === "text").map(part => part.text || "").join("\n");
        } else { metadata.error = safeError(error); text = metadata.error.message; }
        const label = JSON.stringify(request.path), shown = Buffer.byteLength(label) <= 768 ? label : utf8Prefix(Buffer.from(label), 768) + "…";
        content[index] = { type: "text", text: `[${index + 1}/${requests.length} ${status} path=${shown}]\n${text}` };
        items[index] = metadata;
      };
      const worker = async () => {
        while (cursor < requests.length && !blocked) {
          try { guard(accepted, signal); } catch (err) { blocked = err; break; }
          const index = cursor++;
          try {
            const value = await readOne.call(readFileTool, id, requests[index], signal, { batchTextOnly: true });
            if (value.isError === true) save(index, "failed", null, fault("The file reader returned an explicit failure", "PI_TOOL_READ_FAILED"));
            else save(index, "completed", value);
          } catch (err) {
            save(index, "failed", null, err);
            try { guard(accepted, signal); } catch (scopeError) { blocked = scopeError; }
          }
        }
      };
      await Promise.all([worker(), worker()]);
      for (let index = 0; index < requests.length; index++) if (!items[index]) save(index, "not_started", null, blocked || fault("Read was not started", "PI_TOOL_READ_NOT_STARTED"));
      const completed = items.filter(item => item.status === "completed").length, failed = items.filter(item => item.status === "failed").length, notStarted = items.length - completed - failed;
      return { content, details: { items, requested: items.length, completed, failed, notStarted, executionEnded: true }, isError: failed > 0 || notStarted > 0 };
    },
  });
  // A live session registers stable tool identities. Registration never grants
  // permission: every call checks the current policy before any side effect.
  if (getPolicy || executionMode !== "read-only") tools.push({
    executionMode: "sequential",
    name: "mh_write_file", label: "Write file", description: "Write a UTF-8 file, up to 256 KiB. Existing files are backed up before modification; originals over 16 MiB or exhausted recovery storage are refused before changes. A recovery-required error must be reviewed instead of blindly retried. Managed logs and recovery evidence cannot be overwritten. Requires per-call approval in project mode; forbidden in read-only mode. Full access can write outside the project without routine approval. Parent directory must exist.",
    parameters: schema({ ...properties, content: { type: "string" } }, ["path", "content"]),
    async execute(id, params, signal) {
      const accepted = policy(); guard(accepted, signal);
      if (accepted.mode === "read-only") throw fault("Read-only mode cannot write files");
      if (typeof params.content !== "string" || Buffer.byteLength(params.content) > 262144) throw fault("Write content exceeds 256 KiB");
      await protectManagedStorage(params.path, true, accepted.mode === "full");
      let target = await resolve(accepted, params.path, true); guard(accepted, signal);
      if (accepted.mode !== "full") {
        if (typeof approve !== "function") throw fault("No approval handler is connected", "PI_APPROVAL_REQUIRED");
        await approve({ id, path: target, signal, toolName: "mh_write_file" });
      }
      guard(accepted, signal);
      target = await resolve(accepted, params.path, true); guard(accepted, signal);
      await checkPendingWrite(target);
      const parent = path.dirname(target), parentStat = await fs.lstat(parent);
      if (!parentStat.isDirectory() || parentStat.isSymbolicLink() || await fs.realpath(parent) !== parent) throw fault("Write parent directory changed");
      let original = null, originalStat = null, originalDigest = null, stage = null, stageHandle = null, stageStat = null;
      try {
        const entry = await fs.lstat(target).catch(err => { if (err.code === "ENOENT") return null; throw err; });
        if (entry) {
          if (!regularFile(entry)) throw fault("Only regular, non-hardlinked files may be written");
          original = await fs.open(target, constants.O_RDWR | (constants.O_NOFOLLOW || 0));
          originalStat = await original.stat();
          if (!regularFile(originalStat) || !sameFile(entry, originalStat)) throw fault("Write target identity changed");
          await checkPendingWrite(target, originalStat);
          if (originalStat.size > WRITE_BACKUP_MAX_BYTES) throw fault("Existing file exceeds the 16 MiB recoverable-write budget; no bytes changed", "PI_WRITE_BACKUP_LIMIT");
          await resolve(accepted, params.path); guard(accepted, signal);
          originalDigest = await fileDigest(original, () => guard(accepted, signal));
        }
        if (original) {
          await writeExisting({ id, target, parent, parentStat, original, originalStat, originalDigest, accepted, signal, content: params.content });
          return result(`Wrote ${target}`);
        }
        stage = path.join(parent, `.mh-write-${randomUUID()}.tmp`);
        stageHandle = await fs.open(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), originalStat ? originalStat.mode & 0o777 : 0o600);
        stageStat = await stageHandle.stat();
        if (!regularFile(stageStat) || await fs.realpath(stage) !== stage) throw fault("Write staging file changed");
        await stageHandle.writeFile(params.content, "utf8");
        await stageHandle.sync(); guard(accepted, signal);
        await resolve(accepted, params.path, true); guard(accepted, signal);
        const currentParent = await fs.lstat(parent);
        if (!sameFile(currentParent, parentStat) || currentParent.isSymbolicLink() || await fs.realpath(parent) !== parent) throw fault("Write parent directory changed before commit");
        if (original) {
          const current = await fs.lstat(target), opened = await original.stat();
          if (!regularFile(current) || !sameFile(current, originalStat) || !sameFile(opened, originalStat)
            || current.size !== originalStat.size || current.mtimeMs !== originalStat.mtimeMs
            || await fileDigest(original, () => guard(accepted, signal)) !== originalDigest) throw fault("Write target changed before commit");
        } else {
          try { await fs.lstat(target); throw fault("Write target appeared before commit"); } catch (err) { if (err.code !== "ENOENT") throw err; }
        }
        if (!sameFile(await fs.lstat(stage), stageStat)) throw fault("Write staging file changed before commit");
        await stageHandle.close(); stageHandle = null;
        if (original) { await original.close(); original = null; }
        guard(accepted, signal);
        // Commit has no subsequent cancellation guard: once published, report the
        // completed write rather than claiming a late abort prevented it.
        // Publish a new file without replacing a path that appeared after the
        // last check. The staging hardlink is removed immediately after commit.
        await fs.link(stage, target);
        const published = await fs.lstat(target);
        if (!published.isFile() || published.isSymbolicLink() || published.nlink !== 2 || !sameFile(published, stageStat)) {
          throw fault(`New file publication requires identity verification: ${target}; staging: ${stage}`, "PI_WRITE_CLEANUP_UNCONFIRMED");
        }
        try { await fs.unlink(stage); stage = null; }
        catch (cause) {
          const retained = stage; stage = null;
          throw Object.assign(fault(`New file was committed, but staging-link cleanup is unconfirmed: ${retained}`, "PI_WRITE_CLEANUP_UNCONFIRMED"), { cause });
        }
      } finally {
        await stageHandle?.close(); await original?.close();
        if (stage) {
          const existing = await fs.lstat(stage).catch(err => { if (err.code === "ENOENT") return null; throw err; });
          if (existing) {
            if (!stageStat || !sameFile(existing, stageStat)) throw fault(`Write staging cleanup requires manual verification: ${stage}`, "PI_WRITE_CLEANUP_UNCONFIRMED");
            await fs.unlink(stage);
          }
        }
      }
      return result(`Wrote ${target}`);
    },
  });
  if (getPolicy || executionMode === "full") tools.push({
    executionMode: "sequential",
    name: "mh_run_command", label: "Run shell command", description: "Run a command using the system shell (cmd.exe on Windows, /bin/sh otherwise). NOT sandboxed. Project mode asks for approval for every complete command; full access omits routine approval; read-only mode refuses. Timeout is at most 120 seconds. Results are at most 16 KiB, keeping the beginning and end; complete output is saved to the returned isolated log path, readable with mh_read_file.",
    parameters: schema({ command: {type: "string"}, cwd: {type: "string", description: "Optional working directory, default is the project"}, timeoutMs: {type: "integer", minimum: 1, maximum: 120000} }, ["command"]),
    async execute(id, params, signal, onUpdate) {
      const accepted = policy(); guard(accepted, signal);
      if (accepted.mode === "read-only") throw fault("Read-only mode cannot execute shell commands");
      if (typeof params.command !== "string" || !params.command.trim() || params.command.includes("\0") || params.command.length > 32768) throw fault("A nonempty command up to 32768 characters is required");
      const timeoutMs = params.timeoutMs ?? 60000;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw fault("Command timeout must be 1..120000 milliseconds");
      const cwd = await resolve(accepted, params.cwd || "."); guard(accepted, signal);
      if (!(await fs.stat(cwd)).isDirectory()) throw fault("Command cwd must be a directory");
      guard(accepted, signal);
      if (accepted.mode !== "full") {
        if (typeof approve !== "function") throw fault("No approval handler is connected", "PI_APPROVAL_REQUIRED");
        await approve({id, command: params.command, path: cwd, toolName: "mh_run_command", signal});
      }
      guard(accepted, signal);
      // Revalidate the cwd after waiting for a user's approval.
      await resolve(accepted, params.cwd || "."); guard(accepted, signal);
      const { logPath, identity } = await outputFile(id); guard(accepted, signal);
      const handle = await fs.open(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);
      let commandStarted = false;
      try {
        if (ownerDirectory) {
          const stat = await handle.stat();
          await fs.writeFile(`${logPath}.owner.json`, JSON.stringify({ ...identity, fileDev: String(stat.dev), fileIno: String(stat.ino) }), { flag: "wx", mode: 0o600 });
        }
        guard(accepted, signal); commandStarted = true;
        return await runCommand(params.command, cwd, timeoutMs, signal, handle, logPath, { onCommandState, identity, onUpdate });
      }
      // Once started, runCommand owns the log until the actual process/pipes
      // and writes end. An unknown receipt must not close a still-live writer.
      finally { if (!commandStarted) await handle.close(); }
    },
  });
  return tools;
}
function runCommand(command, cwd, timeoutMs, signal, outputHandle, outputPath, options = {}) {
  const {spawn} = require("node:child_process");
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const child = spawn(windows ? process.env.ComSpec || "cmd.exe" : "/bin/sh", windows ? ["/d", "/s", "/c", `"${command}"`] : ["-c", command], {
      cwd, windowsHide: true, windowsVerbatimArguments: windows, detached: !windows, stdio: ["ignore", "pipe", "pipe"],
    });
    let head = Buffer.alloc(0), tail = Buffer.alloc(0), bytes = 0, failure = null, writes = Promise.resolve();
    let settled = false, rootExited = false, treeConfirmed = false, writesEnded = false, stopping = false, closingLog = false, logClosed = false;
    let exitCode = null, stoppedBy = null, stopTimer = null, groupTimer = null, stopPromise = null, stopResolve = null, stopAttempt = 0;
    let completionResolve, logResolve;
    const completion = new Promise(resolve => { completionResolve = resolve; });
    const logCompletion = new Promise(resolve => { logResolve = resolve; });
    const helpers = new Set(), identity = options.identity || {};
    const key = createHash("sha256").update(JSON.stringify([identity.nativeSessionId, identity.taskId, identity.turnId, identity.toolCallId])).digest("hex");
    let currentState;
    let progressTimer = null, lastProgressBytes = 0, lastProgressAt = Date.now(), progressInFlight = 0, progressDeliveryFailed = false;
    const emitProgress = force => {
      if (force && progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null; }
      if (typeof options.onUpdate !== "function" || settled || bytes === lastProgressBytes || progressInFlight >= (force ? 2 : 1)) return;
      lastProgressBytes = bytes; lastProgressAt = Date.now(); progressInFlight++;
      let returned;
      try {
        const output = commandOutput(head, tail, bytes, `[命令过程：已收到 ${bytes} 字节；尚未确认结束]\n`, `\n[输出日志：${outputPath}]`, true);
        returned = options.onUpdate({ content: [{ type: "text", text: output.text }], details: {
          phase: "running", executionEnded: false, outputPath, outputBytes: bytes, truncated: output.truncated, omittedBytes: output.omittedBytes,
        } });
      } catch {
        progressDeliveryFailed = true;
      }
      if (returned && typeof returned.then === "function") {
        Promise.resolve(returned).catch(() => { progressDeliveryFailed = true; }).finally(() => {
          progressInFlight--; scheduleProgress();
        });
      } else { progressInFlight--; scheduleProgress(); }
    };
    const scheduleProgress = () => {
      if (typeof options.onUpdate !== "function" || settled || progressTimer !== null || bytes === lastProgressBytes || progressInFlight) return;
      progressTimer = setTimeout(() => { progressTimer = null; emitProgress(false); }, Math.max(0, COMMAND_PROGRESS_INTERVAL_MS - (Date.now() - lastProgressAt)));
    };
    const publish = phase => {
      const verified = phase === "closed";
      currentState = { ...identity, key, phase, rootExited, treeConfirmed,
        executionEnded: verified, cleanupVerified: verified, stop: terminate, completion };
      options.onCommandState?.(currentState);
      return currentState;
    };
    const rejectOnce = err => { if (!settled) { settled = true; reject(err); } };
    const unknown = reason => {
      if (currentState?.phase === "closed") return currentState;
      emitProgress(true);
      clearTimeout(progressTimer); progressTimer = null;
      clearTimeout(stopTimer); clearTimeout(groupTimer); clearTimeout(timer);
      const state = publish("unconfirmed");
      const err = Object.assign(fault(`Command cleanup is unconfirmed (${reason}); the owned process tree is still protected`, "PI_COMMAND_STOP_UNCONFIRMED"),
        { executionEnded: false, cleanupVerified: false, cause: failure, logCompletion });
      rejectOnce(err);
      stopResolve?.(state); stopResolve = null; stopPromise = null;
    };
    const complete = async () => {
      if (currentState?.phase === "closed" || closingLog || !rootExited || !writesEnded || helpers.size || stopping && !treeConfirmed) return;
      closingLog = true;
      try {
        if (!logClosed) { await outputHandle.close?.(); logClosed = true; logResolve(); }
      } catch (err) {
        closingLog = false; failure ||= err; unknown("output_log_close_failed"); return;
      }
      closingLog = false;
      emitProgress(true);
      // Observe already-rejected async callbacks without awaiting a slow UI
      // observer. A still-pending callback is recorded as unconfirmed delivery.
      await Promise.resolve();
      cleanup(); clearTimeout(stopTimer); clearTimeout(groupTimer);
      if (!stopping) treeConfirmed = true;
      const state = publish("closed"); completionResolve(state);
      stopResolve?.(state); stopResolve = null; stopPromise = null;
      if (settled) return;
      if (failure) { rejectOnce(Object.assign(failure, { executionEnded: true, cleanupVerified: true })); return; }
      const prefix = `Exit code: ${exitCode}${stoppedBy ? `; signal: ${stoppedBy}` : ""}\n`, suffix = `\n[完整输出：${outputPath}]`;
      let output;
      try { output = commandOutput(head, tail, bytes, prefix, suffix); } catch (err) { rejectOnce(err); return; }
      settled = true;
      resolve({content: [{type: "text", text: output.text}], details: {exitCode, signal: stoppedBy, truncated: output.truncated, outputPath, outputBytes: bytes, omittedBytes: output.omittedBytes,
        ...(progressDeliveryFailed ? { progressDeliveryFailed: true } : {}), ...(progressInFlight ? { progressDeliveryPending: true } : {}) }, isError: exitCode !== 0});
    };
    const capture = stream => chunk => {
      if (logClosed || closingLog) return;
      stream.pause(); bytes += chunk.length;
      if (head.length < COMMAND_HEAD_BYTES) head = Buffer.concat([head, chunk.subarray(0, COMMAND_HEAD_BYTES - head.length)]);
      tail = Buffer.concat([tail, chunk]).subarray(-COMMAND_TAIL_BYTES);
      scheduleProgress();
      // Pause each pipe while its data is being written. The full log is never
      // retained in memory, including commands whose output exceeds 256 KiB.
      writes = writes.then(async () => {
        let offset = 0;
        while (offset < chunk.length) {
          const written = await outputHandle.write(chunk, offset, chunk.length - offset);
          if (!written.bytesWritten) throw fault("Unable to persist complete command output", "PI_OUTPUT_LOG_FAILED");
          offset += written.bytesWritten;
        }
      }).catch(err => { void terminate(err); }).finally(() => stream.resume());
    };
    child.stdout.on("data", capture(child.stdout)); child.stderr.on("data", capture(child.stderr));
    const terminate = cause => {
      if (currentState?.phase === "closed") return Promise.resolve(currentState);
      if (stopPromise) return stopPromise;
      failure ||= cause && typeof cause === "object" && typeof cause.message === "string" ? cause : fault("Command cancelled", "ABORT_ERR"); stopping = true;
      stopPromise = new Promise(resolve => { stopResolve = resolve; });
      const returned = stopPromise, attempt = ++stopAttempt;
      if (!rootExited) treeConfirmed = false;
      clearTimeout(timer); publish("stopping");
      stopTimer = setTimeout(() => {
        for (const helper of helpers) { try { helper.kill(); } catch { /* Its absence is not evidence that the tree ended. */ } }
        unknown("stop_deadline");
      }, 1000);
      if (!child.pid) { treeConfirmed = true; void complete(); return returned; }
      if (rootExited) {
        if (treeConfirmed) void complete();
        else unknown("root_exited_without_tree_confirmation");
        return returned;
      }
      if (windows) {
        let killer;
        try { killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {windowsHide: true, stdio: "ignore"}); }
        catch { unknown("taskkill_start_failed"); return returned; }
        helpers.add(killer); let failed = false;
        killer.once("error", () => {
          failed = true;
          if (!killer.pid) helpers.delete(killer);
          try { child.kill(); } catch { /* Root-only fallback never confirms its descendants. */ }
          if (attempt === stopAttempt) unknown("taskkill_start_failed");
        });
        killer.once("close", code => {
          helpers.delete(killer);
          if (attempt !== stopAttempt || failed) return;
          if (code !== 0) {
            try { child.kill(); } catch { /* Root-only fallback cannot prove tree cleanup. */ }
            unknown("taskkill_nonzero"); return;
          }
          treeConfirmed = true; void complete();
        });
      } else {
        try { process.kill(-child.pid, "SIGKILL"); } catch (err) {
          if (err.code === "ESRCH") treeConfirmed = true;
          else { try { child.kill("SIGKILL"); } catch {} unknown("process_group_kill_failed"); return returned; }
        }
        const verifyGroup = () => {
          if (attempt !== stopAttempt) return;
          try { process.kill(-child.pid, 0); groupTimer = setTimeout(verifyGroup, 25); }
          catch (err) { if (err.code === "ESRCH") { treeConfirmed = true; void complete(); } else unknown("process_group_unconfirmed"); }
        };
        if (!treeConfirmed) verifyGroup(); else void complete();
      }
      return returned;
    };
    const aborted = () => terminate(signal.reason instanceof Error ? signal.reason : fault("Command cancelled", "ABORT_ERR"));
    const timer = setTimeout(() => terminate(fault("Command timed out", "PI_COMMAND_TIMEOUT")), timeoutMs);
    const cleanup = () => {clearTimeout(timer); clearTimeout(progressTimer); progressTimer = null; signal?.removeEventListener("abort", aborted);};
    signal?.addEventListener("abort", aborted, {once: true});
    if (signal?.aborted) aborted();
    child.on("error", err => { failure ||= err; if (!child.pid) treeConfirmed = true; });
    const drainWrites = async () => {
      let pending;
      do {
        pending = writes;
        await pending;
        // Let resumed pipes emit any chunks buffered while paused during the prior write.
        await (typeof process.nextTick === "function" ? new Promise(resolve => process.nextTick(resolve)) : Promise.resolve());
      } while (writes !== pending);
    };
    child.on("close", (code, signalName) => {
      rootExited = true; exitCode = code; stoppedBy = signalName;
      if (!stopping) treeConfirmed = true;
      void drainWrites().then(() => { writesEnded = true; void complete(); });
    });
    publish("running");
  });
}
module.exports = { createRestrictedTools, safePath, within };
