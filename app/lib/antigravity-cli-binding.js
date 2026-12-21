"use strict";

const { stripVTControlCharacters } = require("node:util");

// Only agy may create an authentication profile. The OS entries are opaque:
// neither their format nor OAuth client compatibility is a public CLI contract.
const KEYRING_TARGETS = Object.freeze(["gemini:antigravity-unified", "gemini:antigravity"]);

function failure(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

function bindingRequired() {
  return failure(409, "CLI_BINDING_REQUIRED", "该账号需要本机 CLI 绑定，请点击「CLI 登录并收录」。");
}

function parseAgyLoginStatus(text) {
  const lines = stripVTControlCharacters(String(text || "")).split(/[\r\n]+/).map(s => s.trim());
  // An email in an error message, even alongside a positive line, is not a login.
  // Use fixed diagnostic text: stderr may contain a URL, secret or repeated stdout.
  const negative = lines.some(s => /\b(?:expired|revoked|unauthenticated|invalid|not\s+(?:signed|logged|authenticated)|logged\s+out|signed\s+out)\b/i
    .test(s.split(/\s+/).filter(word => !word.includes("@")).join(" ")));
  const emails = new Set();
  for (const line of lines) {
    const m = /^(?:[✓✔]\s*)?(?:signed|logged)\s+in\s+as:?\s+([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})(?=[\s(,]|\.?$)/i.exec(line);
    if (m && m[1].length <= 160) emails.add(m[1].toLowerCase());
  }
  if (!negative && emails.size === 1) return { signedIn: true, email: [...emails][0], detail: "CLI 已登录" };
  const expired = lines.some(s => /\b(?:expired|revoked)\b/i.test(s));
  return { signedIn: false, email: null, detail: expired ? "CLI 登录已过期或被撤销，请重新登录。" : "未确认本机 CLI 登录。" };
}

function createCliBinding({ keyring, runAgy }) {
  async function detect(signal) {
    try {
      const res = await runAgy(["login", "--status"], 10000, signal);
      if (res?.exitCode || res?.code) return parseAgyLoginStatus("");
      return parseAgyLoginStatus([res?.stdout, res?.stderr].join("\n"));
    } catch (err) {
      const raw = [err?.stdout, err?.stderr, err?.message].join("\n");
      // agy login --status documents exit 1 for a signed-out account.
      if (err?.code === 1 || /expired|revoked|not signed|logged out/i.test(raw)) {
        return parseAgyLoginStatus("not signed in\n" + raw);
      }
      return { signedIn: false, email: null, unavailable: true, detail: "暂时无法检查本机 CLI 登录状态。" };
    }
  }

  async function read(targetName) {
    let res;
    try { res = await keyring.readGenericCredential(targetName); }
    catch { throw failure(502, "KEYRING_READ_FAILED", "无法读取本机 CLI 凭据。"); }
    if (!res?.ok || (res.target && res.target !== targetName) ||
        (res.found !== false && !(res.found && res.blobBase64))) {
      throw failure(502, "KEYRING_READ_FAILED", "无法核实本机 CLI 凭据。");
    }
    return res.found ? {
      targetName, userName: res.userName || "", persist: res.persist || 2, blobBase64: res.blobBase64,
    } : null;
  }

  async function readAll() {
    return Promise.all(KEYRING_TARGETS.map(read));
  }

  function same(a, b) {
    return a?.blobBase64 === b?.blobBase64 && a?.userName === b?.userName && a?.persist === b?.persist;
  }

  async function restore(before) {
    const results = await Promise.allSettled(before.map(async (entry, i) => {
      const name = KEYRING_TARGETS[i];
      if (same(await read(name), entry)) return true;
      // A failed login can also create a second (newer) Windows profile.
      const res = entry ? await keyring.writeGenericCredential(entry) : await keyring.deleteGenericCredential(name);
      return res?.ok && same(await read(name), entry);
    }));
    if (results.some(r => r.status !== "fulfilled" || !r.value)) {
      throw failure(502, "CLI_ROLLBACK_FAILED", "无法确认原 CLI 凭据已恢复，请先检查本机登录状态。");
    }
  }

  async function login(signal) {
    try {
      const result = await runAgy(["login"], 150000, signal);
      if (result?.exitCode || result?.code) throw new Error();
    } catch (err) {
      if (signal?.aborted) throw failure(409, "CLI_LOGIN_CANCELLED", "已取消 CLI 登录。");
      if (err?.code === "NOT_INSTALLED" || err?.code === "ENOENT") {
        throw failure(503, "NOT_INSTALLED", "未检测到 Antigravity CLI。");
      }
      if (err?.killed || err?.code === "ETIMEDOUT") {
        throw failure(504, "CLI_LOGIN_TIMEOUT", "CLI 登录超时，请重新发起登录。");
      }
      throw failure(502, "CLI_LOGIN_FAILED", "CLI 登录未完成，请重试或在终端运行 agy login。");
    }
  }

  async function install(entry) {
    if (!KEYRING_TARGETS.includes(entry?.targetName) || !entry.blobBase64) throw bindingRequired();
    const { targetName, userName, persist, blobBase64 } = entry;
    try {
      const result = await keyring.writeGenericCredential({ targetName, userName, persist, blobBase64 });
      if (result?.ok) return;
    } catch { /* Replace provider-specific diagnostics with a public error. */ }
    throw failure(502, "KEYRING_WRITE_FAILED", "写入本机 CLI 凭据失败。");
  }

  return { detect, readAll, restore, login, install, same };
}

module.exports = { KEYRING_TARGETS, parseAgyLoginStatus, createCliBinding, bindingRequired };
