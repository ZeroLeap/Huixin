"use strict";

const { execFile } = require("node:child_process");

const SECURITY_BIN = "/usr/bin/security";
const DEFAULT_ACCOUNT = "Huixin";
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_SECRET_BYTES = 16384;
const ERR_SEC_ITEM_NOT_FOUND = 44;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function validateTextField(value, maxLen) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f\x7f]/.test(trimmed)) return "";
  return trimmed;
}

function isKeychainNotFoundError(err, stderr = "") {
  if (err && (err.code === ERR_SEC_ITEM_NOT_FOUND || err.status === ERR_SEC_ITEM_NOT_FOUND)) {
    return true;
  }
  const combined = `${stderr || ""} ${err?.stderr || ""} ${err?.message || ""}`;
  return /errSecItemNotFound|could not be found in the keychain|The specified item could not be found/i.test(combined);
}

// /usr/bin/security `find-generic-password -w` prints raw UTF-8 when all bytes
// are printable ASCII (0x20..0x7E) and prints lowercase hex when the stored blob
// contains any byte outside printable ASCII (e.g. non-ASCII UTF-8 or newlines).
// Handle explicit `0x` hex prefixes as well as raw lowercase hex blobs without
// corrupting printable ASCII secrets that happen to look like hex (e.g. hex keys).
function decodeSecurityPasswordOutput(stdout) {
  const raw = String(stdout ?? "").replace(/\r?\n$/, "");
  if (!raw) return "";

  if (/^0x(?:[0-9a-fA-F]{2})+$/.test(raw)) {
    return Buffer.from(raw.slice(2), "hex").toString("utf8");
  }

  if (/^(?:[0-9a-f]{2})+$/.test(raw)) {
    const buf = Buffer.from(raw, "hex");
    let hasNonPrintableAscii = false;
    let hasNul = false;
    for (let i = 0; i < buf.length; i += 1) {
      const b = buf[i];
      if (b === 0) {
        hasNul = true;
        break;
      }
      if (b < 0x20 || b >= 0x7f) {
        hasNonPrintableAscii = true;
      }
    }
    if (hasNonPrintableAscii && !hasNul) {
      try {
        return utf8Decoder.decode(buf);
      } catch (_) {
        // Not valid UTF-8 -> treat original ASCII hex string as literal.
      }
    }
  }

  return raw;
}

function hasNonPrintableAscii(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] < 0x20 || buf[i] >= 0x7f) return true;
  }
  return false;
}

function runSecurity(args, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== "darwin") {
    return Promise.resolve({ ok: false, code: "PLATFORM_UNSUPPORTED" });
  }
  const runner = options.execFile || execFile;
  const timeout = Number.isFinite(options.timeoutMs) ? Math.max(100, options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    try {
      runner(SECURITY_BIN, args, {
        encoding: "utf8",
        timeout,
        maxBuffer: MAX_OUTPUT_BYTES,
      }, (err, stdout, stderr) => {
        const out = typeof stdout === "string" ? stdout : Buffer.isBuffer(stdout) ? stdout.toString("utf8") : "";
        const errText = typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
        if (err) {
          if (isKeychainNotFoundError(err, errText)) {
            resolve({ ok: true, notFound: true, stdout: "" });
            return;
          }
          const code = err.killed || err.code === "ETIMEDOUT"
            ? "KEYCHAIN_TIMEOUT"
            : err.code === "ENOENT"
              ? "KEYCHAIN_UNAVAILABLE"
              : "KEYCHAIN_COMMAND_FAILED";
          resolve({ ok: false, code });
          return;
        }
        resolve({ ok: true, notFound: false, stdout: out });
      });
    } catch (_) {
      resolve({ ok: false, code: "KEYCHAIN_PROCESS_FAILED" });
    }
  });
}

async function setGenericPassword({ service, account, password, label } = {}, options = {}) {
  const svc = validateTextField(service, 512);
  const acct = validateTextField(account ?? DEFAULT_ACCOUNT, 256);
  if (!svc) return { ok: false, code: "INVALID_SERVICE" };
  if (!acct) return { ok: false, code: "INVALID_ACCOUNT" };
  if (typeof password !== "string") return { ok: false, code: "INVALID_PASSWORD" };
  const buf = Buffer.from(password, "utf8");
  if (buf.length > MAX_SECRET_BYTES) {
    return { ok: false, code: "SECRET_TOO_LARGE", bytes: buf.length, limit: MAX_SECRET_BYTES };
  }
  const args = ["add-generic-password", "-U", "-s", svc, "-a", acct];
  const cleanLabel = label ? validateTextField(label, 256) : "";
  if (cleanLabel) args.push("-l", cleanLabel);
  if (hasNonPrintableAscii(buf)) {
    args.push("-X", buf.toString("hex"));
  } else {
    args.push("-w", password);
  }
  const res = await runSecurity(args, options);
  if (!res.ok) return { ok: false, code: res.code };
  return { ok: true, service: svc, account: acct };
}

async function getGenericPassword({ service, account } = {}, options = {}) {
  const svc = validateTextField(service, 512);
  if (!svc) return { ok: false, found: false, code: "INVALID_SERVICE" };
  const args = ["find-generic-password", "-s", svc];
  let acct = null;
  if (account !== undefined && account !== null && account !== "") {
    acct = validateTextField(account, 256);
    if (!acct) return { ok: false, found: false, code: "INVALID_ACCOUNT" };
    args.push("-a", acct);
  }
  args.push("-w");
  const res = await runSecurity(args, options);
  if (!res.ok) return { ok: false, found: false, code: res.code };
  if (res.notFound) return { ok: true, found: false, service: svc, ...(acct ? { account: acct } : {}) };
  const password = decodeSecurityPasswordOutput(res.stdout);
  return { ok: true, found: true, password, service: svc, ...(acct ? { account: acct } : {}) };
}

async function deleteGenericPassword({ service, account } = {}, options = {}) {
  const svc = validateTextField(service, 512);
  if (!svc) return { ok: false, deleted: false, code: "INVALID_SERVICE" };
  const args = ["delete-generic-password", "-s", svc];
  let acct = null;
  if (account !== undefined && account !== null && account !== "") {
    acct = validateTextField(account, 256);
    if (!acct) return { ok: false, deleted: false, code: "INVALID_ACCOUNT" };
    args.push("-a", acct);
  }
  const res = await runSecurity(args, options);
  if (!res.ok) return { ok: false, deleted: false, code: res.code };
  return { ok: true, deleted: !res.notFound, service: svc, ...(acct ? { account: acct } : {}) };
}

// Drop-in generic credential adapter matching win-keyring.js so voice-asr.js
// and other cross-platform callers persist secrets seamlessly on macOS.
async function readGenericCredential(targetName, options = {}) {
  const target = validateTextField(targetName, 512);
  if (!target) return { ok: false, found: false, code: "INVALID_TARGET" };
  const res = await getGenericPassword({ service: target, account: options.account }, options);
  if (!res.ok) return { ok: false, found: false, code: res.code };
  if (!res.found) return { ok: true, found: false, target };
  return { ok: true, found: true, target, blobBase64: res.password };
}

async function writeGenericCredential({ targetName, userName, blobBase64 } = {}, options = {}) {
  const target = validateTextField(targetName, 512);
  if (!target) return { ok: false, code: "INVALID_TARGET" };
  const raw = Buffer.from(String(blobBase64 || ""), "base64");
  if (raw.length > MAX_SECRET_BYTES) {
    return { ok: false, code: "CRED_BLOB_TOO_LARGE", bytes: raw.length, limit: MAX_SECRET_BYTES };
  }
  const account = validateTextField(userName || DEFAULT_ACCOUNT, 256) || DEFAULT_ACCOUNT;
  const res = await setGenericPassword({
    service: target,
    account,
    password: raw.toString("base64"),
  }, options);
  if (!res.ok) return { ok: false, code: res.code };
  return { ok: true, target };
}

async function deleteGenericCredential(targetName, options = {}) {
  const target = validateTextField(targetName, 512);
  if (!target) return { ok: false, deleted: false, code: "INVALID_TARGET" };
  const res = await deleteGenericPassword({ service: target, account: options.account }, options);
  if (!res.ok) return { ok: false, deleted: false, code: res.code };
  return { ok: true, deleted: res.deleted, target };
}

module.exports = {
  SECURITY_BIN,
  DEFAULT_ACCOUNT,
  MAX_SECRET_BYTES,
  ERR_SEC_ITEM_NOT_FOUND,
  isKeychainNotFoundError,
  decodeSecurityPasswordOutput,
  setGenericPassword,
  getGenericPassword,
  deleteGenericPassword,
  readGenericCredential,
  writeGenericCredential,
  deleteGenericCredential,
};
