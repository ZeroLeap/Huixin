"use strict";

// Skill 库与 MCP 接入：扫描本机各 CLI 的 skill 目录与 MCP 配置。
// 只识别与导入，不修改各 CLI 自己的配置；删除 skill 仅限受支持的 skill 根目录。

const fs = require("fs");
const os = require("os");
const path = require("path");
const childProcess = require("child_process");
const { randomUUID } = require("crypto");
const library = require("./library-sources");
const { BROWSER_NAME, BROWSER_ALIAS, BROWSER_LABEL, isBrowserName, nativeServerLabel } = require("./browser-identity");
const { redactString } = require("../../probes/lib/redact");
const { atomicJson } = require("./store-persistence");

function secretLike(value) {
  return typeof value === "string" && (redactString(value) !== value ||
    /\b(?:gh[pousr]_|github_pat_|xox[baprs]-|ya29\.|sk-)[\w.-]{8,}/.test(value) ||
    /(?:token|secret|password|authorization|api[_-]?key)["']?\s*[:=]\s*\S/i.test(value));
}

function references(value, header) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 64) throw httpError(400, "环境变量引用必须是对象");
  const seen = new Set();
  for (const [key, ref] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (!(header ? /^[A-Za-z0-9!#$%&'*+.^_\x60|~-]+$/ : /^[A-Za-z_][A-Za-z0-9_]*$/).test(key) ||
        key.length > 160 || typeof ref !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,159}$/.test(ref) ||
        secretLike(ref) || secretLike(key) || ["__proto__", "constructor", "prototype"].includes(lower) ||
        header && /^(?:host|connection|transfer-encoding|content-length|upgrade|trailer|te|proxy-.*|mcp-.*|accept|content-type|origin|expect)$/i.test(key)) {
      throw httpError(400, "环境变量引用名称或请求头无效");
    }
    const canonical = header || process.platform === "win32" ? lower : key;
    if (seen.has(canonical)) throw httpError(400, "重复的环境变量或请求头");
    seen.add(canonical);
  }
  return { ...value };
}

function safeKeyList(list, header) {
  if (!Array.isArray(list)) return undefined;
  const out = [];
  const seen = new Set();
  for (const key of list.slice(0, 64)) {
    if (typeof key !== "string" || key.length > 160) continue;
    const valid = header ? /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key) : /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
    if (!valid || secretLike(key) || ["__proto__", "constructor", "prototype"].includes(key.toLowerCase())) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out.length ? out : undefined;
}

function privateMcpValue(value) {
  return secretLike(value) || typeof value === "string" && (
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:^|[\s"'])Basic\s+[a-z0-9+/]{8,}={0,2}\b/i.test(value) ||
    /(?:^|\s)--?(?:auth|bearer|token|secret|password|passwd|passphrase|api[-_]?key|access[-_]?key|private[-_]?key|credential)\s+\S/i.test(value) ||
    /(?:private[_-]?key|access[_-]?key|credential|auth|passphrase)["']?\s*[:=]\s*\S/i.test(value));
}

function publicMcp(server) {
  const publicKeys = ["name", "originalName", "displayName", "description", "source", "sourceLabel", "key", "transport", "runtimeVersion", "runtimeBlocked", "command", "args", "url", "envRefs", "headerRefs", "detectedEnvKeys", "detectedHeaderKeys", "nativeManaged", "sourceDisabled", "configurable", "builtin", "manual", "id", "enabled", "available", "conflict", "activeConflict", "comparison", "sources", "fingerprint", "reason", "managed", "imported", "importedAt"];
  const out = Object.fromEntries(publicKeys.filter(key => Object.prototype.hasOwnProperty.call(server, key)).map(key => [key, server[key]]));
  let blocked = !!server.runtimeBlocked;
  if (!server.builtin && (library.isReservedMcp(server.name) || library.isReservedMcp(server.originalName))) {
    blocked = true;
    out.available = false;
    out.reason = "此名称由彗心会话工具保留";
  }
  out.command = server.command != null && (typeof server.command !== "string" || privateMcpValue(server.command)) ? "[REDACTED]" : server.command;
  if (out.command !== server.command) blocked = true;
  if (out.command != null && (!out.command.trim() || /[\0\r\n]/.test(out.command))) blocked = true;
  if (Object.hasOwn(out, "description") && (typeof out.description !== "string" || privateMcpValue(out.description))) {
    delete out.description;
    blocked = true;
  }
  let redactNext = false;
  if (server.args != null && !Array.isArray(server.args)) blocked = true;
  out.args = (Array.isArray(server.args) ? server.args : []).map((arg) => {
    if (typeof arg !== "string" || redactNext) { redactNext = false; blocked = true; return "[REDACTED]"; }
    const value = privateMcpValue(arg) || /[\0\r\n]/.test(arg) ? "[REDACTED]" : arg;
    if (value !== arg) blocked = true;
    if (/^--?.*(?:token|secret|password|passwd|passphrase|cookie|authorization|api[-_]?key|access[-_]?key|private[-_]?key|credential)/i.test(arg)
        || /^--?(?:auth|key|headers?|http-headers?|bearer)(?:[=\s]|$)/i.test(arg) || /^-H/.test(arg)) {
      blocked = true;
      redactNext = !arg.includes("=");
      return "[REDACTED]";
    }
    return value;
  });
  if (server.url != null) {
    try {
      if (typeof server.url !== "string" || /[\0\r\n]/.test(server.url)) throw new Error("invalid URL");
      const url = new URL(server.url);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("unsupported URL");
      if (url.username || url.password || url.search || url.hash) { blocked = true; url.username = ""; url.password = ""; url.search = ""; url.hash = ""; }
      out.url = privateMcpValue(decodeURIComponent(url.href)) ? "[REDACTED]" : url.href;
      if (out.url === "[REDACTED]") blocked = true;
    } catch (_) { out.url = "[invalid URL]"; blocked = true; }
  }
  for (const key of ["env", "headers", "http_headers", "bearer_token", "apiKey"]) {
    if (Object.hasOwn(server, key)) blocked = true;
  }
  for (const key of ["envRefs", "headerRefs"]) {
    if (!Object.hasOwn(server, key)) continue;
    try { out[key] = references(server[key], key === "headerRefs"); }
    catch { delete out[key]; blocked = true; }
  }
  if (String(server.source).includes("-project") && (Object.keys(out.envRefs || {}).length || Object.keys(out.headerRefs || {}).length)) {
    blocked = true;
    delete out.envRefs;
    delete out.headerRefs;
  }
  if (Object.hasOwn(out, "detectedEnvKeys")) {
    const clean = safeKeyList(out.detectedEnvKeys, false);
    if (clean) out.detectedEnvKeys = clean; else delete out.detectedEnvKeys;
  }
  if (Object.hasOwn(out, "detectedHeaderKeys")) {
    const clean = safeKeyList(out.detectedHeaderKeys, true);
    if (clean) out.detectedHeaderKeys = clean; else delete out.detectedHeaderKeys;
  }
  if (out.url && Object.keys(out.headerRefs || {}).length && !require("./integration-runtime").canSendMcpHeaders(out.url)) blocked = true;
  out.runtimeBlocked = blocked;
  out.configurable = !out.builtin && (blocked || out.source !== "mh");
  return out;
}

const SKILL_ROOTS = [
  { source: "claude", label: "Claude", dir: () => path.join(os.homedir(), ".claude", "skills") },
  { source: "codex", label: "Codex", dir: () => path.join(os.homedir(), ".codex", "skills") },
  { source: "grok", label: "Grok", dir: () => path.join(os.homedir(), ".grok", "skills") },
  { source: "agents", label: "共享 .agents", dir: () => path.join(os.homedir(), ".agents", "skills") },
];

const MCP_SOURCES = [
  { source: "claude", label: "Claude", kind: "json", file: () => path.join(os.homedir(), ".claude.json") },
  { source: "codex", label: "Codex", kind: "toml", file: () => path.join(os.homedir(), ".codex", "config.toml") },
  { source: "grok", label: "Grok", kind: "json", file: () => path.join(os.homedir(), ".grok", "config.json") },
];

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/* ---------------- Skill 扫描 ---------------- */

function skillMetadata(text) {
  const excerpt = text.slice(0, 4096);
  const fm = excerpt.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  const scope = fm ? fm[1] : excerpt;
  const name = (scope.match(/^name:\s*(.+)$/m) || [])[1];
  const desc = (scope.match(/^description:\s*(.+)$/m) || [])[1];
  return { name: name && name.trim(), description: desc && desc.trim() };
}

function scanSkills(importedSkills, roots = SKILL_ROOTS) {
  const importedPaths = new Set((importedSkills || []).map(s => path.resolve(String(s.path || ""))));
  const fingerprints = new Set();
  for (const skill of importedSkills || []) {
    try { fingerprints.add(library.fingerprintSkill(skill.path, roots).fingerprint); } catch (_) { /* unavailable registry entries cannot prove duplicates */ }
  }
  const scanned = library.scanSkillSources(roots);
  const skills = scanned.items.map(item => ({ ...item, ...item.sources[0], name: item.originalName,
    dirName: path.basename(item.path), imported: importedPaths.has(path.resolve(item.path)),
    duplicate: !importedPaths.has(path.resolve(item.path)) && item.available && fingerprints.has(item.fingerprint) }));
  skills.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return {
    scannedAt: new Date().toISOString(),
    roots: scanned.statuses,
    partial: scanned.partial,
    skills,
  };
}

function safeSkillDir(target, roots = SKILL_ROOTS) {
  const resolved = path.resolve(String(target || ""));
  for (const root of roots) {
    const rootDir = path.resolve(root.dir());
    // 仅允许删除 skill 根目录的直接子目录
    if (path.dirname(resolved) === rootDir && resolved !== rootDir) {
      try {
        const real = fs.realpathSync(resolved);
        if (!roots.some(allowed => library.within(library.location(allowed, "dir"), real))) return { ok: false };
      } catch (err) { if (err.code !== "ENOENT") return { ok: false }; }
      return { ok: true, resolved, root: root.source };
    }
  }
  return { ok: false };
}

function deleteSkill(targetPath, roots = SKILL_ROOTS) {
  const check = safeSkillDir(targetPath, roots);
  if (!check.ok) throw httpError(400, "路径不在受支持的 skill 目录内，已拒绝删除");
  if (!fs.existsSync(check.resolved)) throw httpError(404, "目录不存在或已被删除");
  fs.rmSync(check.resolved, { recursive: true, force: true });
  return { ok: true, removed: check.resolved };
}

/* ---------------- MCP 识别 ---------------- */

function parseJsonMcp(text, source = {}) {
  try {
    const obj = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    if (source.schema !== "opencode" && obj.mcpServers != null && obj.mcp_servers != null) return null;
    const table = source.schema === "opencode" ? obj.mcp : (obj.mcpServers ?? obj.mcp_servers);
    if (table == null) return [];
    if (typeof table !== "object" || Array.isArray(table)) return null;
    const allowedGenericKeys = new Set(["command", "args", "url", "serverUrl", "type", "transport", "disabled", "enabled", "timeout", "startup_timeout_sec", "tool_timeout_sec", "description"]);
    return Object.entries(table).map(([name, original]) => {
      if (!name.trim() || privateMcpValue(name) || /[\0\r\n]/.test(name) ||
          !original || typeof original !== "object" || Array.isArray(original)) throw new Error("invalid MCP entry");
      let cfg = original; let schemaBlocked = false;
      const detectedEnvKeys = original.env && typeof original.env === "object" && !Array.isArray(original.env)
        ? safeKeyList(Object.keys(original.env), false) : undefined;
      const rawHeaders = original.headers || original.http_headers;
      const detectedHeaderKeys = rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)
        ? safeKeyList(Object.keys(rawHeaders), true) : undefined;
      if (source.schema === "opencode") {
        const local = original.type === "local";
        schemaBlocked = !["local", "remote"].includes(original.type)
          || Object.keys(original).some(key => !["type", "command", "url", "enabled"].includes(key))
          || (original.enabled !== undefined && typeof original.enabled !== "boolean")
          || (local ? original.url != null : original.command != null);
        if (local && (!Array.isArray(original.command) || !original.command.length || original.command.some(arg => typeof arg !== "string"))) schemaBlocked = true;
        cfg = local ? { command: Array.isArray(original.command) ? original.command[0] : null, args: Array.isArray(original.command) ? original.command.slice(1) : [], ...(original.enabled !== undefined ? { enabled: original.enabled } : {}) }
          : { url: original.url, type: "http", ...(original.enabled !== undefined ? { enabled: original.enabled } : {}) };
      } else if (["qwen", "gemini"].includes(source.schema)) {
        const expected = original.httpUrl ? "http" : (original.url ? "sse" : "stdio");
        schemaBlocked = !!(original.url && original.httpUrl) || (original.type != null && original.type !== expected);
        cfg = { ...original, url: original.httpUrl || original.url, type: original.httpUrl ? "http" : (original.url ? "sse" : "stdio") };
        delete cfg.httpUrl;
      }
      const metaBad = (cfg.disabled !== undefined && typeof cfg.disabled !== "boolean")
        || (cfg.enabled !== undefined && typeof cfg.enabled !== "boolean")
        || (cfg.disabled !== undefined && cfg.enabled !== undefined && cfg.disabled === cfg.enabled)
        || (cfg.timeout !== undefined && (typeof cfg.timeout !== "number" || !Number.isFinite(cfg.timeout) || cfg.timeout < 0))
        || (cfg.startup_timeout_sec !== undefined && (typeof cfg.startup_timeout_sec !== "number" || !Number.isFinite(cfg.startup_timeout_sec) || cfg.startup_timeout_sec < 0))
        || (cfg.tool_timeout_sec !== undefined && (typeof cfg.tool_timeout_sec !== "number" || !Number.isFinite(cfg.tool_timeout_sec) || cfg.tool_timeout_sec < 0))
        || (cfg.description !== undefined && (typeof cfg.description !== "string" || privateMcpValue(cfg.description)));
      const sourceDisabled = cfg.disabled === true || cfg.enabled === false;
      const description = typeof cfg.description === "string" && !privateMcpValue(cfg.description) ? cleanText(cfg.description, 240) : "";
      const emptyMapping = key => ["env","headers","http_headers"].includes(key) && cfg[key] &&
        typeof cfg[key] === "object" && !Array.isArray(cfg[key]) && !Object.keys(cfg[key]).length;
      const runtimeBlocked = schemaBlocked || metaBad || (cfg.url != null && cfg.serverUrl != null) ||
        (cfg.serverUrl != null && typeof cfg.serverUrl !== "string") ||
        ((cfg.url != null || cfg.serverUrl != null) && (cfg.command != null || !!cfg.args?.length)) ||
        (["stdio", "local"].includes(cfg.transport || cfg.type) && !!(cfg.url || cfg.serverUrl)) ||
        (["http", "sse", "streamable-http"].includes(cfg.transport || cfg.type) && !!cfg.command) ||
        Object.keys(cfg).some((key) => !allowedGenericKeys.has(key) && !emptyMapping(key)) ||
        (cfg.type != null && !["stdio", "local", "http", "sse", "streamable-http"].includes(cfg.type)) ||
        (cfg.transport != null && !["stdio", "http", "sse", "streamable-http"].includes(cfg.transport)) ||
        (cfg.transport != null && cfg.type != null && cfg.transport !== cfg.type) ||
        (cfg.args != null && (!Array.isArray(cfg.args) || cfg.args.some(arg => typeof arg !== "string"))) ||
        (cfg.command != null && typeof cfg.command !== "string") || (cfg.url != null && typeof cfg.url !== "string") ||
        (!cfg.command && !cfg.url && !cfg.serverUrl);
      return {
        name,
        ...(description ? { description } : {}),
        command: cfg.command || null,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        url: cfg.url || cfg.serverUrl || null,
        transport: (cfg.transport || cfg.type) === "sse" ? "sse" : (cfg.url || cfg.serverUrl ? "http" : "stdio"),
        ...(sourceDisabled ? { sourceDisabled: true } : {}),
        ...(detectedEnvKeys ? { detectedEnvKeys } : {}),
        ...(detectedHeaderKeys ? { detectedHeaderKeys } : {}),
        ...(runtimeBlocked && (detectedEnvKeys || detectedHeaderKeys) ? { nativeManaged: true } : {}),
        runtimeBlocked,
      };
    });
  } catch (_) {
    return null;
  }
}

// Only the supported MCP subset is executable. Text in other TOML multiline
// values (for example a sample configuration in instructions) isn't a table.
function* tomlStatements(text) {
  let triple = "", arrayDepth = 0;
  const parts = [];
  for (const line of text.split(/\r?\n/)) {
    let quote = "", end = line.length, unsupported = !!triple;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (triple) {
        if (triple[0] === '"' && ch === "\\") { i++; continue; }
        if (line.startsWith(triple, i)) {
          i += 2;
          while (line[i+1] === ch) i++;
          triple = "";
        }
      } else if (quote) {
        if (quote === '"' && ch === "\\") i++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") {
        if (line.startsWith(ch.repeat(3),i)) { triple = ch.repeat(3); i += 2; unsupported = true; }
        else quote = ch;
      } else if (ch === "#") { end = i; break; }
      else if (ch === "[") arrayDepth++;
      else if (ch === "]") arrayDepth--;
    }
    if (unsupported || quote) {
      // The sentinel blocks the current MCP without retaining any string content.
      if (parts.at(-1) !== "!") parts.push("!");
    } else {
      const value = line.slice(0,end).trim();
      if (value) parts.push(value);
    }
    if (!triple && arrayDepth <= 0 && parts.length) {
      yield parts.join(" ");
      parts.length = 0;
      arrayDepth = 0;
    }
  }
  if (triple || arrayDepth || parts.length) yield null;
}

function parseTomlStringToken(raw) {
  const value = raw.trim();
  if (value.startsWith('"""') || value.startsWith("'''")) throw new Error("multiline unsupported");
  if (value.startsWith('"')) {
    const parsed = JSON.parse(value);
    if (typeof parsed !== "string") throw new Error("not string");
    return parsed;
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    const inner = value.slice(1, -1);
    if (inner.includes("'") || /[\r\n]/.test(inner)) throw new Error("invalid literal string");
    return inner;
  }
  throw new Error("unsupported string");
}

function parseTomlStringArray(raw) {
  const value = raw.trim();
  if (!value.startsWith("[") || !value.endsWith("]")) throw new Error("not array");
  const inner = value.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /\s/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const ch = inner[i];
    if (ch === '"') {
      if (inner.slice(i, i + 3) === '"""') throw new Error("multiline unsupported");
      let j = i + 1, esc = false;
      while (j < inner.length) {
        if (esc) { esc = false; j++; continue; }
        if (inner[j] === "\\") { esc = true; j++; continue; }
        if (inner[j] === '"') break;
        j++;
      }
      if (j >= inner.length || inner[j] !== '"') throw new Error("unterminated string");
      const parsed = JSON.parse(inner.slice(i, j + 1));
      if (typeof parsed !== "string") throw new Error("not string");
      items.push(parsed);
      i = j + 1;
    } else if (ch === "'") {
      if (inner.slice(i, i + 3) === "'''") throw new Error("multiline unsupported");
      const j = inner.indexOf("'", i + 1);
      if (j === -1) throw new Error("unterminated literal");
      const str = inner.slice(i + 1, j);
      if (/[\r\n]/.test(str)) throw new Error("multiline literal");
      items.push(str);
      i = j + 1;
    } else {
      throw new Error("unsupported array element");
    }
    while (i < inner.length && /\s/.test(inner[i])) i++;
    if (i < inner.length) {
      if (inner[i] !== ",") throw new Error("expected comma");
      i++;
    }
  }
  return items;
}

function parseTomlMcp(text, source = {}) {
  const servers = []; let current = null; let nested = null; const names = new Map();
  for (const trimmed of tomlStatements(text)) {
    if (trimmed === null) return null;
    if (trimmed.startsWith("[")) {
      nested = null;
      const match = trimmed.match(/^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(['"]?)([A-Za-z0-9_-]+)\1(?:\s*\.\s*([A-Za-z0-9_.-]+))?\s*\]$/);
      if (match && privateMcpValue(match[2])) return null;
      if (match && !match[3]) {
        if (names.has(match[2])) return null;
        current = { name: match[2], command: null, args: [], url: null, transport: "stdio", runtimeBlocked: false, detectedEnvKeys: [], detectedHeaderKeys: [], nativeManaged: false, sourceDisabled: false };
        names.set(current.name,current);
        servers.push(current);
      } else {
        if (match) {
          let parent = names.get(match[2]);
          if (!parent) {
            parent = { name: match[2], command: null, args: [], url: null, transport: "stdio", runtimeBlocked: true, detectedEnvKeys: [], detectedHeaderKeys: [], nativeManaged: true, sourceDisabled: false };
            servers.push(parent); names.set(parent.name,parent);
          }
          parent.runtimeBlocked = true;
          parent.nativeManaged = true;
          const sub = match[3].toLowerCase();
          if (sub === "env") nested = { parent, kind: "env" };
          else if (sub === "http_headers" || sub === "headers") nested = { parent, kind: "headers" };
        } else if (/^\[+\s*['"]?mcp_servers\b/.test(trimmed)) return null;
        current = null;
      }
      continue;
    }
    if (nested) {
      const keyMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=/);
      if (keyMatch) {
        const k = keyMatch[1];
        if (nested.kind === "env") nested.parent.detectedEnvKeys.push(k);
        else nested.parent.detectedHeaderKeys.push(k);
      }
      continue;
    }
    if (!current) {
      if (/^['"]?mcp_servers['"]?\s*[.=]/.test(trimmed)) return null;
      continue;
    }
    const field = trimmed.match(/^([A-Za-z0-9_-]+)\s*=\s*(.*)$/);
    if (!field) { current.runtimeBlocked = true; continue; }
    const fieldName = field[1], rawVal = field[2];
    try {
      if (["command", "url", "serverUrl", "type", "transport"].includes(fieldName)) {
        const parsed = parseTomlStringToken(rawVal);
        const key = fieldName === "serverUrl" ? "url" : fieldName;
        if (current["_seen_" + key]) throw new Error("duplicate");
        current["_seen_" + key] = true;
        if (key === "type" || key === "transport") {
          if (!["stdio", "local", "http", "sse", "streamable-http"].includes(parsed)) throw new Error("unsupported transport");
          const normalized = parsed === "sse" ? "sse" : (parsed === "http" || parsed === "streamable-http" ? "http" : "stdio");
          if (current._explicitTransport && current._explicitTransport !== normalized) throw new Error("conflicting transport");
          current._explicitTransport = normalized;
          current.transport = normalized;
        } else {
          current[key] = parsed;
          if (key === "url" && !current._explicitTransport) current.transport = "http";
        }
      } else if (fieldName === "args") {
        const parsed = parseTomlStringArray(rawVal);
        if (current._seen_args) throw new Error("duplicate");
        current._seen_args = true;
        current.args = parsed;
      } else if (fieldName === "env_vars") {
        const parsed = parseTomlStringArray(rawVal);
        if (current._seen_env_vars) throw new Error("duplicate");
        current._seen_env_vars = true;
        const envRefs = {};
        for (const varName of parsed) {
          if (!/^[A-Za-z_][A-Za-z0-9_]{0,159}$/.test(varName) || secretLike(varName) ||
            ["__proto__", "constructor", "prototype"].includes(varName.toLowerCase())) throw new Error("invalid env var");
          envRefs[varName] = varName;
          current.detectedEnvKeys.push(varName);
        }
        current.envRefs = envRefs;
        if (parsed.length && String(source.source).includes("-project")) {
          current.runtimeBlocked = true;
          current.nativeManaged = true;
        }
      } else if (fieldName === "startup_timeout_sec" || fieldName === "tool_timeout_sec") {
        if (current["_seen_" + fieldName]) throw new Error("duplicate");
        current["_seen_" + fieldName] = true;
        const v = rawVal.trim();
        if (!/^\d+(?:\.\d+)?$/.test(v) || !Number.isFinite(Number(v))) throw new Error("invalid timeout");
      } else if (fieldName === "enabled" || fieldName === "disabled") {
        if (current["_seen_" + fieldName]) throw new Error("duplicate");
        current["_seen_" + fieldName] = true;
        const v = rawVal.trim();
        if (v !== "true" && v !== "false") throw new Error("invalid bool");
        const disabled = fieldName === "disabled" ? v === "true" : v === "false";
        if (current._seen_disabled && current._seen_enabled && current.sourceDisabled !== disabled) throw new Error("conflicting switches");
        current.sourceDisabled = disabled;
      } else {
        current.runtimeBlocked = true;
      }
    } catch (_) { current.runtimeBlocked = true; }
  }
  return servers.map(server => {
    const envKeys = safeKeyList(server.detectedEnvKeys, false);
    const headerKeys = safeKeyList(server.detectedHeaderKeys, true);
    const badTransport = (server._explicitTransport === "stdio" && !!server.url) || (["http", "sse"].includes(server._explicitTransport) && !!server.command);
    const runtimeBlocked = server.runtimeBlocked || badTransport ||
      !!(server._seen_url && (server._seen_command || server.args.length || server._seen_env_vars)) || (!server.command && !server.url);
    return {
      name: server.name,
      command: server.command,
      args: server.args,
      url: server.url,
      transport: server.transport,
      ...(server.envRefs && Object.keys(server.envRefs).length && !runtimeBlocked ? { envRefs: server.envRefs } : {}),
      ...(envKeys ? { detectedEnvKeys: envKeys } : {}),
      ...(headerKeys ? { detectedHeaderKeys: headerKeys } : {}),
      ...(server.nativeManaged ? { nativeManaged: true } : {}),
      ...(server.sourceDisabled ? { sourceDisabled: true } : {}),
      runtimeBlocked,
    };
  });
}

function detectMcpServers(imported, sourcesConfig = MCP_SOURCES) {
  const scan = library.scanMcpSources(sourcesConfig, { json:parseJsonMcp, toml:parseTomlMcp }, publicMcp);
  const servers = scan.items.map(row => ({
    ...row, key:row.sources[0].id,
    imported:(imported || []).some(item => (item.originalName || item.name) === row.name &&
      item.fingerprint === row.fingerprint && item.available !== false),
  }));
  servers.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  return { scannedAt: new Date().toISOString(), sources:scan.statuses, servers, partial:scan.partial };
}

function catalogError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function unsupportedError(err) {
  const code = err && ((err.rpcError && err.rpcError.code) || err.code);
  return !!(err && (err.status === 501 || err.statusCode === 501 || code === -32601 || err.capability));
}

function cleanText(value, max) {
  return redactString(String(value == null ? "" : value)).replace(/[\u0000\r\n]/g, " ").trim().slice(0, max);
}

function publicToolNames(tools) {
  // Codex mcpServerStatus/list returns tools as a name-keyed object. Older fixtures use an array.
  let list = [];
  if (Array.isArray(tools)) list = tools;
  else if (tools && typeof tools === "object") {
    list = Object.entries(tools).map(([key, tool]) => (tool && typeof tool === "object" && typeof tool.name === "string" ? tool : key));
  }
  const names = [];
  for (const tool of list.slice(0, 100)) {
    const raw = typeof tool === "string" ? tool : (tool && typeof tool.name === "string" ? tool.name : "");
    const name = cleanText(raw, 120);
    if (name) names.push(name);
  }
  return names;
}

function publicServerStatus(item) {
  const source = item && typeof item === "object" ? item : {};
  const rawName = typeof source.name === "string" ? source.name : (typeof source.serverName === "string" ? source.serverName : "");
  const name = cleanText(rawName, 120) || "未命名";
  const rawStatus = typeof source.runtimeStatus === "string" ? source.runtimeStatus
    : (source.toolsError ? "tools_error" : (typeof source.authStatus === "string" ? source.authStatus : "unknown"));
  const status = /^[A-Za-z0-9_.:-]{1,40}$/.test(rawStatus) ? rawStatus : "unknown";
  const out = { name, status, tools: publicToolNames(source.tools) };
  if (isBrowserName(name)) out.displayName = nativeServerLabel(name);
  const toolsDeclared = source.tools !== null && typeof source.tools === "object";
  const toolCount = toolsDeclared ? Object.keys(source.tools).length : 0;
  // Legacy listings omitted runtimeStatus. A current listing can retain cached
  // tools even when the thread's registration is disconnected or has changed.
  const runtimeReady = !Object.hasOwn(source, "runtimeStatus")
    || (typeof source.runtimeStatus === "string" && /^(connected|ready)$/i.test(source.runtimeStatus));
  out.toolEvidence = !runtimeReady || source.toolsError || !toolsDeclared ? "unconfirmed"
    : toolCount > 100 || out.tools.length !== toolCount ? "partial" : "reported";
  if (source.toolsError) out.toolsError = cleanText(typeof source.toolsError === "string" ? source.toolsError : "工具目录读取失败", 300);
  return out;
}

function publicSkillItem(skill) {
  if (!skill || typeof skill.name !== "string") return null;
  const name = cleanText(skill.name, 120);
  if (!name) return null;
  const item = { name, enabled: skill.enabled !== false };
  if (typeof skill.scope === "string" && /^[A-Za-z0-9_.:-]{1,40}$/.test(skill.scope)) item.scope = skill.scope;
  return item;
}

// Codex 线程目录。只读 mcpServerStatus/list 与 skills/list，不发模型回合。
async function collectCodexIntegrations(adapter, options) {
  const opts = options || {};
  const assertCurrent = typeof opts.assertCurrent === "function" ? opts.assertCurrent : () => {};
  const limitations = [];
  assertCurrent();
  let mcp = { state: "loaded", servers: [] };
  let skills = { state: "loaded", items: [] };

  if (!adapter || typeof adapter.mcpServerStatusList !== "function") {
    mcp = { state: "unsupported", servers: [] };
    limitations.push("当前 Codex 版本不支持 mcpServerStatus/list");
  } else if (typeof opts.threadId !== "string" || !opts.threadId) {
    throw catalogError(409, "原生线程尚未建立，不能查询接入状态");
  } else {
    try {
      const servers = [];
      const seen = new Set();
      let cursor;
      for (let page = 0; page < 20; page += 1) {
        assertCurrent();
        const params = { threadId: opts.threadId, limit: 50, detail: "toolsAndAuthOnly" };
        if (cursor) params.cursor = cursor;
        const result = await adapter.mcpServerStatusList(params);
        assertCurrent();
        if (!result || !Array.isArray(result.data)) throw catalogError(502, "MCP 目录响应无效");
        for (const item of result.data) servers.push(publicServerStatus(item));
        if (result.nextCursor == null || result.nextCursor === "") {
          mcp = { state: "loaded", servers };
          break;
        }
        if (typeof result.nextCursor !== "string" || seen.has(result.nextCursor)) {
          throw catalogError(502, "MCP 目录分页没有结束");
        }
        seen.add(result.nextCursor);
        cursor = result.nextCursor;
        if (page === 19) throw catalogError(502, "MCP 目录分页没有结束");
      }
    } catch (err) {
      if (err && err.statusCode === 409) throw err;
      if (unsupportedError(err)) {
        mcp = { state: "unsupported", servers: [] };
        limitations.push(cleanText(err.message || "当前 Codex 版本不支持 mcpServerStatus/list", 300));
      } else {
        mcp = { state: "error", servers: [] };
        limitations.push(cleanText((err && err.message) || "MCP 目录读取失败", 300));
      }
    }
  }

  assertCurrent();
  if (!adapter || typeof adapter.skillsList !== "function") {
    skills = { state: "unsupported", items: [] };
    limitations.push("当前 Codex 版本不支持 skills/list");
  } else if (typeof opts.cwd !== "string" || !opts.cwd.trim()) {
    skills = { state: "error", items: [] };
    limitations.push("会话没有项目目录，不能查询技能");
  } else {
    try {
      assertCurrent();
      const result = await adapter.skillsList({ cwds: [opts.cwd], forceReload: false });
      assertCurrent();
      if (!result || !Array.isArray(result.data)) throw catalogError(502, "技能目录响应无效");
      const items = [];
      const errors = [];
      for (const group of result.data) {
        const row = group && typeof group === "object" ? group : {};
        if (Array.isArray(row.errors)) {
          for (const item of row.errors) errors.push(cleanText(typeof item === "string" ? item : ((item && item.message) || "技能目录错误"), 300));
        }
        if (Array.isArray(row.skills)) {
          for (const skill of row.skills) {
            const item = publicSkillItem(skill);
            if (item) {
              if (typeof row.cwd === "string" && path.relative(opts.cwd, row.cwd) === "") {
                require("./native-integration-catalog").rememberNativeSkill(item, skill.path);
              }
              items.push(item);
            }
          }
        }
      }
      if (errors.length) {
        skills = { state: "error", items };
        limitations.push(items.length ? "技能目录包含错误，不能把已返回的条目当成完整成功" : "技能目录返回错误，不能当作空目录");
        limitations.push(...errors.slice(0, 5));
      } else {
        skills = { state: "loaded", items };
      }
    } catch (err) {
      if (err && err.statusCode === 409) throw err;
      if (unsupportedError(err)) {
        skills = { state: "unsupported", items: [] };
        limitations.push(cleanText(err.message || "当前 Codex 版本不支持 skills/list", 300));
      } else {
        skills = { state: "error", items: [] };
        limitations.push(cleanText((err && err.message) || "技能目录读取失败", 300));
      }
    }
  }

  assertCurrent();
  return { mcp, skills, limitations };
}

/* ---------------- 挂载到 relay ---------------- */

function attachSkillsMcp(relay, opts) {
  opts = opts || {};
  const dataDir = (opts && opts.dataDir) || process.cwd();
  const currentRoots = (budget, scopedProjects) => {
    const discovered = opts.skillRoots || library.discoverRoots({ ...opts, libraryBudget: budget }, scopedProjects || projects());
    const all = discovered.concat(relay.customSkillRoots?.() || [], relay.customPluginSkillRoots?.() || []);
    all.discoveryPartial = discovered.discoveryPartial;
    return all;
  };
  // Legacy APIs use the same trusted closure; refresh per operation for newly registered projects.
  let roots = opts.skillRoots || [];
  const projects = () => typeof relay.listProjects === "function" ? relay.listProjects().projects : [];
  const currentSources = () => opts.mcpSources || library.discoverMcpSources(opts, projects());
  let sources = opts.mcpSources || [];
  const { resolveIntegrations, resolveMcp, names } = require("./integration-runtime");
  function allServers() {
    const imported = readImported();
    const script = path.join(__dirname, "browser-mcp.js");
    // Saved preferences survive a move or upgrade. The executable, path and
    // environment always come from this installation, never a registry row.
    const saved = imported.find(item => item.name === BROWSER_NAME)
      || imported.find(item => item.name === BROWSER_ALIAS && item.builtin);
    const conflict = imported.find(item => item.name === BROWSER_ALIAS && !item.builtin);
    const browser = { name: BROWSER_NAME, displayName: BROWSER_LABEL, source: "mh", sourceLabel: "彗心内置",
      builtin: true, transport: "stdio", command: process.execPath, args: [script], runtimeVersion: 1,
      enabled: saved?.enabled !== false, ...(saved?.id ? { id: saved.id } : {}) };
    const others = imported.filter(item => !isBrowserName(item.name));
    // A legacy manual registration may predate the new reserved alias.
    // Preserve it for migration and never silently redirect a saved request.
    if (conflict) {
      const blocked = { available: false, reason: "旧版外部 MCP 与内置浏览器别名冲突，请将外部配置另存为新名称后移除旧登记" };
      Object.assign(browser, blocked);
      others.push({ ...conflict, ...blocked });
    }
    return fs.existsSync(script) ? [browser, ...others] : others;
  }
  relay.isBrowserMcpEnabled = () => allServers().some(server => server.builtin && server.name === BROWSER_NAME
    && server.enabled !== false && server.available !== false);
  const storeFile = path.join(dataDir, "mcp-imported.json");
  const skillStoreFile = path.join(dataDir, "skills-imported.json");
  const customPluginsFile = path.join(dataDir, "custom-plugins.json");
  const customAppsFile = path.join(dataDir, "custom-apps.json");
  const custom = require("./custom-integrations");
  const PLUGIN_CATEGORIES = new Set(["workflow", "dev", "office", "design", "automation", "media", "tool", "custom"]);
  const APP_CATEGORIES = new Set(["office", "dev", "design", "media", "tool", "core", "custom"]);
  const PLUGIN_ID_RE = /^plg_[a-f0-9]{24}$/;
  const APP_ID_RE = /^app_[a-f0-9]{24}$/;
  const { attachCapabilityCatalog, isReservedMcp } = require("./capability-catalog");
  const catalog = attachCapabilityCatalog(relay, opts, {
    projects,
    skills: readImportedSkills,
    servers: allServers,
    customPlugins: () => readCustomPlugins().map(hydrateCustomPlugin),
    customApps: () => readCustomApps().map(hydrateCustomApp),
  });
  let sweep = null;
  let syncProgress = null;
  const SWEEP_TTL = 5 * 60 * 1000;
  function activeProgress(expire = false) {
    if (expire && sweep && Date.now() - sweep.startedAt > SWEEP_TTL) { sweep = null; syncProgress = null; }
    return syncProgress;
  }

  function readImported() {
    try {
      const obj = JSON.parse(fs.readFileSync(storeFile, "utf8"));
      if (!Array.isArray(obj.servers)) throw new Error("invalid registry");
      return obj.servers.map(publicMcp);
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw httpError(409, "MCP 登记文件读取失败，已保留原文件；请修复后重试");
    }
  }
  function metadata(file) { try { return JSON.parse(fs.readFileSync(file, "utf8")).library || {}; } catch (_) { return {}; } }
  function writeImported(list, meta) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicJson(storeFile, { servers: list, library: meta || metadata(storeFile) }, fs, randomUUID());
    if (probes.size) {
      const current = pluginRows();
      for (const [id, active] of probes) {
        if (!current.some(row => row.id === id && row.revision === active.revision)) active.controller.abort();
      }
    }
    relay.invalidateCapabilityCatalog();
  }

  function readImportedSkills() {
    try {
      const obj = JSON.parse(fs.readFileSync(skillStoreFile, "utf8"));
      if (!Array.isArray(obj.skills)) throw new Error("invalid registry");
      return obj.skills;
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw httpError(409, "技能登记文件读取失败，已保留原文件；请修复后重试");
    }
  }
  function writeImportedSkills(list, meta) {
    fs.mkdirSync(dataDir, { recursive: true });
    atomicJson(skillStoreFile, { skills: list, library: meta || metadata(skillStoreFile) }, fs, randomUUID());
    relay.invalidateCapabilityCatalog();
  }

  function readCustomPlugins() {
    return custom.readRegistry(customPluginsFile, "plugins", PLUGIN_ID_RE, normalizeCustomPluginInput);
  }
  function writeCustomPlugins(list) {
    relay.assertPersistenceWritable?.();
    custom.writeRegistry(customPluginsFile, "plugins", list);
    relay.invalidateCapabilityCatalog();
  }
  function readCustomApps() {
    return custom.readRegistry(customAppsFile, "apps", APP_ID_RE, normalizeCustomAppInput);
  }
  function writeCustomApps(list) {
    relay.assertPersistenceWritable?.();
    custom.writeRegistry(customAppsFile, "apps", list);
    relay.invalidateCapabilityCatalog();
  }

  function resolveExecutablePath(command) {
    return custom.resolveExecutablePath(command, opts.integrationEnv || process.env);
  }

  function ensureWorkingDirectory(cwd) {
    if (!cwd) return;
    let valid = false;
    try { valid = fs.statSync(cwd).isDirectory(); } catch (_) { /* Report a safe validation error. */ }
    if (!valid) throw httpError(400, "指定的工作目录不存在或不是目录");
  }

  function hydrateCustomPlugin(raw) {
    const p = { ...raw };
    let available = true;
    let reason = "";
    let skillPaths = [];
    if (p.localDir) {
      try { skillPaths = custom.pluginDirectory(p.localDir); }
      catch (error) {
        available = false;
        reason = error.message;
      }
    }
    const revision = library.hash(JSON.stringify([p.id, p.name, p.displayName, p.description, p.category, p.icon, p.version, p.author, p.tags, p.enabled, p.localDir, p.instructions, p.commands, p.mcpServerNames, p.endpoints, p.updatedAt]));
    return { ...p, available, reason, skillPaths, revision };
  }

  function hydrateCustomApp(raw) {
    const a = { ...raw };
    let available = true;
    let reason = "";
    if (a.appType === "desktop") {
      const resolved = resolveExecutablePath(a.command);
      if (!resolved) {
        available = false;
        reason = "未在本机找到可执行程序：" + a.command;
      }
      try { ensureWorkingDirectory(a.cwd); }
      catch (error) { available = false; reason = error.message; }
    }
    const revision = library.hash(JSON.stringify([a.id, a.name, a.description, a.category, a.icon, a.appType, a.command, a.args, a.cwd, a.url, a.launchMode, a.aiHint, a.capabilities, a.tags, a.mcpServerName, a.enabled, a.updatedAt]));
    return { ...a, available, reason, revision };
  }

  function customPluginSummary(items) {
    return {
      total: items.length,
      enabled: items.filter(x => x.enabled !== false && x.available !== false).length,
      missing: items.filter(x => x.available === false).length,
    };
  }
  function customAppSummary(items) {
    return {
      total: items.length,
      enabled: items.filter(x => x.enabled !== false && x.available !== false).length,
      missing: items.filter(x => x.available === false).length,
    };
  }

  function customText(value, maxLen, multiline = false) {
    if (value == null) return "";
    if (typeof value !== "string") throw httpError(400, "自定义配置的文本字段必须是字符串");
    const text = multiline ? value.replace(/\0/g, "") : value.replace(/[\r\n\0]/g, " ");
    return text.trim().slice(0, maxLen).trimEnd();
  }

  function cleanStringArray(value, maxItems, maxLen, fieldLabel) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw httpError(400, fieldLabel + " 必须是字符串数组");
    if (value.length > maxItems) throw httpError(400, fieldLabel + " 最多包含 " + maxItems + " 项");
    const out = [];
    const seen = new Set();
    for (const item of value) {
      if (typeof item !== "string") throw httpError(400, fieldLabel + " 只能包含字符串");
      const trimmed = customText(item, maxLen);
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }

  function normalizeCustomPluginInput(body, existing) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "插件配置必须是对象");
    const allowedKeys = new Set(["name", "displayName", "description", "category", "icon", "version", "author", "tags", "enabled", "kind", "localDir", "instructions", "commands", "mcpServerNames", "endpoints"]);
    const unknown = Object.keys(body).filter(k => !allowedKeys.has(k));
    if (unknown.length) throw httpError(400, "插件配置包含未知字段");
    const merged = existing ? { ...existing, ...body } : { ...body };
    const name = typeof merged.name === "string" ? merged.name.replace(/[\r\n\0]/g, "").trim() : "";
    if (!name || name.length > 100 || secretLike(name)) throw httpError(400, "请填写有效的插件名称（1-100 个字符）");
    const displayName = customText(merged.displayName, 120) || name;
    const description = customText(merged.description, 500);
    const category = PLUGIN_CATEGORIES.has(merged.category) ? merged.category : "custom";
    const icon = customText(merged.icon, 32) || "🧩";
    const version = customText(merged.version, 40) || "1.0.0";
    const author = customText(merged.author, 80) || "自定义";
    const tags = cleanStringArray(merged.tags, 16, 40, "标签");
    if (merged.enabled !== undefined && typeof merged.enabled !== "boolean") throw httpError(400, "enabled 必须是布尔值");
    const enabled = merged.enabled !== false;
    let localDir = "";
    if (merged.localDir != null && merged.localDir !== "") localDir = custom.localPath(merged.localDir, "插件本地目录");
    if (merged.instructions != null && typeof merged.instructions !== "string") throw httpError(400, "插件指令必须是文本");
    const instructions = (merged.instructions || "").replace(/\0/g, "");
    if (Buffer.byteLength(instructions) > 65536) throw httpError(400, "插件指令内容不能超过 64 KiB");
    const commands = [];
    if (merged.commands !== undefined && merged.commands !== null) {
      if (!Array.isArray(merged.commands) || merged.commands.length > 32) throw httpError(400, "commands 必须是最多 32 项的数组");
      for (const cmd of merged.commands) {
        if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) throw httpError(400, "命令项必须是对象");
        const cName = typeof cmd.name === "string" ? cmd.name.trim().replace(/^\/+/, "") : "";
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(cName)) throw httpError(400, "命令名称仅允许字母、数字、下划线和连字符");
        const cDesc = customText(cmd.description, 240);
        if (cmd.prompt != null && typeof cmd.prompt !== "string") throw httpError(400, "命令提示词必须是文本");
        const cPrompt = (cmd.prompt || "").replace(/\0/g, "").slice(0, 8192);
        commands.push({ name: cName, description: cDesc, prompt: cPrompt });
      }
    }
    const mcpServerNames = cleanStringArray(merged.mcpServerNames, 16, 100, "关联 MCP");
    const endpoints = [];
    if (merged.endpoints !== undefined && merged.endpoints !== null) {
      if (!Array.isArray(merged.endpoints) || merged.endpoints.length > 16) throw httpError(400, "endpoints 必须是最多 16 项的数组");
      for (const ep of merged.endpoints) {
        if (!ep || typeof ep !== "object" || Array.isArray(ep)) throw httpError(400, "端点配置必须是对象");
        const u = new URL(custom.httpUrl(ep.url, secretLike));
        const epMethod = typeof ep.method === "string" && ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(ep.method.toUpperCase()) ? ep.method.toUpperCase() : "GET";
        const label = customText(ep.label, 80) || u.hostname.slice(0, 80);
        endpoints.push({ label, url: u.href, method: epMethod });
      }
    }
    const kind = ["custom-plugin", "local-dir", "manifest"].includes(merged.kind) ? merged.kind : (localDir ? "local-dir" : "custom-plugin");
    const now = new Date().toISOString();
    const entry = {
      id: existing ? existing.id : "plg_" + library.hash(randomUUID()).slice(0, 24),
      name, displayName, description, category, icon, version, author, tags, enabled, kind,
      localDir, instructions, commands, mcpServerNames, endpoints,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    custom.assertPublic(entry, secretLike);
    return entry;
  }

  function normalizeCustomAppInput(body, existing) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "应用配置必须是对象");
    const allowedKeys = new Set(["name", "description", "category", "icon", "appType", "command", "args", "cwd", "url", "launchMode", "aiHint", "capabilities", "tags", "mcpServerName", "enabled"]);
    const unknown = Object.keys(body).filter(k => !allowedKeys.has(k));
    if (unknown.length) throw httpError(400, "应用配置包含未知字段");
    const merged = existing ? { ...existing, ...body } : { ...body };
    const name = typeof merged.name === "string" ? merged.name.replace(/[\r\n\0]/g, " ").trim() : "";
    if (!name || name.length > 100) throw httpError(400, "请填写有效的应用名称（1-100 个字符）");
    const description = customText(merged.description, 500);
    const category = APP_CATEGORIES.has(merged.category) ? merged.category : "tool";
    const appType = merged.appType || (merged.url && !merged.command ? "web" : "desktop");
    if (!["desktop", "web"].includes(appType)) throw httpError(400, "appType 必须是 desktop 或 web");
    const icon = customText(merged.icon, 32) || (appType === "web" ? "🌐" : "💻");
    const launchMode = ["external", "embedded", "background"].includes(merged.launchMode) ? merged.launchMode : "external";
    if (merged.enabled !== undefined && typeof merged.enabled !== "boolean") throw httpError(400, "enabled 必须是布尔值");
    const enabled = merged.enabled !== false;
    let command = "", args = [], cwd = "", url = "";
    if (appType === "desktop") {
      command = custom.desktopCommand(merged.command);
      args = custom.launchArgs(merged.args === undefined ? [] : merged.args, secretLike);
      custom.checkScriptArgs(command, args);
      if (merged.cwd !== undefined && merged.cwd !== "") cwd = custom.localPath(merged.cwd, "工作目录");
    } else {
      url = custom.httpUrl(merged.url, secretLike);
    }
    const aiHint = customText(merged.aiHint, 2000, true);
    const capabilities = cleanStringArray(merged.capabilities, 16, 80, "能力标签");
    const tags = cleanStringArray(merged.tags, 16, 40, "标签");
    const mcpServerName = customText(merged.mcpServerName, 100);
    const now = new Date().toISOString();
    const entry = {
      id: existing ? existing.id : "app_" + library.hash(randomUUID()).slice(0, 24),
      name, description, category, icon, appType, command, args, cwd, url,
      launchMode, aiHint, capabilities, tags, mcpServerName, enabled,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    custom.assertPublic(entry, secretLike);
    return entry;
  }

  relay.customPluginSkillRoots = () => {
    const out = [];
    for (const plugin of readCustomPlugins()) {
      if (plugin.enabled === false || !plugin.localDir) continue;
      const skillsSub = path.join(plugin.localDir, "skills");
      if (hydrateCustomPlugin(plugin).skillPaths.includes(skillsSub)) {
        out.push({ source: "mh-plugin", label: "自定义插件 · " + (plugin.displayName || plugin.name), dir: skillsSub, idPrefix: "mh-plugin:" + plugin.id, readOnly: true });
      }
    }
    return out;
  };

  relay.listCustomPlugins = () => {
    const plugins = readCustomPlugins().map(hydrateCustomPlugin);
    return { plugins, summary: customPluginSummary(plugins) };
  };
  relay.createCustomPlugin = (body) => {
    const list = readCustomPlugins();
    if (list.length >= 256) throw httpError(400, "自定义插件数量已达上限（256）");
    const entry = normalizeCustomPluginInput(body, null);
    if (entry.localDir) custom.pluginDirectory(entry.localDir);
    if (list.some(item => item.name.toLowerCase() === entry.name.toLowerCase())) {
      throw httpError(409, "已存在同名自定义插件「" + entry.name + "」，请更换名称或直接编辑");
    }
    list.push(entry);
    writeCustomPlugins(list);
    const hydrated = list.map(hydrateCustomPlugin);
    return { plugin: hydrated.find(x => x.id === entry.id), plugins: hydrated, summary: customPluginSummary(hydrated) };
  };
  relay.updateCustomPlugin = (id, body) => {
    if (!PLUGIN_ID_RE.test(String(id || ""))) throw httpError(400, "自定义插件标识无效");
    const list = readCustomPlugins();
    const index = list.findIndex(item => item.id === id);
    if (index === -1) throw httpError(404, "自定义插件不存在");
    const updated = normalizeCustomPluginInput(body, list[index]);
    if (updated.localDir && (updated.localDir !== list[index].localDir || body.enabled === true)) custom.pluginDirectory(updated.localDir);
    if (list.some((item, i) => i !== index && item.name.toLowerCase() === updated.name.toLowerCase())) {
      throw httpError(409, "已存在同名自定义插件「" + updated.name + "」");
    }
    list[index] = updated;
    writeCustomPlugins(list);
    const hydrated = list.map(hydrateCustomPlugin);
    return { plugin: hydrated[index], plugins: hydrated, summary: customPluginSummary(hydrated) };
  };
  relay.deleteCustomPlugin = (id) => {
    if (!PLUGIN_ID_RE.test(String(id || ""))) throw httpError(400, "自定义插件标识无效");
    const list = readCustomPlugins();
    if (!list.some(item => item.id === id)) throw httpError(404, "自定义插件不存在");
    const next = list.filter(item => item.id !== id);
    writeCustomPlugins(next);
    const hydrated = next.map(hydrateCustomPlugin);
    return { ok: true, removedId: id, plugins: hydrated, summary: customPluginSummary(hydrated) };
  };
  relay.exportCustomPlugin = (id) => {
    if (!PLUGIN_ID_RE.test(String(id || ""))) throw httpError(400, "自定义插件标识无效");
    const found = readCustomPlugins().find(item => item.id === id);
    if (!found) throw httpError(404, "自定义插件不存在");
    const { id: _id, createdAt: _c, updatedAt: _u, ...portable } = found;
    return { format: "huixin-plugin-v1", exportedAt: new Date().toISOString(), plugin: portable };
  };
  relay.importCustomPlugin = (body) => {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "导入请求必须是对象");
    let draft = {};
    let importedFrom = "manifest";
    if (typeof body.dir === "string" && body.dir.trim()) {
      if (body.manifest !== undefined) throw httpError(400, "本地目录和 JSON 清单请择一导入");
      importedFrom = "dir";
      const targetDir = custom.localPath(body.dir, "插件目录");
      custom.pluginDirectory(targetDir);
      let manifest = null;
      for (const candidate of ["plugin.json", "manifest.json", path.join(".codex-plugin", "plugin.json"), path.join(".claude-plugin", "plugin.json"), "package.json"]) {
        const content = custom.pluginFile(targetDir, candidate);
        if (content !== null) { manifest = custom.parseManifest(content); break; }
      }
      const skillMdText = custom.pluginFile(targetDir, "SKILL.md") || "";
      custom.assertPublic(skillMdText, secretLike);
      const skillMeta = skillMetadata(skillMdText);
      const authorRaw = manifest?.author;
      const author = typeof authorRaw === "string" ? authorRaw : (authorRaw && typeof authorRaw.name === "string" ? authorRaw.name : "本地导入");
      draft = {
        name: (manifest && (manifest.name || manifest.id)) || skillMeta.name || path.basename(targetDir),
        displayName: (manifest && (manifest.displayName || manifest.title || manifest.name)) || skillMeta.name || path.basename(targetDir),
        description: (manifest && manifest.description) || skillMeta.description || "",
        version: (manifest && typeof manifest.version === "string" && manifest.version) || "1.0.0",
        author,
        category: (manifest && PLUGIN_CATEGORIES.has(manifest.category) && manifest.category) || "custom",
        icon: (manifest && typeof manifest.icon === "string" && manifest.icon) || "📦",
        tags: Array.isArray(manifest?.tags || manifest?.keywords) ? (manifest.tags || manifest.keywords).filter(x => typeof x === "string").slice(0, 16) : [],
        // SKILL.md is read again on use. Do not persist a second, stale copy.
        instructions: typeof manifest?.instructions === "string" ? manifest.instructions : "",
        enabled: manifest?.enabled,
        commands: Array.isArray(manifest?.commands) ? manifest.commands : [],
        mcpServerNames: Array.isArray(manifest?.mcpServerNames) ? manifest.mcpServerNames : [],
        endpoints: Array.isArray(manifest?.endpoints) ? manifest.endpoints : [],
        localDir: targetDir,
        kind: "local-dir",
      };
    } else if (body.manifest !== undefined) {
      const parsed = custom.parseManifest(body.manifest);
      const inner = parsed.plugin && typeof parsed.plugin === "object" && !Array.isArray(parsed.plugin) ? parsed.plugin : parsed;
      draft = {
        name: inner.name || inner.id || "",
        displayName: inner.displayName || inner.title || inner.name || "",
        description: inner.description || "",
        category: PLUGIN_CATEGORIES.has(inner.category) ? inner.category : "custom",
        icon: typeof inner.icon === "string" ? inner.icon : "🧩",
        version: typeof inner.version === "string" ? inner.version : "1.0.0",
        author: typeof inner.author === "string" ? inner.author : (inner.author?.name || "导入清单"),
        tags: Array.isArray(inner.tags || inner.keywords) ? (inner.tags || inner.keywords).filter(x => typeof x === "string").slice(0, 16) : [],
        // A portable manifest cannot grant itself access to a local folder.
        localDir: "",
        enabled: inner.enabled,
        instructions: typeof inner.instructions === "string" ? inner.instructions : (typeof inner.prompt === "string" ? inner.prompt : ""),
        commands: Array.isArray(inner.commands) ? inner.commands : [],
        mcpServerNames: Array.isArray(inner.mcpServerNames) ? inner.mcpServerNames : [],
        endpoints: Array.isArray(inner.endpoints) ? inner.endpoints : [],
        kind: "manifest",
      };
    } else {
      throw httpError(400, "请提供本地插件目录 dir 或 JSON 清单 manifest");
    }
    for (const override of ["name", "displayName", "description", "category", "icon", "enabled"]) {
      if (body[override] !== undefined) draft[override] = body[override];
    }
    const created = relay.createCustomPlugin(draft);
    return { ...created, importedFrom };
  };

  relay.listCustomApps = () => {
    const apps = readCustomApps().map(hydrateCustomApp);
    return { apps, summary: customAppSummary(apps) };
  };
  relay.createCustomApp = (body) => {
    const list = readCustomApps();
    if (list.length >= 256) throw httpError(400, "自定义应用数量已达上限（256）");
    const entry = normalizeCustomAppInput(body, null);
    ensureWorkingDirectory(entry.cwd);
    if (list.some(item => item.name.toLowerCase() === entry.name.toLowerCase())) {
      throw httpError(409, "已存在同名应用「" + entry.name + "」，请更换名称或直接编辑");
    }
    list.push(entry);
    writeCustomApps(list);
    const hydrated = list.map(hydrateCustomApp);
    return { app: hydrated.find(x => x.id === entry.id), apps: hydrated, summary: customAppSummary(hydrated) };
  };
  relay.updateCustomApp = (id, body) => {
    if (!APP_ID_RE.test(String(id || ""))) throw httpError(400, "自定义应用标识无效");
    const list = readCustomApps();
    const index = list.findIndex(item => item.id === id);
    if (index === -1) throw httpError(404, "自定义应用不存在");
    const updated = normalizeCustomAppInput(body, list[index]);
    if (updated.cwd !== list[index].cwd || body.enabled === true) ensureWorkingDirectory(updated.cwd);
    if (list.some((item, i) => i !== index && item.name.toLowerCase() === updated.name.toLowerCase())) {
      throw httpError(409, "已存在同名应用「" + updated.name + "」");
    }
    list[index] = updated;
    writeCustomApps(list);
    const hydrated = list.map(hydrateCustomApp);
    return { app: hydrated[index], apps: hydrated, summary: customAppSummary(hydrated) };
  };
  relay.deleteCustomApp = (id) => {
    if (!APP_ID_RE.test(String(id || ""))) throw httpError(400, "自定义应用标识无效");
    const list = readCustomApps();
    if (!list.some(item => item.id === id)) throw httpError(404, "自定义应用不存在");
    const next = list.filter(item => item.id !== id);
    writeCustomApps(next);
    const hydrated = next.map(hydrateCustomApp);
    return { ok: true, removedId: id, apps: hydrated, summary: customAppSummary(hydrated) };
  };
  relay.exportCustomApp = (id) => {
    if (!APP_ID_RE.test(String(id || ""))) throw httpError(400, "自定义应用标识无效");
    const found = readCustomApps().find(item => item.id === id);
    if (!found) throw httpError(404, "自定义应用不存在");
    const { id: _id, createdAt: _c, updatedAt: _u, ...portable } = found;
    return { format: "huixin-app-v1", exportedAt: new Date().toISOString(), app: portable };
  };
  relay.launchCustomApp = async (id, body = {}) => {
    if (!APP_ID_RE.test(String(id || ""))) throw httpError(400, "自定义应用标识无效");
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !["args", "cwd"].includes(k))) {
      throw httpError(400, "启动参数无效");
    }
    const found = readCustomApps().find(item => item.id === id);
    if (!found) throw httpError(404, "自定义应用不存在");
    if (!found.enabled) throw httpError(409, "自定义应用已停用，请先启用");

    const launchFn = typeof opts.appLauncher === "function" ? opts.appLauncher : (exe, args, spawnOpts) => new Promise((resolve, reject) => {
      const env = custom.launchEnvironment(process.env);
      let proc;
      try { proc = childProcess.spawn(exe, args, { detached: true, stdio: "ignore", env, ...spawnOpts, shell: false }); }
      catch (_) { reject(httpError(502, "应用启动失败，请检查程序和启动参数")); return; }
      proc.once("error", () => reject(httpError(502, "应用启动失败，请检查程序和启动参数")));
      proc.once("spawn", () => { proc.unref(); resolve({ pid: proc.pid || null }); });
    });

    if (found.appType === "web") {
      if (Object.keys(body).length) throw httpError(400, "Web 应用不支持附加启动参数或工作目录");
      const opener = process.platform === "win32"
        ? path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe")
        : process.platform === "darwin" ? "open" : "xdg-open";
      const res = await launchFn(opener, [found.url], { windowsHide: false, shell: false });
      return { ok: true, id: found.id, name: found.name, appType: "web", launched: true, pid: res?.pid || null, url: found.url };
    }
    const extra = body.args === undefined ? [] : custom.launchArgs(body.args, secretLike);
    const args = custom.launchArgs([...found.args, ...extra], secretLike);
    const launchCwd = body.cwd === undefined || body.cwd === "" ? found.cwd || undefined : custom.localPath(body.cwd, "工作目录");
    ensureWorkingDirectory(launchCwd);
    const resolved = resolveExecutablePath(found.command);
    if (!resolved) throw httpError(400, "未在本机找到可执行程序：" + found.command);
    const res = await launchFn(...custom.desktopLaunch(resolved, args, launchCwd, found.launchMode === "background"));
    return { ok: true, id: found.id, name: found.name, appType: "desktop", launched: true, pid: res?.pid || null };
  };
  relay.detectCommonApps = () => {
    const existing = readCustomApps();
    const existingKeys = new Set(existing.map(a => String(a.command || "").toLowerCase()));
    const existingNames = new Set(existing.map(a => String(a.name || "").toLowerCase()));
    const env = opts.integrationEnv || process.env;
    const local = env.LOCALAPPDATA || "";
    const pf = env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const sys = env.SystemRoot || "C:\\Windows";
    const candidates = process.platform === "win32" ? [
      { name: "VS Code", category: "dev", icon: "💻", description: "Visual Studio Code 代码编辑器", paths: [local && path.join(local, "Programs", "Microsoft VS Code", "Code.exe"), path.join(pf, "Microsoft VS Code", "Code.exe")] },
      { name: "Cursor", category: "dev", icon: "⚡", description: "Cursor AI 代码编辑器", paths: [local && path.join(local, "Programs", "cursor", "Cursor.exe"), local && path.join(local, "Programs", "Cursor", "Cursor.exe")] },
      { name: "Google Chrome", category: "tool", icon: "🌐", description: "Chrome 浏览器", paths: [path.join(pf, "Google", "Chrome", "Application", "chrome.exe"), path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"), local && path.join(local, "Google", "Chrome", "Application", "chrome.exe")] },
      { name: "Microsoft Edge", category: "tool", icon: "🧭", description: "Edge 浏览器", paths: [path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe")] },
      { name: "Windows Terminal", category: "dev", icon: "🖥️", description: "现代 Windows 终端", paths: [local && path.join(local, "Microsoft", "WindowsApps", "wt.exe")] },
      { name: "Notepad++", category: "office", icon: "📝", description: "轻量文本与代码编辑器", paths: [path.join(pf, "Notepad++", "notepad++.exe"), path.join(pf86, "Notepad++", "notepad++.exe")] },
      { name: "Obsidian", category: "office", icon: "💎", description: "本地 Markdown 知识库", paths: [local && path.join(local, "Obsidian", "Obsidian.exe"), local && path.join(local, "Programs", "obsidian", "Obsidian.exe")] },
      { name: "Figma", category: "design", icon: "🎨", description: "Figma 桌面设计工具", paths: [local && path.join(local, "Figma", "Figma.exe")] },
      { name: "Postman", category: "dev", icon: "📮", description: "API 接口调试工具", paths: [local && path.join(local, "Postman", "Postman.exe")] },
      { name: "微信", category: "office", icon: "💬", description: "微信桌面客户端", paths: [path.join(pf, "Tencent", "WeChat", "WeChat.exe"), path.join(pf86, "Tencent", "WeChat", "WeChat.exe"), path.join(pf, "Tencent", "Weixin", "Weixin.exe")] },
      { name: "飞书", category: "office", icon: "🕊️", description: "飞书桌面协作套件", paths: [local && path.join(local, "Feishu", "Feishu.exe"), path.join(pf, "Feishu", "Feishu.exe")] },
      { name: "钉钉", category: "office", icon: "📌", description: "钉钉办公客户端", paths: [path.join(pf86, "DingDing", "DingtalkLauncher.exe"), path.join(pf, "DingDing", "DingtalkLauncher.exe")] },
      { name: "记事本", category: "office", icon: "📄", description: "Windows 记事本", paths: [path.join(sys, "System32", "notepad.exe")] },
    ] : [];
    const detected = [];
    for (const item of candidates) {
      const hit = (item.paths || []).find(p => { try { return p && fs.statSync(p).isFile(); } catch (_) { return false; } });
      if (!hit) continue;
      detected.push({
        name: item.name,
        description: item.description,
        category: item.category,
        icon: item.icon,
        appType: "desktop",
        command: hit,
        alreadyAdded: existingKeys.has(hit.toLowerCase()) || existingNames.has(item.name.toLowerCase()),
      });
    }
    return { detected };
  };

  relay.browseFile = (body = {}) => {
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => !["filters", "title"].includes(key)) ||
        (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 128 || /[\x00-\x1f]/.test(body.title))) ||
        (body.filters !== undefined && !["all", "exe", "json"].includes(body.filters))) {
      throw httpError(400, "文件选择参数无效");
    }
    if (process.platform !== "win32") return Promise.resolve({ path: null, error: "仅 Windows 支持原生文件选择对话框" });
    const filterKey = body.filters || "all";
    const filterMap = {
      exe: "可执行程序 (*.exe;*.cmd;*.bat;*.lnk)|*.exe;*.cmd;*.bat;*.lnk|所有文件 (*.*)|*.*",
      json: "JSON 清单 (*.json)|*.json|所有文件 (*.*)|*.*",
      all: "所有文件 (*.*)|*.*",
    };
    const filter = filterMap[filterKey];
    const title = filterKey === "exe" ? "选择本地应用软件" : filterKey === "json" ? "选择插件 JSON 清单" : "选择文件";
    const script = [
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$dlg = New-Object System.Windows.Forms.OpenFileDialog;",
      `$dlg.Title = '${title}';`,
      `$dlg.Filter = '${filter}';`,
      "$dlg.Multiselect = $false;",
      "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dlg.FileName }",
    ].join(" ");
    const ps = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => { if (!settled) { settled = true; resolve(val); } };
      const proc = childProcess.spawn(ps, ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-STA", "-Command", script], {
        windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      proc.stdout?.setEncoding("utf8").on("data", b => { out += b; });
      proc.stderr?.resume();
      proc.on("error", () => done({ path: null, error: "文件选择失败" }));
      proc.on("close", code => {
        const picked = out.replace(/^\uFEFF/, "").trim();
        if (code !== 0 || /[\0\r\n]/.test(picked)) done({ path: null, error: "文件选择失败" });
        else if (picked) done({ path: picked, error: null });
        else done({ path: null, error: null });
      });
    });
  };

  function buildDiagnostics(skills, skillRoots, mcp, mcpSources) {
    const partialSources = [];
    for (const root of skillRoots || []) {
      if (root && root.error) {
        partialSources.push({ kind: "skills", source: root.source || "", label: root.label || root.source || "", path: root.dir || "", reason: root.error });
      }
    }
    for (const src of mcpSources || []) {
      if (src && src.error && (!src.unsupported || src.found)) {
        partialSources.push({ kind: "mcp", source: src.source || "", label: src.label || src.source || "", path: src.file || "", reason: src.error });
      }
    }
    const unreadableItems = [];
    for (const item of skills || []) {
      if (item.available === false && item.comparison === "unproven") {
        unreadableItems.push({ kind: "skills", id: item.id, name: item.displayName || item.name, source: item.source || "", sourceLabel: item.sourceLabel || item.source || "", path: item.path || "", reason: item.reason || "无法读取技能目录" });
      }
    }
    for (const item of mcp || []) {
      if (item.available === false && item.comparison === "unproven") {
        unreadableItems.push({ kind: "mcp", id: item.id, name: item.displayName || item.name, source: item.source || "", sourceLabel: item.sourceLabel || item.source || "", path: item.sources?.[0]?.file || "", reason: item.reason || "无法读取 MCP 配置" });
      }
    }
    const missingCount = (skills || []).filter(g => g.available === false).length + (mcp || []).filter(g => g.available === false).length;
    const blockedMcpCount = (mcp || []).filter(g => g.available !== false && g.runtimeBlocked).length;
    return {
      hasErrors: partialSources.length > 0 || unreadableItems.length > 0,
      partialSources,
      unreadableItems,
      missingCount,
      blockedMcpCount,
    };
  }

  function registeredView(kind, list) {
    return library.reconcile(kind, list, { items: [], partial: false, viewOnly: true }).map((group, index) => ({ ...group,
      // Viewing registry metadata never marks an existing managed entry missing or scans source files.
      available: list[index].available !== false, reason: list[index].reason || "" }));
  }
  // Only registered resource counts. Don't scan source directories, hydrate
  // custom applications or resolve executable paths for mobile refreshes.
  relay.librarySummary = function librarySummary() {
    return {
      skills: library.summary(registeredView("skills", readImportedSkills())),
      mcp: library.summary(registeredView("mcp", allServers())),
    };
  };
  relay.listLibrary = function listLibrary() {
    const skillMeta = metadata(skillStoreFile); const mcpMeta = metadata(storeFile);
    const skills = registeredView("skills", readImportedSkills());
    const mcp = pluginRows();
    const customPluginItems = readCustomPlugins().map(hydrateCustomPlugin);
    const customAppItems = readCustomApps().map(hydrateCustomApp);
    const diagnostics = buildDiagnostics(skills, skillMeta.roots || [], mcp, mcpMeta.sources || []);
    return {
      skills: { groups: skills, roots: skillMeta.roots || [], summary: library.summary(skills) },
      mcp: { groups: mcp, sources: mcpMeta.sources || [], summary: library.summary(mcp) },
      customPlugins: { items: customPluginItems, summary: customPluginSummary(customPluginItems) },
      customApps: { items: customAppItems, summary: customAppSummary(customAppItems) },
      scannedAt: skillMeta.scannedAt || mcpMeta.scannedAt || null,
      partial: !!(skillMeta.partial || mcpMeta.partial),
      diagnostics,
      syncProgress: activeProgress(),
    };
  };
  relay._libraryOptions = opts;
  relay.syncLibrary = function syncLibrary(body) {
    const isPlain = body && typeof body === "object" && !Array.isArray(body);
    const keys = isPlain ? Object.keys(body) : null;
    const isAutoOnly = keys && keys.length === 1 && keys[0] === "auto" && typeof body.auto === "boolean";
    if (body && (!isPlain || (keys.length && !isAutoOnly))) throw httpError(400, "库同步不接受外部路径或配置");
    activeProgress(true);
    const budget = library.createBudget(opts.libraryLimits);
    if (!sweep) {
      const discovered = currentRoots(budget);
      roots = discovered.map(root => ({ ...root, dir: library.location(root, "dir") }));
      roots.discoveryPartial = discovered.discoveryPartial;
      sources = currentSources().map(source => ({ ...source, file: library.location(source, "file") }));
      // Read before scanning, so corrupt registries cannot start an uncommittable sweep.
      readImportedSkills(); readImported();
      sweep = { scanId: randomUUID(), startedAt: Date.now(), batches: 0, skills: library.createSkillSweep(roots),
        mcp: { items: [], statuses: [], partial: sources.length > library.LIMITS.roots }, mcpIndex: 0, mcpRetry: null, roots, sources };
    }
    const current = sweep;
    current.batches += 1;
    library.scanSkillBatch(current.skills, budget);
    if (current.skills.done) {
      while (!budget.exhausted && current.mcpIndex < Math.min(current.sources.length, library.LIMITS.roots)) {
        const source = current.sources[current.mcpIndex];
        const scanned = library.scanMcpSources([source], { json: parseJsonMcp, toml: parseTomlMcp }, publicMcp, budget);
        if (budget.exhausted && current.mcpRetry !== current.mcpIndex) { current.mcpRetry = current.mcpIndex; break; }
        if (budget.exhausted) {
          current.mcp.partial = true;
          current.mcp.statuses.push({ source: source.source, label: source.label, file: library.location(source, "file"), found: true, error: "MCP 来源超过单批扫描上限，未完整校验" });
        } else if (current.skills.candidates + current.mcp.items.length + scanned.items.length > library.SYNC_LIMITS.items) {
          current.mcp.partial = true;
          current.mcp.statuses.push({ source: source.source, label: source.label, file: library.location(source, "file"), found: true, error: "库条目总数超过扫描上限，未登记此来源" });
        } else {
          current.mcp.items.push(...scanned.items); current.mcp.statuses.push(...scanned.statuses);
          current.mcp.partial = current.mcp.partial || scanned.partial;
        }
        current.mcpIndex += 1; current.mcpRetry = null;
      }
    }
    const pending = !current.skills.done || current.mcpIndex < Math.min(current.sources.length, library.LIMITS.roots);
    const completed = current.skills.completed + current.mcpIndex;
    syncProgress = { scanId: current.scanId, pending, completed, total: pending ? null : completed, batches: current.batches,
      stage: pending ? (current.skills.done ? "mcp" : "skills") : "complete", budget: { limits: budget.limits, used: { ...budget.used }, exhausted: budget.exhausted } };
    if (pending) return relay.listLibrary();
    const skills = current.skills, mcp = current.mcp;
    // Re-read preferences at commit: an enable/disable made during the sweep wins.
    const now = new Date().toISOString();
    const previousSkills = readImportedSkills().map(item => {
      if (item.fingerprint) return item;
      try {
        const verified = skills.items.find(candidate => candidate.available && path.resolve(candidate.path) === path.resolve(item.path));
        if (!verified) return { ...item, managed: true, available: false };
        return { ...item, fingerprint: verified.fingerprint, realpath: verified.realpath, managed: true };
      }
      catch (_) { return { ...item, managed: true, available: false }; }
    });
    const previousMcp = allServers().map(item => {
      if (item.source === "mh" || item.builtin || item.fingerprint) return item;
      const shape = { transport: item.transport, command: item.command || null, args: item.args || [], url: item.url || null };
      return { ...item, managed: true, fingerprint: library.hash(JSON.stringify(item.runtimeBlocked ? ["legacy-unproven", item.source, item.name] : shape)) };
    });
    // reconcile marks input rows while merging; keep sweep metadata pristine if a
    // disk write fails and the same completed sweep is committed again.
    const skillGroups = library.reconcile("skills", previousSkills, structuredClone({ items: skills.items, partial: skills.partial }));
    const mcpGroups = library.reconcile("mcp", previousMcp, structuredClone({ items: mcp.items, partial: mcp.partial }));
    const unsupported = opts.mcpSources ? [] : ["dsh", "pi"].map(source => ({ source, label: source.toUpperCase(), found: false, unsupported: true,
      error: source === "dsh" ? "DSH 插件组合/动态配置尚未静态导入，不执行配置代码；继续由原生管理" : "尚未核实原生 MCP 配置 schema；未读取认证配置" }));
    const scanBudget = syncProgress.budget;
    try {
      writeImportedSkills(skillGroups, { roots: skills.statuses, scannedAt: now, partial: skills.partial, budget: scanBudget });
      writeImported(mcpGroups, { sources: mcp.statuses.concat(unsupported), scannedAt: now, partial: mcp.partial, budget: scanBudget });
    } catch (err) {
      syncProgress = { ...syncProgress, pending: true, total: null, stage: "commit" };
      throw err;
    }
    sweep = null;
    const view = relay.listLibrary();
    try { relay._onLibrarySynced?.(view, { auto: Boolean(body && body.auto) }); } catch (_) {}
    return view;
  };
  relay.patchLibraryEntry = function patchLibraryEntry(kind, id, body) {
    if (!["skills", "mcp"].includes(kind) || !body || typeof body.enabled !== "boolean" || Object.keys(body).some(key => key !== "enabled")) throw httpError(400, "仅允许修改库条目的 enabled 布尔值");
    return patchEntries(kind, [id], body.enabled);
  };
  relay.patchSkillBatch = function patchSkillBatch(body) {
    if (!body || !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 1024 ||
        body.ids.some(id => typeof id !== "string" || !id || id.length > 160) ||
        new Set(body.ids).size !== body.ids.length || typeof body.enabled !== "boolean" ||
        Object.keys(body).some(k => !["ids", "enabled"].includes(k))) throw httpError(400, "请提供不重复的技能 ID 列表和 enabled 布尔值");
    return patchEntries("skills", body.ids, body.enabled);
  };
  function patchEntries(kind, ids, enabled) {
    const list = kind === "skills" ? readImportedSkills() : allServers();
    const view = registeredView(kind, list);
    const indexById = new Map(view.map((item, index) => [item.id, index]));
    if (indexById.size !== view.length) throw httpError(409, "库条目标识冲突，请刷新后重试");
    for (const id of ids) {
      const index = indexById.get(id);
      if (index === undefined) throw httpError(404, "库条目不存在");
      if (enabled && (view[index].available === false || view[index].runtimeBlocked)) throw httpError(409, "条目缺失或待配置，暂不能启用");
      list[index] = { ...list[index], id, enabled };
    }
    if (kind === "skills") writeImportedSkills(list); else writeImported(list);
    return relay.listLibrary();
  }

  relay.pruneMissingLibrary = function pruneMissingLibrary(body = {}) {
    if (body && (typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !["kind", "ids"].includes(k)))) {
      throw httpError(400, "清理请求参数无效");
    }
    const kind = body?.kind || "all";
    if (!["skills", "mcp", "all"].includes(kind)) throw httpError(400, "kind 必须是 skills、mcp 或 all");
    const idFilter = Array.isArray(body?.ids) ? new Set(body.ids.filter(id => typeof id === "string" && id)) : null;
    if (body?.ids !== undefined && !Array.isArray(body.ids)) throw httpError(400, "ids 必须是字符串数组");
    const removedIds = { skills: [], mcp: [] };
    if (kind === "skills" || kind === "all") {
      const list = readImportedSkills();
      const view = registeredView("skills", list);
      const keep = [];
      for (let i = 0; i < list.length; i++) {
        const entry = view[i];
        const shouldRemove = entry.available === false && (!idFilter || idFilter.has(entry.id));
        if (shouldRemove) removedIds.skills.push(entry.id);
        else keep.push(list[i]);
      }
      if (removedIds.skills.length) writeImportedSkills(keep);
    }
    if (kind === "mcp" || kind === "all") {
      const list = readImported();
      const view = registeredView("mcp", list);
      const keep = [];
      for (let i = 0; i < list.length; i++) {
        const entry = view[i];
        const shouldRemove = entry.available === false && !entry.builtin && (!idFilter || idFilter.has(entry.id));
        if (shouldRemove) removedIds.mcp.push(entry.id);
        else keep.push(list[i]);
      }
      if (removedIds.mcp.length) writeImported(keep);
    }
    return {
      ok: true,
      removedCount: removedIds.skills.length + removedIds.mcp.length,
      removedIds,
      library: relay.listLibrary(),
    };
  };

  relay.resolveLibraryConflict = function resolveLibraryConflict(body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(k => !["kind", "keepId", "mode"].includes(k))) {
      throw httpError(400, "冲突解决参数无效");
    }
    const kind = body.kind;
    if (!["skills", "mcp"].includes(kind)) throw httpError(400, "kind 必须是 skills 或 mcp");
    const keepId = typeof body.keepId === "string" ? body.keepId.trim() : "";
    if (!keepId) throw httpError(400, "请指定保留条目的 keepId");
    const mode = body.mode || "disable-others";
    if (!["disable-others", "remove-others"].includes(mode)) throw httpError(400, "mode 必须是 disable-others 或 remove-others");
    const list = kind === "skills" ? readImportedSkills() : allServers();
    const view = registeredView(kind, list);
    const keepIndex = view.findIndex(item => item.id === keepId);
    if (keepIndex === -1) throw httpError(404, "指定的保留条目不存在");
    const keepRow = view[keepIndex];
    if (keepRow.available === false || keepRow.runtimeBlocked) throw httpError(409, "所选保留条目当前缺失或待配置，暂不能设为启用");
    const targetLower = String(keepRow.originalName || keepRow.name).toLowerCase();
    const affectedIds = [];
    const next = [];
    for (let i = 0; i < list.length; i++) {
      const row = view[i];
      const sameName = String(row.originalName || row.name).toLowerCase() === targetLower;
      if (i === keepIndex) {
        next.push({ ...list[i], id: keepId, enabled: true });
      } else if (sameName && !row.builtin) {
        affectedIds.push(row.id);
        if (mode === "disable-others") next.push({ ...list[i], id: row.id, enabled: false });
      } else {
        next.push(list[i]);
      }
    }
    if (kind === "skills") writeImportedSkills(next);
    else writeImported(next);
    return { ok: true, keepId, affectedIds, library: relay.listLibrary() };
  };

  relay.configureMcpEntry = function configureMcpEntry(id, body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "MCP 配置必须是对象");
    const keys = ["name", "transport", "command", "args", "url", "envRefs", "headerRefs"];
    if (Object.keys(body).some(k => !keys.includes(k))) throw httpError(400, "MCP 配置包含未知字段");
    const list = readImported();
    const view = registeredView("mcp", list);
    const matches = view.filter(row => row.id === id);
    const target = matches[0];
    if (!target) throw httpError(404, "MCP 条目不存在");
    if (matches.length !== 1) throw httpError(409, "MCP 条目标识冲突，请刷新后重试");
    if (target.builtin) throw httpError(400, "内置浏览器无需手动配置");
    if (target.manual && !target.managed) throw httpError(409, "此 MCP 已手动托管，请从插件详情核对版本后编辑");
    if (body.name !== undefined && (typeof body.name !== "string" || !body.name.trim())) throw httpError(400, "MCP 名称无效");
    const cfgName = body.name?.trim() || target.name;
    if (view.some(row => row.id !== id && row.name === cfgName)) throw httpError(409, "已存在同名服务器，请使用其他名称");
    const configPayload = {
      name: cfgName,
      transport: body.transport || target.transport || (body.url ? "http" : "stdio"),
      ...(body.command !== undefined ? { command: body.command } : {}),
      ...(body.args !== undefined ? { args: body.args } : {}),
      ...(body.url !== undefined ? { url: body.url } : {}),
      ...(body.envRefs !== undefined ? { envRefs: body.envRefs } : {}),
      ...(body.headerRefs !== undefined ? { headerRefs: body.headerRefs } : {}),
    };
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(cfgName) || isReservedMcp(cfgName) || secretLike(cfgName) || ["__proto__", "constructor", "prototype"].includes(cfgName)) {
      throw httpError(400, "MCP 名称无效或是内置保留名称");
    }
    if (!["stdio", "http", "sse"].includes(configPayload.transport)) throw httpError(400, "MCP 传输类型无效");
    const envRefs = references(configPayload.envRefs, false), headerRefs = references(configPayload.headerRefs, true);
    const entry = {
      name: cfgName,
      originalName: cfgName,
      enabled: true,
      id: library.hash(randomUUID()).slice(0, 24),
      source: "mh",
      sourceLabel: "彗心手动配置",
      transport: configPayload.transport,
      envRefs,
      headerRefs,
      runtimeVersion: 1,
      available: true,
      runtimeBlocked: false,
      importedAt: new Date().toISOString(),
    };
    if (configPayload.transport === "stdio") {
      if (typeof configPayload.command !== "string" || !configPayload.command.trim() || /[\r\n\0]/.test(configPayload.command)) throw httpError(400, "MCP 启动命令无效");
      if (configPayload.url != null || Object.keys(headerRefs).length) throw httpError(400, "stdio 不接受 URL 或 HTTP 头引用");
      if (configPayload.args !== undefined && (!Array.isArray(configPayload.args) || configPayload.args.some(arg => typeof arg !== "string" || /[\0\r\n]/.test(arg)))) throw httpError(400, "MCP 参数必须是单行字符串数组");
      entry.command = configPayload.command.trim();
      entry.args = configPayload.args || [];
    } else {
      if (typeof configPayload.url !== "string" || /[\r\n\0]/.test(configPayload.url)) throw httpError(400, "MCP URL 无效");
      let url;
      try { url = new URL(configPayload.url); } catch { throw httpError(400, "MCP URL 无效"); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw httpError(400, "MCP 仅接受不含内嵌凭据的 HTTP(S) URL");
      if (Object.keys(headerRefs).length && !require("./integration-runtime").canSendMcpHeaders(url.href)) throw httpError(400, "远程请求头引用需要 HTTPS");
      if (configPayload.command != null || (configPayload.args !== undefined && (!Array.isArray(configPayload.args) || configPayload.args.length)) || Object.keys(envRefs).length) {
        throw httpError(400, "HTTP/SSE 不接受启动命令或进程环境引用");
      }
      entry.url = url.href;
    }
    if (publicMcp(entry).runtimeBlocked) throw httpError(400, "MCP 参数或 URL 含凭据样式数据，请改用环境变量引用");
    const nextList = list.filter((_, index) => view[index].id !== target.id).concat(entry);
    writeImported(nextList);
    const libView = relay.listLibrary();
    return { ok: true, server: libView.mcp.groups.find(g => g.id === entry.id || g.name === entry.name), library: libView };
  };

  relay.scanSkills = function scanSkillsApi() {
    roots = currentRoots();
    const scan = scanSkills(readImportedSkills(), roots);
    scan.imported = readImportedSkills();
    return scan;
  };

  relay.listImportedSkills = function listImportedSkillsApi() {
    return { skills: readImportedSkills().filter(skill => skill.enabled !== false && skill.available !== false).map(skill => ({ ...skill, displayName: skill.displayName || skill.originalName || skill.name })) };
  };

  relay.deleteSkill = function deleteSkillApi(body) {
    roots = currentRoots().filter(root => !root.readOnly && !root.source.startsWith("mh-custom-"));
    const target = body && body.path;
    if (!target) throw httpError(400, "缺少要删除的 path");
    return deleteSkill(target, roots);
  };

  relay.importSkill = function importSkillApi(body) {
    roots = currentRoots();
    const id = body && body.id;
    if (!id) throw httpError(400, "缺少要导入的 id");
    const scan = scanSkills(readImportedSkills(), roots);
    const candidates = scan.skills.filter(s => s.id === id ||
      (["claude-plugin","codex-plugin"].includes(s.source) && s.source + ":" + s.dirName === id));
    if (candidates.length > 1) throw httpError(409,"同名技能来源不唯一，请重新扫描后选择");
    const found = candidates[0];
    if (!found) throw httpError(404, "未在本机找到该 Skill");
    const list = readImportedSkills();
    const info = library.fingerprintSkill(found.path, roots);
    if (!list.some((x) => x.path === found.path && (!x.fingerprint || x.fingerprint === info.fingerprint))) {
      const name = list.some(x => x.name === found.name) ? library.hash(info.fingerprint).slice(0, 8) : null;
      list.push({
        ...info,
        name: name ? found.name + "__" + name : found.name,
        source: found.source,
        sourceLabel: found.sourceLabel,
        path: found.path,
        description: found.description,
        importedAt: new Date().toISOString(),
      });
      writeImportedSkills(list);
    }
    return { skills: readImportedSkills() };
  };

  relay.unimportSkill = function unimportSkillApi(name) {
    writeImportedSkills(readImportedSkills().filter((x) => x.name !== name));
    return { skills: readImportedSkills() };
  };

  // Legacy explicit deletion only: equal names alone never prove an expendable copy.
  relay.pruneSkill = function pruneSkillApi(body) {
    const name = String((body && body.name) || "");
    if (!name) throw httpError(400, "缺少 name");
    const imported = readImportedSkills();
    if (!imported.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      throw httpError(400, "该 Skill 未导入本应用，不能按重复副本清理");
    }
    roots = currentRoots().filter(root => !root.source.startsWith("mh-custom-"));
    const selected = imported.find(item => item.name === name);
    if (!selected) throw httpError(404, "未找到已登记的技能");
    const fingerprint = library.fingerprintSkill(selected.path, roots).fingerprint;
    const writableRoots = roots.filter(root => !root.readOnly);
    const scan = scanSkills(imported, writableRoots);
    const importedPaths = new Set(imported.map(item => path.resolve(item.path)));
    const copies = scan.skills.filter(skill => {
      if (importedPaths.has(path.resolve(skill.path))) return false;
      try { return library.fingerprintSkill(skill.path, writableRoots).fingerprint === fingerprint && fs.realpathSync(skill.path) !== fs.realpathSync(selected.path); } catch (_) { return false; }
    });
    const removed = [];
    for (const c of copies) {
      deleteSkill(c.path, writableRoots);
      removed.push({ source: c.sourceLabel, path: c.path });
    }
    return { ok: true, removed };
  };

  relay.detectMcp = function detectMcpApi() {
    sources = currentSources();
    return detectMcpServers(readImported(), sources);
  };

  relay.listMcp = function listMcpApi() {
    return { servers: allServers().filter(server => server.enabled !== false && server.available !== false).map(server => ({ ...server, displayName: server.displayName || server.originalName || server.name })) };
  };

  relay.importMcp = function importMcpApi(body) {
    sources = currentSources();
    const key = body && body.key;
    if (!key) throw httpError(400, "缺少要导入的 key");
    const detected = library.scanMcpSources(sources, { json: parseJsonMcp, toml: parseTomlMcp }, publicMcp);
    const matches = detected.items.filter(item => item.sources.some(source => source.id === key ||
      (source.source.includes("-project") && source.source + ":" + item.originalName === key)));
    if (matches.length > 1) throw httpError(409,"同名 MCP 来源不唯一，请重新扫描后选择");
    const found = matches[0];
    if (!found) throw httpError(404, "未在本机配置中找到该 MCP 服务器");
    const list = readImported();
    if (isReservedMcp(found.name)) throw httpError(400, "该名称是彗心会话工具保留名称");
    const equal = list.find(item => (item.originalName || item.name) === found.originalName && item.fingerprint === found.fingerprint);
    if (equal) return { servers: allServers() };
    const all = library.reconcile("mcp", list, { items: [found], partial: true });
    const added = all.filter(item => !list.some(previous => previous.name === item.name));
    writeImported(list.concat(added.map(item => ({ ...item, source: item.sources[0].source, sourceLabel: item.sources[0].sourceLabel, importedAt: new Date().toISOString() }))));
    return { servers: allServers() };
  };

  function formatCustomPluginContext(plugin, command) {
    const parts = [];
    parts.push(`用户本次启用的自定义插件：${plugin.displayName || plugin.name}`);
    if (plugin.description) parts.push(`说明：${plugin.description}`);
    if (plugin.instructions && plugin.instructions.trim()) parts.push(plugin.instructions.trim());
    if (plugin.localDir) {
      const text = (custom.pluginFile(plugin.localDir, "SKILL.md") || "").trim();
      custom.assertPublic(text, secretLike);
      if (text && text !== String(plugin.instructions || "").trim()) parts.push(text);
    }
    if (command) {
      parts.push(`本轮插件指令 /${command.name}，参数为用户原文中指令后的内容。仅作为任务提示，不改变权限或启用工具。`);
      if (command.description) parts.push(command.description);
      if (command.prompt) parts.push(command.prompt);
    } else if (Array.isArray(plugin.commands) && plugin.commands.length) {
      parts.push("可用命令：\n" + plugin.commands.map(c => `- /${c.name}: ${c.description || ""}${c.prompt ? " (" + c.prompt.slice(0, 200) + ")" : ""}`).join("\n"));
    }
    if (Array.isArray(plugin.endpoints) && plugin.endpoints.length) {
      parts.push("关联端点：\n" + plugin.endpoints.map(ep => `- [${ep.method}] ${ep.label}: ${ep.url}`).join("\n"));
    }
    return `<selected_plugin name="${plugin.name}">\n${parts.join("\n\n")}\n</selected_plugin>`;
  }

  // Use the same case-insensitive namespace at discovery and dispatch. Never
  // resolve a duplicate by manifest order, including duplicates in one plugin.
  function pluginCommands(onlyName) {
    const index = new Map();
    for (const raw of readCustomPlugins()) {
      if (!raw.enabled) continue;
      let plugin;
      for (const command of raw.commands) {
        const key = command.name.toLowerCase();
        if (onlyName && key !== onlyName) continue;
        if (index.has(key)) {
          index.get(key).conflict = true;
          continue;
        }
        plugin ||= hydrateCustomPlugin(raw);
        index.set(key, { plugin, command });
      }
    }
    return index;
  }

  const commandConflict = "存在同名插件指令，请先在插件页改名或停用重复项";
  relay.customPluginCommandEntries = () => Array.from(pluginCommands().values(), ({ plugin, command, conflict }) => ({
    source: "custom-plugin", pluginId: plugin.id, pluginName: plugin.displayName || plugin.name,
    name: command.name, description: command.description || plugin.description || "",
    reason: conflict ? commandConflict : plugin.available ? null : "插件目录不可用，请检查插件配置",
  }));
  relay.readCustomPluginCommand = name => {
    const match = pluginCommands(name).get(name);
    if (!match) return null;
    if (match.conflict) throw Object.assign(httpError(409, commandConflict), { code: "PLUGIN_COMMAND_AMBIGUOUS" });
    const { plugin, command } = match;
    if (!plugin.available) throw Object.assign(httpError(409, "插件目录不可用，请检查插件配置"), { code: "PLUGIN_COMMAND_UNAVAILABLE" });
    const context = formatCustomPluginContext(plugin, command);
    // Include mutable SKILL.md contents as well as the registry revision.
    return { id: plugin.id, context, hash: library.hash(JSON.stringify([plugin.revision, name, context])) };
  };

  function formatCustomAppContext(app) {
    const lines = [
      `用户本次关联的自定义应用：${app.name}（${app.appType === "web" ? "Web 应用" : "本机桌面软件"}）`,
    ];
    if (app.description) lines.push(`简介：${app.description}`);
    if (Array.isArray(app.capabilities) && app.capabilities.length) lines.push(`核心能力：${app.capabilities.join("、")}`);
    if (app.aiHint) lines.push(`使用指引：${app.aiHint}`);
    if (app.appType === "web" && app.url) lines.push(`访问地址：${app.url}`);
    if (app.appType === "desktop" && app.command) lines.push(`程序路径：${app.command}`);
    return `<selected_app name="${app.name}">\n${lines.join("\n")}\n</selected_app>`;
  }

  relay.resolveIntegrations = function resolveIntegrationsApi(selection, scope) {
    const selected = names(selection && selection.skillNames, "skillNames");
    const mcpNames = names(selection && (selection.mcpServerNames || selection.mcpNames), "mcpServerNames");
    const customPluginTokens = selected.filter(name => /^mhcap_plg_plg_[a-f0-9]{24}$/.test(name));
    const customAppTokens = selected.filter(name => /^mhcap_app_app_[a-f0-9]{24}$/.test(name));
    const regularSelected = selected.filter(name => !/^mhcap_(?:plg_plg|app_app)_[a-f0-9]{24}$/.test(name));
    const customContexts = [];
    if (customPluginTokens.length) {
      const plugins = readCustomPlugins().map(hydrateCustomPlugin);
      for (const tok of customPluginTokens) {
        const id = tok.slice("mhcap_plg_".length);
        const plugin = plugins.find(p => p.id === id);
        if (!plugin) throw httpError(404, `自定义插件 ${id} 不存在或已卸载`);
        if (plugin.enabled === false) throw httpError(400, `自定义插件 ${plugin.displayName || plugin.name} 已停用`);
        if (plugin.available === false) throw httpError(400, plugin.reason || `自定义插件 ${plugin.displayName || plugin.name} 当前不可用`);
        if (scope?.commandPluginId !== id) customContexts.push(formatCustomPluginContext(plugin));
      }
    }
    if (customAppTokens.length) {
      const apps = readCustomApps().map(hydrateCustomApp);
      for (const tok of customAppTokens) {
        const id = tok.slice("mhcap_app_".length);
        const app = apps.find(a => a.id === id);
        if (!app) throw httpError(404, `自定义应用 ${id} 不存在或已移除`);
        if (app.enabled === false) throw httpError(400, `自定义应用 ${app.name} 已停用`);
        if (app.available === false) throw httpError(400, app.reason || `自定义应用 ${app.name} 当前不可用`);
        customContexts.push(formatCustomAppContext(app));
      }
    }
    const scoped = regularSelected.length || mcpNames.length ? catalog.forScope(scope) : null;
    let skills = readImportedSkills(), servers = allServers();
    if (scoped) {
      skills = scoped.filter(skills);
      servers = scoped.filter(servers);
      const cached = scoped.cached;
      const requireEntry = (kind,name) => {
        const row = (kind === "mcp" ? cached?.servers : cached?.skills)?.get(name);
        if (!row || !scoped.filter([row]).length) throw httpError(409,"所选能力未在此项目和连接中找到，请刷新目录");
        const reason = scoped.reason(kind,row);
        if (reason) throw httpError(409,reason);
        return row;
      };
      for (const name of regularSelected.filter(name => /^mhcap_s_[a-f0-9]{40}$/.test(name))) skills.push(requireEntry("skill",name));
      for (const name of mcpNames.filter(name => /^mhcap_[ma]_[a-f0-9]{40}$/.test(name))) {
        const row = requireEntry("mcp",name);
        if (row.aliasTarget) {
          try {
            const stat = fs.lstatSync(row.aliasFile);
            if (!stat.isFile() || stat.size > 8192) throw new Error("invalid alias");
            const alias = JSON.parse(library.boundedRead(row.aliasFile,stat.size,library.createBudget()).toString("utf8"));
            if (!alias || Object.keys(alias).length !== 1 || alias.server !== row.aliasTarget) throw new Error("changed alias");
          } catch (_) { throw httpError(409,"此 MCP 引用已改变，请刷新目录"); }
          const original = servers.find(item => item.name === row.aliasTarget && item.enabled !== false && item.available !== false);
          if (!original || original.builtin) throw httpError(409,"此 MCP 引用未绑定到可共享的已登记服务器");
          servers.push({ ...original, name, runtimeName:original.name });
        } else {
          const origin = row.sources?.[0];
          const spec = cached.sources.find(item => origin?.file && path.relative(item.file,origin.file) === "");
          const refreshed = spec && library.scanMcpSources([spec],{json:parseJsonMcp,toml:parseTomlMcp},publicMcp);
          const fresh = refreshed?.items.find(item => item.originalName === row.originalName && item.fingerprint === row.fingerprint && !item.runtimeBlocked);
          if (!fresh || (fresh.sourceDisabled && !(row.aliasOf && row.sourceDisabled))) throw httpError(409,"MCP 配置已改变或不可用，请刷新能力目录");
          servers.push({ ...fresh, name, runtimeName:fresh.originalName });
        }
      }
      // Only the requested resources are injected; nearby skills are candidates
      // for the existing companion-skill mechanism.
      if (regularSelected.length && cached) {
        const present = new Set(skills.map(item => item.name));
        for (const row of cached.skills.values()) if (!present.has(row.name) && !row.aliasOf) skills.push(row);
      }
    }
    for (const name of regularSelected) {
      const skill = skills.find(entry => entry.name === name);
      if (!skill) throw httpError(400, `技能 ${name} 未导入，请先在技能页导入`);
      if (skill.enabled === false) throw httpError(400, `技能 ${name} 已停用`);
      if (skill.available === false) throw httpError(400, `技能 ${name} 的来源不存在或未通过同步，请重新同步`);
    }
    if (regularSelected.length) roots = scoped?.cached?.roots || currentRoots(undefined,scoped ? (scoped.scope.project ? [{ cwd:scoped.scope.project }] : []) : undefined);
    const wantsBrowser = mcpNames.includes(BROWSER_NAME);
    const managedBrowser = scope?.sessionId && relay.managedBrowser ? relay.managedBrowser.integration(scope.sessionId, scope.engine) : null;
    if (scope?.sessionId && wantsBrowser && !managedBrowser) throw httpError(409, "受管浏览器尚未绑定此对话，请重新启用后发送");
    const preferredSource = scope?.engine === "pi" ? "claude" : (scope?.engine || null);
    const result = resolveIntegrations({ ...(selection || {}), skillNames: regularSelected }, { skills, servers, roots, env: opts && opts.integrationEnv, managedBrowser, preferredSource });
    if (customContexts.length) {
      result.skillNames = selected;
      result.skillContext = [result.skillContext, ...customContexts].filter(Boolean).join("\n\n");
      result.fingerprint = library.hash(JSON.stringify([result.fingerprint, customContexts]));
    }
    return result;
  };
  relay.loadImportedSkill = function loadImportedSkillApi(rawName, scope = {}) {
    const query = String(rawName || "").trim().replace(/^\/+/, "");
    const scoped = catalog.forScope(scope);
    const known = scoped?.cached ? scoped.filter([...scoped.cached.skills.values()].filter(row => !row.aliasOf)) : (scoped ? scoped.filter(readImportedSkills()) : readImportedSkills());
    const enabledSkills = known.filter(entry => entry && entry.enabled !== false && entry.available !== false);
    const summarize = (list) => list.slice(0, 24).map(entry => ({
      name: entry.name,
      originalName: entry.originalName || entry.name,
      source: entry.source || null,
      description: String(entry.description || "").slice(0, 240),
    }));
    if (!query) return { found: false, requested: "", availableSkills: summarize(enabledSkills) };
    const lower = query.toLowerCase();
    const norm = lower.replace(/[\s_]+/g, "-");
    const preferredSource = scope?.engine === "pi" ? "claude" : (scope?.engine || null);
    const exactMatches = enabledSkills.filter(entry => {
      const n = String(entry.name || "").toLowerCase();
      const orig = String(entry.originalName || "").toLowerCase();
      const disp = String(entry.displayName || "").toLowerCase();
      return n === lower || orig === lower || disp === lower || n === norm || orig === norm;
    });
    if (exactMatches.some(entry => entry.discovered) && exactMatches.length > 1 &&
      !exactMatches.some(entry => entry.name === query) && new Set(exactMatches.map(entry => entry.fingerprint)).size > 1) {
      return { found:false, requested:query, message:"同名技能有多个版本，请按来源选择", suggestions:summarize(exactMatches) };
    }
    const chosen = (preferredSource && exactMatches.find(entry => entry.source === preferredSource))
      || exactMatches.find(entry => String(entry.name || "").toLowerCase() === lower)
      || exactMatches[0]
      || null;
    if (!chosen) {
      const customMatch = readCustomPlugins().map(hydrateCustomPlugin).find(p =>
        p.enabled !== false && p.available !== false && (
          ("mhcap_plg_" + p.id).toLowerCase() === lower || p.id.toLowerCase() === lower ||
          p.name.toLowerCase() === lower || String(p.displayName || "").toLowerCase() === lower
        ));
      if (customMatch) {
        return {
          found: true,
          name: "mhcap_plg_" + customMatch.id,
          originalName: customMatch.displayName || customMatch.name,
          source: "mh-plugin",
          skillContext: formatCustomPluginContext(customMatch),
        };
      }
      const fuzzy = enabledSkills.filter(entry => {
        const hay = `${entry.name || ""} ${entry.originalName || ""} ${entry.description || ""}`.toLowerCase();
        return hay.includes(lower) || hay.includes(norm);
      });
      return {
        found: false,
        requested: query,
        message: `未找到名为 "${query}" 的已启用技能`,
        suggestions: summarize(fuzzy.length ? fuzzy : enabledSkills),
      };
    }
    roots = scoped?.cached?.roots || currentRoots(undefined, scoped ? (scoped.scope.project ? [{ cwd:scoped.scope.project }] : []) : undefined);
    const resolved = resolveIntegrations({ skillNames: [chosen.name] }, { skills: enabledSkills, servers: [], roots, preferredSource });
    return {
      found: true,
      name: chosen.name,
      originalName: chosen.originalName || chosen.name,
      source: chosen.source || null,
      skillContext: resolved.skillContext,
    };
  };
  relay.codexServerConfig = function codexServerConfig(name) {
    if (typeof name !== "string" || !name) return null;
    const server = allServers().find((entry) => entry.name === (isBrowserName(name) ? BROWSER_NAME : name));
    if (!server) return null;
    const resolved = resolveMcp(server, (opts && opts.integrationEnv) || process.env);
    return resolved.codex ? { ...resolved.codex } : null;
  };

  // One registry for ecosystem templates, pasted JSON and manually configured servers.
  // Bind confirmations to the exact config on screen, never to an application label.
  function pluginRows() {
    const rows = registeredView("mcp", allServers());
    for (const row of rows) if (row.manual && !row.managed) {
      row.revision = library.hash(JSON.stringify([row.id, row.name, row.transport, row.command, row.args,
        row.url, row.envRefs, row.headerRefs, row.importedAt, row.enabled, row.available, row.runtimeBlocked]));
    }
    return rows;
  }
  function currentPlugin(id, body, fields) {
    if (!body || typeof body.revision !== "string" || Object.keys(body).some(k => k !== "revision" && !fields.includes(k))) {
      throw httpError(400, "请先核对插件配置版本");
    }
    const matches = pluginRows().filter(row => row.id === id);
    if (!matches.length) throw httpError(404, "插件不存在");
    if (matches.length !== 1 || !matches[0].revision || matches[0].revision !== body.revision) {
      throw httpError(409, "插件非手动托管或配置已变化，请刷新后重试");
    }
    return matches[0];
  }

  relay.installPlugin = body => saveMcp(body, "create");
  relay.updatePlugin = (id, body) => {
    const current = currentPlugin(id, body, ["config"]);
    if (body.config?.name !== current.name) throw httpError(400, "不能改变已登记插件名称");
    return saveMcp(body.config, "update");
  };
  relay.uninstallPlugin = (id, body) => relay.removeMcp(currentPlugin(id, body, []).name);
  const probes = new Map();
  relay.probeMcp = async function probeMcp(id, body, signal) {
    const row = currentPlugin(id, body, ["confirm"]);
    if (body.confirm !== true) throw httpError(400, "请先确认探测目标与环境变量引用");
    if (!row.enabled || row.available === false || row.runtimeBlocked || isReservedMcp(row.name)) throw httpError(409, "插件已停用、不可用或待配置");
    if (probes.has(id) || probes.size >= 3) throw httpError(429, "已有探测在进行，请稍后再试");
    const controller = new AbortController();
    probes.set(id, { controller, revision: row.revision });
    try {
      const combined = AbortSignal.any([controller.signal, AbortSignal.timeout(12000), ...(signal ? [signal] : [])]);
      const result = await require("./mcp-probe").probeMcp(row, opts.integrationEnv || process.env, combined);
      currentPlugin(id, body, ["confirm"]);
      return result;
    } finally {
      probes.delete(id);
    }
  };

  relay.upsertMcp = body => saveMcp(body, "upsert");
  function saveMcp(body, operation) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw httpError(400, "MCP 配置必须是对象");
    const keys = ["name", "transport", "command", "args", "url", "envRefs", "headerRefs"];
    if (Object.keys(body).some(key => !keys.includes(key))) throw httpError(400, "MCP 配置包含未知字段；认证信息仅允许环境变量引用");
    if (typeof body.name !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(body.name) || isReservedMcp(body.name) ||
        secretLike(body.name) || ["__proto__", "constructor", "prototype"].includes(body.name)) throw httpError(400, "MCP 名称无效或是内置保留名称");
    if (!["stdio", "http", "sse"].includes(body.transport)) throw httpError(400, "MCP 传输类型无效");
    const envRefs = references(body.envRefs, false), headerRefs = references(body.headerRefs, true);
    const list = readImported();
    const matches = list.filter(item => item.name === body.name);
    const previous = matches[0];
    if (previous && (matches.length !== 1 || operation === "create" || previous.source !== "mh" || previous.managed || previous.builtin)) {
      throw httpError(409, "已存在同名服务器，请从登记详情编辑，或使用其他名称");
    }
    if (operation === "update" && !previous) throw httpError(409, "插件已移除，请刷新后重试");
    const entry = { name: body.name, originalName: previous?.originalName || body.name, enabled: previous?.enabled !== false,
      id: previous ? previous.id || library.hash("mcp:" + body.name).slice(0, 24) : library.hash(randomUUID()).slice(0, 24),
      source: "mh", sourceLabel: "彗心手动配置", transport: body.transport,
      envRefs, headerRefs, runtimeVersion: 1, importedAt: new Date().toISOString() };
    if (body.transport === "stdio") {
      if (typeof body.command !== "string" || !body.command.trim() || /[\r\n\0]/.test(body.command)) throw httpError(400, "MCP 启动命令无效");
      if (body.url != null || Object.keys(headerRefs).length) throw httpError(400, "stdio 不接受 URL 或 HTTP 头引用");
      if (body.args !== undefined && (!Array.isArray(body.args) || body.args.some(arg => typeof arg !== "string" || /[\0\r\n]/.test(arg)))) throw httpError(400, "MCP 参数必须是单行字符串数组");
      entry.command = body.command.trim(); entry.args = body.args || [];
    } else {
      if (typeof body.url !== "string" || /[\r\n\0]/.test(body.url)) throw httpError(400, "MCP URL 无效");
      let url;
      try { url = new URL(body.url); } catch { throw httpError(400, "MCP URL 无效"); }
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw httpError(400, "MCP 仅接受不含内嵌凭据的 HTTP(S) URL");
      if (Object.keys(headerRefs).length && !require("./integration-runtime").canSendMcpHeaders(url.href)) throw httpError(400, "远程请求头引用需要 HTTPS");
      if (body.command != null || (body.args !== undefined && (!Array.isArray(body.args) || body.args.length)) || Object.keys(envRefs).length) throw httpError(400, "HTTP/SSE 不接受启动命令或进程环境引用");
      entry.url = url.href;
    }
    if (publicMcp(entry).runtimeBlocked) throw httpError(400, "MCP 参数或 URL 含凭据样式数据，请改用环境变量引用");
    writeImported(list.filter(item => item.name !== body.name).concat(entry));
    return { servers: allServers() };
  }

  relay.removeMcp = function removeMcpApi(name) {
    const imported = readImported();
    if (imported.filter(item => item.name === name).length > 1) throw httpError(409, "同名插件冲突，未移除任何配置");
    const legacyConflict = name === BROWSER_ALIAS && imported.some(item => item.name === name && !item.builtin);
    if (isBrowserName(name) && !legacyConflict) throw httpError(400, "内置浏览器不能移除；不选择它即可停用");
    writeImported(imported.filter((x) => x.name !== name || (legacyConflict && x.builtin)));
    return { servers: allServers() };
  };
}

module.exports = {
  attachSkillsMcp, scanSkills, deleteSkill, detectMcpServers, collectCodexIntegrations, publicMcp,
  SKILL_ROOTS, MCP_SOURCES, parseJsonMcp, parseTomlMcp,
};
