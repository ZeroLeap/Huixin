"use strict";

const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const MAX_BYTES = 1024 * 1024;
const MEMORY_TTL = 10 * 60_000;
const DISK_TTL = 6 * 60 * 60_000;
const MEMORY_ENTRIES = 16;
const HEADER_BYTES = 8 + 32; // fetch time in ms + SHA-256 of source key, time and image

function profilePicture(value) {
  if (typeof value !== "string" || value.length > 1024 || /[\x00-\x20\x7f\\#]/.test(value) ||
      !/^https:\/\/(?:lh\d+|profiles)\.googleusercontent\.com(?::443)?\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port &&
        /^(?:lh\d+|profiles)\.googleusercontent\.com$/.test(url.hostname)) return url.href;
  } catch { /* Invalid profile data cannot be used as a request target. */ }
  return null;
}

function imageType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > MAX_BYTES) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("hex", 0, 8) === "89504e470d0a1a0a") return "image/png";
  const signature = bytes.toString("latin1", 0, 6);
  if (signature === "GIF87a" || signature === "GIF89a") return "image/gif";
  if (signature.startsWith("RIFF") && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

function avatarError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

async function download(httpRequest, picture, signal) {
  let response;
  try {
    response = await httpRequest({
      method: "GET", url: picture, signal, timeoutMs: 8000,
      responseType: "buffer", maxBytes: MAX_BYTES,
      headers: { Accept: "image/jpeg, image/png, image/webp, image/gif", "Accept-Encoding": "identity" },
    });
  } catch (error) {
    if (error?.code === "TIMEOUT" || error?.code === "ETIMEDOUT") {
      throw avatarError(504, "AVATAR_TIMEOUT", "获取账号头像超时");
    }
    throw avatarError(502, "AVATAR_UNAVAILABLE", "暂时无法获取账号头像");
  }
  const header = response?.headers?.["content-type"] ?? response?.headers?.["Content-Type"];
  const mime = imageType(response?.data);
  if (response?.status !== 200 || !mime || typeof header !== "string" ||
      header.split(";", 1)[0].trim().toLowerCase() !== mime) {
    throw avatarError(502, "AVATAR_INVALID", "账号头像响应无效");
  }
  return { mime, bytes: response.data };
}

function cacheKey(id, picture) {
  return createHash("sha256").update(id).update("\0").update(picture).digest("hex");
}

function digest(key, time, bytes) {
  return createHash("sha256").update(key).update(time).update(bytes).digest();
}

function createAvatarCache({ root, httpRequest, now, findAccount }) {
  const dir = path.join(root, "avatars");
  const file = key => path.join(dir, key + ".bin");
  const memory = new Map();
  const pending = new Map();
  let closed = false;
  let warned = false;

  // Disk is optional. Report a storage problem once without disclosing paths
  // or breaking account mutations when a cache file is locked.
  function diskFailure(error) {
    if (error?.code === "ENOENT" || warned) return;
    warned = true;
    process.emitWarning("账号头像磁盘缓存不可用，已跳过本次磁盘操作。", { code: "AVATAR_CACHE_IO" });
  }

  async function checkDirectory(create) {
    if (create) {
      try { await fsp.mkdir(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
    }
    const info = await fsp.lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid avatar cache directory");
  }

  async function readDisk(key) {
    await checkDirectory(false);
    const info = await fsp.lstat(file(key));
    if (!info.isFile() || info.nlink !== 1 || info.size <= HEADER_BYTES || info.size > HEADER_BYTES + MAX_BYTES) return null;
    const handle = await fsp.open(file(key), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) return null;
      const raw = Buffer.allocUnsafe(info.size);
      if ((await handle.read(raw, 0, raw.length, 0)).bytesRead !== raw.length) return null;
      const at = raw.readDoubleBE(0);
      const age = now() - at;
      if (!Number.isFinite(age) || age < 0 || age >= DISK_TTL) return null;
      const bytes = raw.subarray(HEADER_BYTES);
      const mime = imageType(bytes);
      if (!mime || !digest(key, raw.subarray(0, 8), bytes).equals(raw.subarray(8, HEADER_BYTES))) return null;
      return { at, bytes, mime };
    } finally { await handle.close(); }
  }

  async function writeDisk(key, entry, signal) {
    await checkDirectory(true);
    const tmp = file(key) + "." + randomUUID() + ".tmp";
    const time = Buffer.alloc(8);
    time.writeDoubleBE(entry.at);
    const payload = Buffer.concat([time, digest(key, time, entry.bytes), entry.bytes]);
    const handle = await fsp.open(tmp, "wx", 0o600);
    let committed = false;
    try {
      try { await handle.writeFile(payload); } finally { await handle.close(); }
      if (!signal.aborted) {
        await fsp.rename(tmp, file(key));
        committed = true;
      }
    } finally {
      if (!committed) await fsp.unlink(tmp).catch(diskFailure);
    }
  }

  async function load(key, picture, signal) {
    let entry = await readDisk(key).catch(diskFailure);
    signal.throwIfAborted();
    if (!entry) {
      const image = await download(httpRequest, picture, signal);
      signal.throwIfAborted();
      entry = { ...image, at: now() };
      await writeDisk(key, entry, signal).catch(diskFailure);
    }
    signal.throwIfAborted();
    if (memory.size >= MEMORY_ENTRIES) memory.delete(memory.keys().next().value);
    memory.set(key, { entry, until: Math.min(entry.at + DISK_TTL, now() + MEMORY_TTL) });
    return entry;
  }

  async function get(id) {
    if (closed) throw avatarError(503, "ACCOUNTS_CLOSED", "账号服务已关闭");
    const picture = profilePicture(findAccount(id).picture);
    if (!picture) throw avatarError(404, "AVATAR_NOT_FOUND", "该账号没有可用头像");
    const key = cacheKey(id, picture);
    const cached = memory.get(key);
    const time = now();
    if (cached && cached.entry.at <= time && time < cached.until) return cached.entry;
    memory.delete(key);
    let request = pending.get(key);
    if (!request) {
      const controller = new AbortController();
      const work = load(key, picture, controller.signal).finally(() => {
        if (pending.get(key)?.controller === controller) pending.delete(key);
      });
      request = { controller, work };
      pending.set(key, request);
    }
    try {
      const entry = await request.work;
      if (!request.controller.signal.aborted && profilePicture(findAccount(id).picture) === picture) return entry;
    } catch (error) {
      if (!request.controller.signal.aborted) throw error;
    }
    throw avatarError(404, "AVATAR_NOT_FOUND", "该账号头像已变更");
  }

  async function invalidate(id, oldPicture) {
    const picture = profilePicture(oldPicture);
    if (!picture) return;
    const key = cacheKey(id, picture);
    const request = pending.get(key);
    pending.delete(key);
    memory.delete(key);
    request?.controller.abort();
    if (request) await Promise.allSettled([request.work]);
    try {
      await checkDirectory(false);
      await fsp.unlink(file(key));
    } catch (error) { diskFailure(error); }
  }

  async function close() {
    closed = true;
    memory.clear();
    const outstanding = [...pending.values()];
    for (const request of outstanding) request.controller.abort();
    await Promise.allSettled(outstanding.map(request => request.work));
  }

  return { get, invalidate, close };
}

module.exports = { createAvatarCache, profilePicture };
