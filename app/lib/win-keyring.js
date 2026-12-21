"use strict";

const path = require("node:path");
const { spawn } = require("node:child_process");

const CRED_TYPE_GENERIC = 1;
const CRED_PERSIST_LOCAL_MACHINE = 2;
const CRED_MAX_BLOB_BYTES = 2560;

// Fixed PowerShell script using Win32 advapi32.dll CredReadW/CredWriteW/CredDeleteW.
// All payloads flow strictly over stdin/stdout JSON+Base64; no credential material
// ever enters argv, environment variables, temp files, or error logs.
const WIN_KEYRING_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -TypeDefinition @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public static class HuixinCredMan {",
  "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
  "  public struct CREDENTIAL {",
  "    public uint Flags;",
  "    public uint Type;",
  "    public IntPtr TargetName;",
  "    public IntPtr Comment;",
  "    public long LastWritten;",
  "    public uint CredentialBlobSize;",
  "    public IntPtr CredentialBlob;",
  "    public uint Persist;",
  "    public uint AttributeCount;",
  "    public IntPtr Attributes;",
  "    public IntPtr TargetAlias;",
  "    public IntPtr UserName;",
  "  }",
  "  [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]",
  "  public static extern bool CredRead(string target, uint type, uint flags, out IntPtr cred);",
  "  [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]",
  "  public static extern bool CredWrite(ref CREDENTIAL cred, uint flags);",
  "  [DllImport(\"advapi32.dll\", SetLastError = true, CharSet = CharSet.Unicode)]",
  "  public static extern bool CredDelete(string target, uint type, uint flags);",
  "  [DllImport(\"advapi32.dll\", SetLastError = true)]",
  "  public static extern void CredFree(IntPtr cred);",
  "  public static bool Read(string target, out string userName, out uint persist, out byte[] blob, out int err) {",
  "    userName = null; persist = 0; blob = null; err = 0;",
  "    IntPtr ptr;",
  "    if (!CredRead(target, 1, 0, out ptr)) { err = Marshal.GetLastWin32Error(); return false; }",
  "    try {",
  "      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));",
  "      userName = c.UserName != IntPtr.Zero ? Marshal.PtrToStringUni(c.UserName) : null;",
  "      persist = c.Persist;",
  "      blob = new byte[c.CredentialBlobSize];",
  "      if (c.CredentialBlobSize > 0 && c.CredentialBlob != IntPtr.Zero) {",
  "        Marshal.Copy(c.CredentialBlob, blob, 0, (int)c.CredentialBlobSize);",
  "      }",
  "      return true;",
  "    } finally { CredFree(ptr); }",
  "  }",
  "  public static bool Write(string target, string userName, uint persist, byte[] blob, out int err) {",
  "    err = 0;",
  "    IntPtr targetPtr = IntPtr.Zero, userPtr = IntPtr.Zero, blobPtr = IntPtr.Zero;",
  "    try {",
  "      targetPtr = Marshal.StringToCoTaskMemUni(target);",
  "      if (!string.IsNullOrEmpty(userName)) userPtr = Marshal.StringToCoTaskMemUni(userName);",
  "      if (blob != null && blob.Length > 0) {",
  "        blobPtr = Marshal.AllocCoTaskMem(blob.Length);",
  "        Marshal.Copy(blob, 0, blobPtr, blob.Length);",
  "      }",
  "      CREDENTIAL c = new CREDENTIAL();",
  "      c.Type = 1;",
  "      c.TargetName = targetPtr;",
  "      c.UserName = userPtr;",
  "      c.CredentialBlobSize = blob != null ? (uint)blob.Length : 0;",
  "      c.CredentialBlob = blobPtr;",
  "      c.Persist = persist > 0 ? persist : 2;",
  "      if (!CredWrite(ref c, 0)) { err = Marshal.GetLastWin32Error(); return false; }",
  "      return true;",
  "    } finally {",
  "      if (targetPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(targetPtr);",
  "      if (userPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(userPtr);",
  "      if (blobPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(blobPtr);",
  "    }",
  "  }",
  "  public static bool Delete(string target, out int err) {",
  "    err = 0;",
  "    if (!CredDelete(target, 1, 0)) { err = Marshal.GetLastWin32Error(); return false; }",
  "    return true;",
  "  }",
  "}",
  "'@",
  "$req = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "$op = [string]$req.op",
  "$target = [string]$req.target",
  "if ([string]::IsNullOrWhiteSpace($target)) { [Console]::Out.Write((@{ ok = $false; code = 'INVALID_TARGET' } | ConvertTo-Json -Compress)); exit 0 }",
  "if ($op -eq 'read') {",
  "  $u = $null; [uint32]$p = 0; $b = $null; [int]$e = 0",
  "  if ([HuixinCredMan]::Read($target, [ref]$u, [ref]$p, [ref]$b, [ref]$e)) {",
  "    $b64 = if ($b -and $b.Length -gt 0) { [Convert]::ToBase64String($b) } else { '' }",
  "    [Console]::Out.Write((@{ ok = $true; found = $true; target = $target; userName = $u; persist = [int]$p; blobBase64 = $b64 } | ConvertTo-Json -Compress))",
  "  } elseif ($e -eq 1168) {",
  "    [Console]::Out.Write((@{ ok = $true; found = $false; target = $target } | ConvertTo-Json -Compress))",
  "  } else {",
  "    [Console]::Out.Write((@{ ok = $false; code = 'CRED_READ_FAILED'; win32Error = $e } | ConvertTo-Json -Compress))",
  "  }",
  "} elseif ($op -eq 'write') {",
  "  $raw = if ($req.blobBase64) { [Convert]::FromBase64String([string]$req.blobBase64) } else { [byte[]]@() }",
  "  $u = if ($req.userName) { [string]$req.userName } else { '' }",
  "  [uint32]$p = if ($req.persist) { [uint32]$req.persist } else { 2 }",
  "  [int]$e = 0",
  "  if ([HuixinCredMan]::Write($target, $u, $p, $raw, [ref]$e)) {",
  "    [Console]::Out.Write((@{ ok = $true; target = $target } | ConvertTo-Json -Compress))",
  "  } else {",
  "    [Console]::Out.Write((@{ ok = $false; code = 'CRED_WRITE_FAILED'; win32Error = $e } | ConvertTo-Json -Compress))",
  "  }",
  "} elseif ($op -eq 'delete') {",
  "  [int]$e = 0",
  "  if ([HuixinCredMan]::Delete($target, [ref]$e)) {",
  "    [Console]::Out.Write((@{ ok = $true; deleted = $true; target = $target } | ConvertTo-Json -Compress))",
  "  } elseif ($e -eq 1168) {",
  "    [Console]::Out.Write((@{ ok = $true; deleted = $false; target = $target } | ConvertTo-Json -Compress))",
  "  } else {",
  "    [Console]::Out.Write((@{ ok = $false; code = 'CRED_DELETE_FAILED'; win32Error = $e } | ConvertTo-Json -Compress))",
  "  }",
  "} else {",
  "  [Console]::Out.Write((@{ ok = $false; code = 'INVALID_OP' } | ConvertTo-Json -Compress))",
  "}",
].join("\n");

function runKeyringOp(payload, options = {}) {
  const platform = options.platform || process.platform;
  if (platform !== "win32") {
    return Promise.resolve({ ok: false, code: "PLATFORM_UNSUPPORTED" });
  }
  const spawnImpl = options.spawn || spawn;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
  return new Promise((resolve) => {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(WIN_KEYRING_SCRIPT, "utf16le").toString("base64")];
    let child;
    let finished = false;
    let stdout = "";
    let timer = null;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawnImpl(executable, args, {
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          TEMP: process.env.TEMP || systemRoot,
          TMP: process.env.TMP || systemRoot,
          USERPROFILE: process.env.USERPROFILE || "",
          APPDATA: process.env.APPDATA || "",
          LOCALAPPDATA: process.env.LOCALAPPDATA || "",
          PATH: path.join(systemRoot, "System32") + ";" + path.dirname(executable),
        },
      });
    } catch (_) {
      finish({ ok: false, code: "KEYRING_PROCESS_FAILED" });
      return;
    }
    timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish({ ok: false, code: "KEYRING_TIMEOUT" });
    }, timeoutMs);
    child.on("error", () => finish({ ok: false, code: "KEYRING_PROCESS_FAILED" }));
    child.stdin.on("error", () => finish({ ok: false, code: "KEYRING_IO_FAILED" }));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (stdout.length > 262144) {
        try { child.kill(); } catch (_) {}
        finish({ ok: false, code: "KEYRING_OUTPUT_TOO_LARGE" });
      }
    });
    child.stderr.resume();
    child.on("close", () => {
      try {
        const trimmed = stdout.trim();
        const parsed = trimmed ? JSON.parse(trimmed) : null;
        if (parsed && typeof parsed === "object") finish(parsed);
        else finish({ ok: false, code: "KEYRING_INVALID_OUTPUT" });
      } catch (_) {
        finish({ ok: false, code: "KEYRING_INVALID_OUTPUT" });
      }
    });
    try {
      child.stdin.end(JSON.stringify(payload));
    } catch (_) {
      try { child.kill(); } catch (_) {}
      finish({ ok: false, code: "KEYRING_IO_FAILED" });
    }
  });
}

async function readGenericCredential(targetName, options = {}) {
  const target = String(targetName || "").trim();
  if (!target) return { ok: false, found: false, code: "INVALID_TARGET" };
  return runKeyringOp({ op: "read", target }, options);
}

async function writeGenericCredential({ targetName, userName, persist, blobBase64 }, options = {}) {
  const target = String(targetName || "").trim();
  if (!target) return { ok: false, code: "INVALID_TARGET" };
  const raw = Buffer.from(String(blobBase64 || ""), "base64");
  if (raw.length > CRED_MAX_BLOB_BYTES) {
    return { ok: false, code: "CRED_BLOB_TOO_LARGE", bytes: raw.length, limit: CRED_MAX_BLOB_BYTES };
  }
  return runKeyringOp({
    op: "write",
    target,
    userName: userName ? String(userName) : "",
    persist: Number.isInteger(persist) && persist > 0 ? persist : CRED_PERSIST_LOCAL_MACHINE,
    blobBase64: raw.toString("base64"),
  }, options);
}

async function deleteGenericCredential(targetName, options = {}) {
  const target = String(targetName || "").trim();
  if (!target) return { ok: false, code: "INVALID_TARGET" };
  return runKeyringOp({ op: "delete", target }, options);
}

function decodeCredentialBlobText(blobBase64) {
  if (typeof blobBase64 !== "string" || !blobBase64) {
    return { encoding: null, text: null, json: null };
  }
  const buf = Buffer.from(blobBase64, "base64");
  if (!buf.length) return { encoding: null, text: null, json: null };
  const tryParse = (str, encoding) => {
    const trimmed = str.replace(/^\uFEFF/, "").replace(/\0+$/, "").trim();
    if (!trimmed) return null;
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object") return { encoding, text: trimmed, json: parsed };
      } catch (_) {}
    }
    return null;
  };
  const utf8Str = buf.toString("utf8");
  const utf8Parsed = tryParse(utf8Str, "utf8");
  if (utf8Parsed) return utf8Parsed;
  if (buf.length >= 4 && buf.length % 2 === 0) {
    const utf16Str = buf.toString("utf16le");
    const utf16Parsed = tryParse(utf16Str, "utf16le");
    if (utf16Parsed) return utf16Parsed;
  }
  // Check raw UTF-8 text without JSON (e.g. go-keyring-base64:...)
  if (!buf.includes(0)) return { encoding: "utf8", text: utf8Str, json: null };
  return { encoding: null, text: null, json: null };
}

function encodeCredentialBlobText(text, encoding = "utf8") {
  const enc = encoding === "utf16le" ? "utf16le" : "utf8";
  return Buffer.from(String(text || ""), enc).toString("base64");
}

function extractRefreshTokenFromObject(value, depth = 0) {
  if (value == null || depth > 5) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^1\/\/[A-Za-z0-9._-]{16,}$/.test(trimmed)) return trimmed;
    return null;
  }
  if (typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = extractRefreshTokenFromObject(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of ["refresh_token", "refreshToken", "rt"]) {
    if (typeof value[key] === "string" && value[key].trim().length >= 16) {
      return value[key].trim();
    }
  }
  for (const nestedKey of ["oauth_token_info", "oauth_token", "oauthToken", "token", "tokens", "credentials", "oauth"]) {
    if (value[nestedKey] && typeof value[nestedKey] === "object") {
      const hit = extractRefreshTokenFromObject(value[nestedKey], depth + 1);
      if (hit) return hit;
    }
  }
  for (const v of Object.values(value)) {
    const hit = extractRefreshTokenFromObject(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function patchExpiryField(target, key, expiryMs) {
  const existing = target[key];
  const sec = Math.floor(expiryMs / 1000);
  const iso = new Date(expiryMs).toISOString();
  if (typeof existing === "string") {
    if (/^\d+$/.test(existing.trim())) {
      target[key] = existing.trim().length >= 12 ? String(expiryMs) : String(sec);
    } else {
      target[key] = iso;
    }
    return;
  }
  if (typeof existing === "number") {
    target[key] = existing > 1e11 ? expiryMs : sec;
    return;
  }
  if (key === "expiry" || key === "expires_at" || key === "expiresAt") target[key] = iso;
  else if (key === "expiry_date" || key === "expiryDate") target[key] = expiryMs;
  else target[key] = sec;
}

// Preserves the exact runtime schema of agy's keyring JSON entry while updating
// only OAuth token + account identity fields. Returns null if no token block was found.
function patchCredentialJsonWithToken(templateJson, tokenPayload) {
  if (!templateJson || typeof templateJson !== "object" || Array.isArray(templateJson)) return null;
  const clone = JSON.parse(JSON.stringify(templateJson));
  const accessToken = tokenPayload.accessToken || "";
  const refreshToken = tokenPayload.refreshToken || "";
  const tokenType = tokenPayload.tokenType || "Bearer";
  const expiryMs = Number.isFinite(tokenPayload.expiryMs) ? tokenPayload.expiryMs : (Date.now() + 3500 * 1000);
  const idToken = tokenPayload.idToken || null;
  const email = tokenPayload.email || null;
  const name = tokenPayload.name || null;
  let patchedToken = false;

  const visit = (obj, depth) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || depth > 5) return;
    const keys = Object.keys(obj);
    const hasAccessKey = keys.some(k => /^(?:access_token|accessToken)$/.test(k));
    const hasRefreshKey = keys.some(k => /^(?:refresh_token|refreshToken)$/.test(k));
    if (hasAccessKey || hasRefreshKey) {
      patchedToken = true;
      for (const k of keys) {
        if ((k === "access_token" || k === "accessToken") && accessToken) obj[k] = accessToken;
        else if ((k === "refresh_token" || k === "refreshToken") && refreshToken) obj[k] = refreshToken;
        else if (k === "token_type" || k === "tokenType") obj[k] = tokenType;
        else if ((k === "id_token" || k === "idToken") && idToken) obj[k] = idToken;
        else if (/^(?:expiry|expiry_date|expiryDate|expires_at|expiresAt|expiry_timestamp|expiryTimestamp)$/.test(k)) {
          patchExpiryField(obj, k, expiryMs);
        } else if (k === "expires_in" || k === "expiresIn") {
          obj[k] = Math.max(60, Math.floor((expiryMs - Date.now()) / 1000));
        }
      }
      if (!hasRefreshKey && refreshToken) {
        obj[keys.includes("accessToken") ? "refreshToken" : "refresh_token"] = refreshToken;
      }
    }
    if (email && Object.prototype.hasOwnProperty.call(obj, "email") && typeof obj.email === "string") {
      obj.email = email;
    }
    if (name && Object.prototype.hasOwnProperty.call(obj, "name") && typeof obj.name === "string" && obj.email === email) {
      obj.name = name;
    }
    for (const v of Object.values(obj)) {
      if (v && typeof v === "object") visit(v, depth + 1);
    }
  };

  visit(clone, 0);
  if (!patchedToken) return null;
  return clone;
}

module.exports = {
  CRED_TYPE_GENERIC,
  CRED_PERSIST_LOCAL_MACHINE,
  CRED_MAX_BLOB_BYTES,
  readGenericCredential,
  writeGenericCredential,
  deleteGenericCredential,
  decodeCredentialBlobText,
  encodeCredentialBlobText,
  extractRefreshTokenFromObject,
  patchCredentialJsonWithToken,
};
