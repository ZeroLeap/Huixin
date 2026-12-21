"use strict";

const path = require("node:path").posix;
const { createHash, randomUUID } = require("node:crypto");
const { relativeProjectPath } = require("./workspace-files");

const MAX_PREVIEW = 128 * 1024;
const MAX_ROWS = 2000;

function fail(code, statusCode = 502) {
  return Object.assign(new Error(code), { statusCode, code });
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function blob(value) {
  const b = Buffer.from(value);
  return Buffer.concat([u32(b.length), b]);
}

function cursor(packet) {
  let at = 0;
  function take(n) {
    if (at + n > packet.length) throw fail("sftp_malformed_packet");
    const b = packet.subarray(at, at + n);
    at += n;
    return b;
  }
  const int = () => take(4).readUInt32BE();
  const bytes = () => take(int());
  function attrs() {
    const flags = int();
    const size = flags & 1 ? Number(take(8).readBigUInt64BE()) : null;
    const owner = flags & 2 ? take(8) : null;
    const mode = flags & 4 ? int() : null;
    if (flags & 8) take(8);
    if (flags & 0x80000000) {
      const count = int();
      for (let i = 0; i < count; i++) { bytes(); bytes(); }
    }
    return { size, mode, owner, extended: Boolean(flags & 0x80000000) };
  }
  return { take, int, bytes, attrs, hasMore: () => at < packet.length };
}

function assertRemotePath(remotePath) {
  if (typeof remotePath !== "string" || !remotePath || remotePath.includes("\0") || Buffer.byteLength(remotePath) > 4096) throw fail("invalid_remote_path", 400);
}

// A valid packet length starts with a zero byte under our 1 MiB cap.
// Inspect only the invalid header, never echo a login banner or skip ahead.
function textPrefix(header) {
  if (!header[0]) return false;
  const zero = header.indexOf(0);
  try {
    const prefix = new TextDecoder("utf8", { fatal: true }).decode(
      zero < 0 ? header : header.subarray(0, zero), { stream: true });
    return /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\t\r\n]+$/u.test(prefix);
  } catch { return false; }
}

// Each operation owns one subsystem channel. Paths travel as length-prefixed
// data; shell syntax, globs and whitespace have no special meaning.
async function sftpOperation(child, operation, remotePath, edit) {
  assertRemotePath(remotePath);
  const stream = child.stdout[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let sequence = 0;
  // Only the initial exchange can fail during SSH setup. Once VERSION was
  // accepted, old warnings on stderr cannot explain a new authentication error.
  const interrupted = () => fail(sequence ? "sftp_transfer_interrupted" : "sftp_channel_closed");
  async function fill(n) {
    while (buffer.length < n) {
      let chunk;
      try { chunk = await stream.next(); }
      catch { throw interrupted(); } // Never expose raw pipe errors through the HTTP API.
      if (chunk.done) {
        if (!sequence && n === 4 && textPrefix(buffer)) throw fail("sftp_unexpected_output");
        throw interrupted();
      }
      buffer = Buffer.concat([buffer, chunk.value]);
    }
  }
  async function packet(type, args) {
    const payload = Buffer.concat([Buffer.from([type]), ...args]);
    if (child.stdin.destroyed || child.stdin.writableEnded) throw interrupted();
    child.stdin.write(Buffer.concat([u32(payload.length), payload]));
    await fill(4);
    const n = buffer.readUInt32BE();
    if (!sequence && textPrefix(buffer.subarray(0, 4))) throw fail("sftp_unexpected_output");
    if (!n || n > 1024 * 1024) throw fail("sftp_invalid_packet_size");
    await fill(4 + n);
    const result = cursor(buffer.subarray(4, n + 4));
    buffer = buffer.subarray(n + 4);
    return { type: result.take(1)[0], data: result };
  }
  async function request(type, expectedType, args, allowEof = false) {
    const id = ++sequence;
    const response = await packet(type, [u32(id), ...args]);
    if (response.data.int() !== id) throw fail("sftp_invalid_response");
    if (response.type === 101) {
      const code = response.data.int();
      if (code === 1 && allowEof) return null;
      if (code === 0 && expectedType === 101) return response.data;
      throw fail("sftp_status_" + code, code === 2 ? 404 : code === 3 ? 403 : 502);
    }
    if (response.type !== expectedType) throw fail("sftp_invalid_response");
    return response.data;
  }
  const version = await packet(1, [u32(3)]);
  if (version.type !== 2 || version.data.int() !== 3) throw fail("sftp_version_unsupported");
  const extensions = new Map();
  while (version.data.hasMore()) extensions.set(version.data.bytes().toString(), version.data.bytes().toString());
  async function canonical(input) {
    const result = await request(16, 104, [blob(input)]);
    if (result.int() !== 1) throw fail("sftp_invalid_realpath");
    return result.bytes().toString("utf8");
  }
  async function checkAgentPath() {
    relativeProjectPath(remotePath.replace(/^\//, ""));
    const base = path.isAbsolute(remotePath) ? "/" : await canonical(".");
    const actual = await canonical(remotePath);
    if (!path.isAbsolute(base) || !path.isAbsolute(actual) || actual !== path.resolve(base, remotePath)) throw fail("ssh_edit_symlink_refused", 403);
    relativeProjectPath(actual.slice(1));
    const attrs = (await request(7, 105, [blob(remotePath)])).attrs();
    if ((attrs.mode & 0xf000) !== 0x8000) throw fail("ssh_edit_regular_file_required", 422);
    return attrs;
  }
  if (operation === "list") {
    const handle = (await request(11, 102, [blob(remotePath)])).bytes();
    const entries = [];
    let nameBytes = 0;
    let truncated = false;
    while (!truncated) {
      const result = await request(12, 104, [blob(handle)], true);
      if (!result) break;
      const count = result.int();
      if (!count) throw fail("sftp_empty_directory_packet");
      for (let i = 0; i < count; i++) {
        const nameField = result.bytes();
        result.bytes();
        const { mode, size } = result.attrs();
        if (nameField.length > 4096 || nameBytes + nameField.length + Buffer.byteLength(remotePath) > 512 * 1024) {
          truncated = true; break;
        }
        const name = nameField.toString("utf8");
        if (!name || name === "." || name === ".." || /[\/\0]/.test(name)) continue;
        if (entries.length >= MAX_ROWS) { truncated = true; break; }
        const kind = { 16384: "directory", 32768: "file", 40960: "symlink" }[mode & 0xf000] || "unknown";
        entries.push({ name, path: path.join(remotePath, name), kind, size });
        nameBytes += nameField.length + Buffer.byteLength(remotePath);
      }
    }
    await request(4, 101, [blob(handle)]);
    return { path: remotePath, entries, truncated };
  }
  async function readFile() {
    const handle = (await request(3, 102, [blob(remotePath), u32(1), u32(0)])).bytes();
    const attrs = (await request(8, 105, [blob(handle)])).attrs();
    if (attrs.mode !== null && (attrs.mode & 0xf000) !== 0x8000) throw fail("preview_regular_files_only", 422);
    const chunks = [];
    let length = 0;
    while (length <= MAX_PREVIEW) {
      const offset = Buffer.alloc(8);
      offset.writeBigUInt64BE(BigInt(length));
      const wanted = Math.min(32768, MAX_PREVIEW + 1 - length);
      const result = await request(5, 103, [blob(handle), offset, u32(wanted)], true);
      if (!result) break;
      const chunk = result.bytes();
      if (!chunk.length || chunk.length > wanted) throw fail("sftp_invalid_read");
      chunks.push(chunk);
      length += chunk.length;
    }
    await request(4, 101, [blob(handle)]);
    const all = Buffer.concat(chunks);
    const truncated = length > MAX_PREVIEW;
    const preview = all.subarray(0, MAX_PREVIEW);
    if (preview.includes(0)) throw fail("preview_requires_utf8_text", 415);
    let content;
    try { content = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(preview, { stream: truncated }); }
    catch { throw fail("preview_requires_utf8_text", 415); }
    return { path: remotePath, content, size: attrs.size, truncated,
      revision: truncated ? null : createHash("sha256").update(all).digest("hex") };
  }
  if (operation === "preview") return readFile();
  if (operation === "readForEdit") {
    await checkAgentPath();
    const preview = await readFile();
    await checkAgentPath();
    return preview;
  }
  if (operation !== "replace" || extensions.get("posix-rename@openssh.com") !== "1") throw fail("sftp_atomic_replace_unsupported", 422);
  if (typeof edit?.content !== "string" || edit.content.includes("\0") || Buffer.byteLength(edit.content) > MAX_PREVIEW ||
      !/^[0-9a-f]{64}$/.test(edit.expectedRevision || "")) throw fail("invalid_ssh_file_edit", 400);
  async function checkOriginal() {
    const attrs = await checkAgentPath();
    if ((attrs.mode & 0xf000) !== 0x8000 || (attrs.mode & 0o7000) || !attrs.owner || attrs.extended) throw fail("sftp_file_attributes_unsupported", 422);
    if ((await readFile()).revision !== edit.expectedRevision) throw fail("ssh_file_revision_conflict", 409);
    return attrs;
  }
  const attrs = await checkOriginal();
  const tmp = path.join(path.dirname(remotePath), ".mh-edit-" + randomUUID());
  const data = Buffer.from(edit.content);
  const handle = (await request(3, 102, [blob(tmp), u32(0x2a), u32(4), u32(0o600)])).bytes();
  try {
    for (let i = 0; i < data.length; i += 32768) {
      const offset = Buffer.alloc(8);
      offset.writeBigUInt64BE(BigInt(i));
      await request(6, 101, [blob(handle), offset, blob(data.subarray(i, i + 32768))]);
    }
    const staged = (await request(8, 105, [blob(handle)])).attrs();
    if (!staged.owner?.equals(attrs.owner)) await request(10, 101, [blob(handle), u32(2), attrs.owner]);
    await request(10, 101, [blob(handle), u32(4), u32(attrs.mode & 0o777)]);
    await request(4, 101, [blob(handle)]);
    const current = await checkOriginal();
    if (attrs.mode !== current.mode || !attrs.owner.equals(current.owner)) throw fail("ssh_file_attributes_changed", 409);
    edit.assertCurrent?.();
    try { await request(200, 101, [blob("posix-rename@openssh.com"), blob(tmp), blob(remotePath)]); }
    catch (e) {
      if (!/^sftp_status_\d+$/.test(e.code || "")) throw fail("ssh_file_commit_outcome_unknown_reopen_preview", 502);
      throw e;
    }
    return { path: remotePath, revision: createHash("sha256").update(data).digest("hex"), size: data.length };
  } catch (e) {
    if (e.code === "ssh_file_commit_outcome_unknown_reopen_preview") throw e;
    try { await request(13, 101, [blob(tmp)]); }
    catch { e.cleanupUnconfirmed = true; }
    throw e;
  }
}

module.exports = { sftpOperation, fail, assertRemotePath };
