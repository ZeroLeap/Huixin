"use strict";

const { spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const syncFs = require("node:fs");
const { constants } = syncFs;
const { isIP } = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { fail, sftpOperation, assertRemotePath } = require("./ssh-workspace-sftp");
const { createSshHttpProxy, proxyPrefix } = require("./ssh-workspace-http-proxy");
const { atomicJson } = require("./store-persistence");
const { isPrivateSshText, namesIdentity, safeTargetRecord } = require("./ssh-chat");

const readyLine = "MH_SSH_READY";
const holdConnection = "printf 'MH_SSH_READY\\n'; exec cat >/dev/null";
const maxOutput = 128 * 1024;
const validUser = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
const validKey = /^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,150}$/;
const validSavedHostId = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const validAuthTypes = new Set(["publickey", "agent", "config", "password-external"]);
const maxSavedHosts = 64;
const maxHostsBytes = 512 * 1024;
const actionFields = new Map([
  ["connect", ["host", "user", "port", "identity"]], ["disconnect", ["sessionId"]],
  ["hosts/save", ["id", "alias", "label", "host", "user", "port", "identity", "authType", "remotePath", "os", "notes", "tags"]],
  ["hosts/remove", ["id"]],
  ["metrics", ["sessionId"]], ["terminal/open", ["sessionId"]], ["terminal/output", ["sessionId"]],
  ["terminal/input", ["sessionId", "input"]], ["files/list", ["sessionId", "path"]],
  ["files/preview", ["sessionId", "path"]], ["tunnels/list", ["sessionId"]],
  ["tunnels/open", ["sessionId", "direction", "listenPort", "targetPort"]],
  ["tunnels/close", ["sessionId", "tunnelId"]],
  ["proxies/open", ["sessionId", "listenPort", "targetPort", "pathPrefix"]],
  ["proxies/close", ["sessionId", "proxyId"]], ["proxies/list", ["sessionId"]],
]);

function cleanLineText(value, max, code = "invalid_ssh_request") {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw fail(code, 400);
  const out = value.trim();
  if (out.length > max || /[\x00-\x1f\x7f]/.test(out)) throw fail(code, 400);
  return out;
}

function cleanNotes(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string") throw fail("invalid_ssh_request", 400);
  const out = value.trim();
  if (out.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(out)) throw fail("invalid_ssh_request", 400);
  return out;
}

function cleanTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 8) throw fail("invalid_ssh_request", 400);
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const tag = cleanLineText(item, 32);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out;
}

function normalizeAlias(rawAlias, fallbackHost) {
  const raw = cleanLineText(rawAlias, rawAlias === fallbackHost ? 253 : 64, "invalid_ssh_alias");
  if (!raw) return fallbackHost;
  if (!isIP(raw) && (!/^[\p{L}\p{M}\p{N}_.-]+$/u.test(raw) || raw.endsWith("."))) throw fail("invalid_ssh_alias", 400);
  return raw;
}

function endpointKey(entry) {
  return [entry.user || "", String(entry.host || "").toLowerCase(), Number(entry.port || 22)].join("|");
}

function projectCatalogEntry(entry) {
  return {
    id: entry.id,
    alias: entry.alias || entry.id || entry.host,
    label: entry.label || entry.alias || entry.id || entry.host,
    host: entry.host,
    user: entry.user || "",
    port: Number(entry.port || 22),
    authType: entry.authType || "config",
    remotePath: entry.remotePath || "",
    os: entry.os || "",
    notes: entry.notes || "",
    tags: Array.isArray(entry.tags) ? entry.tags.slice() : [],
    source: entry.source,
    connected: Boolean(entry.connected),
  };
}

function hostMatchesRef(entry, ref) {
  const lower = ref.toLowerCase();
  if (!ref.includes("@") && [entry.alias, entry.label, entry.host].some(value => value && lower === value.toLowerCase())) return true;
  const host = entry.host.toLowerCase();
  const address = isIP(host) === 6 ? "[" + host + "]" : host;
  const endpoint = address + ":" + entry.port;
  if (lower === address || lower === endpoint) return true;
  if (!entry.user || !ref.startsWith(entry.user + "@")) return false;
  const hostRef = lower.slice(entry.user.length + 1);
  return hostRef === host || hostRef === address || hostRef === endpoint;
}

// Both the picker and /ssh must resolve against the very same catalog. A
// selected id can disambiguate its inline alias, never another host's alias.
function matchHostRefs(catalog, refs, { explicitCount = refs.length } = {}) {
  const resolved = [], unresolved = [];
  const selected = new Set(), picked = new Set();
  let ambiguous = false;
  for (const [index, ref] of refs.entries()) {
    const explicit = index < explicitCount;
    const idMatches = explicit ? catalog.filter(entry => entry.id.toLowerCase() === ref.toLowerCase()) : [];
    let matches = idMatches.length ? idMatches : catalog.filter(entry => hostMatchesRef(entry, ref));
    if (!explicit && matches.length > 1) {
      const attached = matches.filter(entry => picked.has(entry));
      if (attached.length === 1) matches = attached;
    }
    if (matches.length > 1) { ambiguous = true; continue; }
    const entry = matches[0];
    const safe = safeTargetRecord(entry);
    if (!safe) { unresolved.push(ref); continue; }
    if (explicit) picked.add(entry);
    if (selected.has(entry)) continue;
    selected.add(entry);
    resolved.push(safe);
  }
  return { resolved, unresolved, ambiguous };
}

function validHost(s) {
  return typeof s === "string" && (isIP(s) || (s.length <= 253 &&
    s.split(".").every(label => /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/.test(label))));
}

function portNumber(value) {
  if (!["number", "string"].includes(typeof value) || !/^[0-9]{1,5}$/.test(String(value)) || +value < 1 || +value > 65535) throw fail("invalid_ssh_port", 400);
  return Number(value);
}

function normalizeSavedHost(data, stored = false) {
  const host = cleanLineText(data.host, 253, "invalid_ssh_destination");
  const user = cleanLineText(data.user, 64, "invalid_ssh_destination");
  if (!validHost(host) || (user && !validUser.test(user))) throw fail("invalid_ssh_destination", 400);
  const port = portNumber(data.port === undefined || data.port === "" ? 22 : data.port);
  const identity = cleanLineText(data.identity, 150, "invalid_ssh_identity");
  if (identity && !validKey.test(identity)) throw fail("invalid_ssh_identity", 400);
  const authType = data.authType === undefined || data.authType === ""
    ? (identity ? "publickey" : "config")
    : cleanLineText(data.authType, 32);
  if (!validAuthTypes.has(authType)) throw fail("invalid_ssh_request", 400);
  const id = !stored && (data.id === undefined || data.id === "")
    ? "ssh_" + randomUUID().replace(/-/g, "").slice(0, 12)
    : cleanLineText(data.id, 80);
  if (!validSavedHostId.test(id)) throw fail("invalid_ssh_request", 400);
  const alias = normalizeAlias(data.alias, host);
  const label = cleanLineText(data.label, alias === data.label ? 253 : 80) || alias;
  const remotePath = cleanLineText(data.remotePath, 512);
  const osName = cleanLineText(data.os, 64);
  const notes = cleanNotes(data.notes);
  const tags = cleanTags(data.tags);
  const fields = [id, alias, label, host, user, remotePath, osName, notes, ...tags];
  if (fields.some(v => isPrivateSshText(v) || namesIdentity(v, identity))) {
    throw fail("ssh_host_private_metadata", 400);
  }
  const updatedAt = stored && data.updatedAt !== undefined ? data.updatedAt : new Date().toISOString();
  if (typeof updatedAt !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(updatedAt) ||
      !Number.isFinite(Date.parse(updatedAt))) throw fail("invalid_ssh_request", 400);
  return { id, alias, label, host, user, port, identity, authType, remotePath, os: osName, notes, tags, updatedAt };
}

function decodeHostList(bytes) {
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const list = Array.isArray(parsed) ? parsed : parsed && (parsed.version === undefined || parsed.version === 1) &&
      Object.keys(parsed).every(key => key === "version" || key === "hosts") ? parsed.hosts : null;
    if (!Array.isArray(list) || list.length > maxSavedHosts) throw fail("ssh_hosts_invalid", 409);
    const ids = new Set(), aliases = new Set();
    const fields = [...actionFields.get("hosts/save"), "updatedAt"];
    return list.map(item => {
      if (!item || Array.isArray(item) || typeof item !== "object" || Object.keys(item).some(key => !fields.includes(key))) {
        throw fail("ssh_hosts_invalid", 409);
      }
      const entry = normalizeSavedHost(item, true);
      const id = entry.id.toLowerCase(), alias = entry.alias.toLowerCase();
      if (ids.has(id) || aliases.has(alias)) throw fail("ssh_hosts_invalid", 409);
      ids.add(id);
      aliases.add(alias);
      return entry;
    });
  } catch {
    // Never reflect JSON.parse diagnostics, partial records or secret values.
    throw fail("ssh_hosts_invalid", 409);
  }
}

async function readConfig(file, directory, root) {
  const before = await fs.lstat(file);
  const acceptable = st => st.isFile() && st.nlink === 1 && st.size <= 512 * 1024;
  if (!acceptable(before)) throw fail("ssh_config_not_regular_or_too_large", 409);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const st = await handle.stat();
    const parent = await fs.lstat(directory);
    if (!acceptable(st) || !parent.isDirectory() || parent.dev !== root.dev || parent.ino !== root.ino ||
        st.dev !== before.dev || st.ino !== before.ino) throw fail("ssh_config_changed", 409);
    const data = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length-offset);
      if (!bytesRead) throw fail("ssh_config_changed", 409);
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.nlink !== 1 || after.size !== st.size || after.ctimeMs !== st.ctimeMs) throw fail("ssh_config_changed", 409);
    return data.toString("utf8");
  } finally { await handle.close(); }
}

async function discover(directory) {
  let files, root;
  try {
    root = await fs.lstat(directory);
    if (!root.isDirectory()) throw fail("ssh_directory_not_regular", 409);
    files = await fs.readdir(directory, { withFileTypes: true });
  }
  catch (e) { if (e.code === "ENOENT") return { hosts: [], keys: [] }; throw e; }
  const names = new Set(files.filter(f => f.isFile()).map(f => f.name));
  const keys = [...names].filter(n => validKey.test(n) && !/\.(pub|bak|old)$/i.test(n) &&
    (/^id_(rsa|ecdsa|ed25519|dsa)(?:_sk)?$/i.test(n) || names.has(n + ".pub") || /\.pem$/i.test(n)))
    .sort().map(n => ({ id: n, label: n }));
  const hosts = new Map();
  if (names.has("config")) {
    const config = await readConfig(path.join(directory, "config"), directory, root);
    if (config) {
      let rows = [];
      for (const line of config.split(/\r?\n/)) {
        const match = /^\s*([A-Za-z]+)(?:\s*=\s*|\s+)(.*?)\s*(?:#.*)?$/.exec(line);
        if (!match) continue;
        const value = match[2].trim().replace(/^"(.*)"$/, "$1");
        switch (match[1].toLowerCase()) {
          case "host":
            rows = value.split(/\s+/).filter(validHost).map(id => {
              if (!hosts.has(id)) hosts.set(id, { id, host: id, user: "", port: 22 });
              return hosts.get(id);
            });
            break;
          case "match": rows = []; break;
          case "hostname": if (validHost(value)) for (const h of rows) h.host = value; break;
          case "user": if (validUser.test(value)) for (const h of rows) h.user = value; break;
          case "port": if (/^\d+$/.test(value) && +value > 0 && +value < 65536) for (const h of rows) h.port = +value; break;
          case "identityfile": {
            const name = value.replace(/^~\/\.ssh\//, "");
            if (keys.some(k => k.id === name)) for (const h of rows) h.identity = name;
            break;
          }
        }
      }
    }
  }
  return { hosts: [...hosts.values()], keys };
}

// Linux procfs cumulative counters, sampled only while a metrics request is open.
const metricCommand = [
  "set -e",
  "export LC_ALL=C",
  "snapshot() {",
  "  awk '/^cpu / {total=0; for(i=2;i<=9;i++) total+=$i; printf \"%.0f %.0f \",total,$5+$6; exit}' /proc/stat",
  "  awk -F '[: ]+' '/:/ && $0 !~ /^[ ]*lo:/ {gsub(/^[ ]+/, \"\"); sub(/:/,\" \"); n=split($0,v,/ +/); r+=v[2]; t+=v[10]} END {printf \"%.0f %.0f \",r,t}' /proc/net/dev",
  "  awk '{print $1}' /proc/uptime",
  "}",
  "snapshot",
  "sleep 1",
  "snapshot",
  "awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2;ok=1} END {if(!ok || !t) exit 1; print t,a}' /proc/meminfo",
  "df -Pk / | awk 'NR==2 {print $2,$3}'",
].join("\n");

function parseMetrics(value) {
  const rows = value.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number));
  if (rows.length !== 4 || rows.some((r,i) => r.length !== (i < 2 ? 5 : 2) || r.some(n => !Number.isFinite(n) || n < 0))) throw fail("ssh_metrics_unavailable");
  const [a,b,mem,disk] = rows;
  const elapsed = b[4] - a[4];
  if (elapsed <= 0 || b[0] <= a[0] || !mem[0] || !disk[0]) throw fail("ssh_metrics_unavailable");
  return { sampledAt: new Date().toISOString(), cpu: { percent: 100 * (1 - (b[1]-a[1])/(b[0]-a[0])) },
    memory: { totalBytes: mem[0]*1024, usedBytes: (mem[0]-mem[1])*1024 },
    disk: { totalBytes: disk[0]*1024, usedBytes: disk[1]*1024 },
    network: { rxBytesPerSecond: Math.max(0,b[2]-a[2])/elapsed, txBytesPerSecond: Math.max(0,b[3]-a[3])/elapsed } };
}

function createSshWorkspace({ sshDir = path.join(os.homedir(), ".ssh"), dataDir = null, assertWritable = null, spawnProcess = spawn, timeoutMs = 15000 } = {}) {
  const isolatedRoot = path.resolve(sshDir) !== path.join(os.homedir(), ".ssh");
  const hostsFile = dataDir ? path.join(dataDir, "ssh-hosts.json") : null;
  const sessions = new Map();
  let savedHosts = [];
  let closing = false;
  let closeWork = null;
  const stopping = new WeakMap();
  let editing = false;

  // Synchronous, bounded read/validate/rename within one store writer turn.
  // Never publish an empty placeholder during load or a tentative mutation.
  function readSavedHosts() {
    if (!hostsFile) return savedHosts.slice();
    const dir = syncFs.lstatSync(path.dirname(hostsFile), { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) throw fail("ssh_hosts_invalid", 409);
    const before = syncFs.lstatSync(hostsFile, { throwIfNoEntry: false });
    if (!before) return [];
    if (!before.isFile() || before.nlink !== 1 || before.size > maxHostsBytes) throw fail("ssh_hosts_invalid", 409);
    const fd = syncFs.openSync(hostsFile, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    try {
      const verify = () => {
        const st = syncFs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.ino !== before.ino || st.dev !== before.dev ||
            st.size !== before.size || st.ctimeMs !== before.ctimeMs) throw fail("ssh_hosts_invalid", 409);
      };
      verify();
      const bytes = Buffer.alloc(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const read = syncFs.readSync(fd, bytes, offset, bytes.length - offset);
        if (!read) throw fail("ssh_hosts_invalid", 409);
        offset += read;
      }
      verify();
      return decodeHostList(bytes);
    } finally { syncFs.closeSync(fd); }
  }

  function persistSavedHosts(next) {
    if (closing) throw fail("ssh_workspace_closed", 503);
    const document = { version: 1, hosts: next };
    // atomicJson appends a newline. Every committed file must be readable
    // under exactly the same byte limit as the next load.
    if (Buffer.byteLength(JSON.stringify(document)) + 1 > maxHostsBytes) throw fail("ssh_hosts_too_large", 413);
    if (!hostsFile) { savedHosts = next; return; }
    assertWritable?.();
    syncFs.mkdirSync(path.dirname(hostsFile), { recursive: true, mode: 0o700 });
    atomicJson(hostsFile, document, syncFs, randomUUID());
  }

  function publicSavedHosts(list) {
    return list.map(h => ({
      id: h.id,
      alias: h.alias,
      label: h.label,
      host: h.host,
      user: h.user,
      port: h.port,
      ...(h.identity ? { identity: h.identity } : {}),
      authType: h.authType,
      remotePath: h.remotePath,
      os: h.os,
      notes: h.notes,
      tags: h.tags.slice(),
      updatedAt: h.updatedAt,
    }));
  }

  function activeSessions() {
    return [...sessions.values()].filter(s => s.status === "connected").map(publicSession);
  }

  function buildCatalog(discovered, saved, active = activeSessions()) {
    const connected = new Set(active.map(endpointKey));
    const catalog = [];
    const covered = new Set(), presets = new Set();
    // Keep distinct aliases and destinations. Dropping a conflicting OpenSSH
    // preset here would make an ambiguous /ssh silently pick the saved host.
    for (const [source, rows] of [["saved", saved], ["config", discovered.hosts]]) {
      for (const h of rows) {
        const ep = endpointKey(h);
        const key = (h.alias || h.id).toLowerCase() + "|" + ep;
        if (presets.has(key)) continue;
        if (source === "config" && [h.id, h.host, h.user].some(v => isPrivateSshText(v) || namesIdentity(v, h.identity))) continue;
        covered.add(ep);
        presets.add(key);
        catalog.push(projectCatalogEntry({
          ...h,
          authType: h.authType || (h.identity ? "publickey" : "config"),
          source,
          connected: connected.has(ep),
        }));
      }
    }

    for (const s of active) {
      const ep = endpointKey(s);
      if (covered.has(ep) || !safeTargetRecord(s)) continue;
      covered.add(ep);
      // A composer selection may be persisted in a task. Never give it the
      // live connection id that controls the terminal or SFTP session.
      catalog.push(projectCatalogEntry({
        ...s,
        id: "ssh_live_" + createHash("sha256").update(s.id).digest("hex").slice(0, 24),
        alias: s.host,
        label: (s.user ? s.user + "@" : "") + s.host + (s.port !== 22 ? ":" + s.port : ""),
        authType: "publickey",
        source: "session",
        connected: true,
      }));
    }
    return catalog;
  }

  async function listCatalog() {
    try {
      const discovered = await discover(sshDir);
      return buildCatalog(discovered, readSavedHosts());
    } catch (error) {
      // A failed lookup can become a task error. Keep local filesystem
      // diagnostics and paths out of the chat history.
      if (error.statusCode) throw error;
      throw Object.assign(fail("ssh_catalog_unavailable", 503), { cause: error });
    }
  }

  async function resolveHostRefs(refs, opts) {
    if (!refs.length) return { resolved: [], unresolved: [], ambiguous: false };
    return matchHostRefs(await listCatalog(), refs, opts);
  }

  async function saveHost(data) {
    if (closing) throw fail("ssh_workspace_closed", 503);
    const entry = normalizeSavedHost(data);
    const discovered = await discover(sshDir);
    if (entry.identity && !discovered.keys.some(key => key.id === entry.identity)) throw fail("invalid_ssh_identity", 400);
    const next = readSavedHosts();
    const idx = next.findIndex(item => item.id === entry.id);
    if (idx < 0 && next.length >= maxSavedHosts) throw fail("ssh_host_limit", 429);
    if (next.some(item => item.id !== entry.id && (item.alias.toLowerCase() === entry.alias.toLowerCase() ||
        item.id.toLowerCase() === entry.id.toLowerCase()))) throw fail("ssh_host_alias_exists", 409);
    if (idx >= 0) next[idx] = entry;
    else next.push(entry);
    persistSavedHosts(next);
    return { host: publicSavedHosts([entry])[0], savedHosts: publicSavedHosts(next), catalog: buildCatalog(discovered, next) };
  }

  async function removeHost(data) {
    if (closing) throw fail("ssh_workspace_closed", 503);
    const id = cleanLineText(data.id, 80);
    if (!validSavedHostId.test(id)) throw fail("invalid_ssh_request", 400);
    const discovered = await discover(sshDir);
    const list = readSavedHosts();
    const next = list.filter(item => item.id !== id);
    if (list.length === next.length) throw fail("ssh_host_not_found", 404);
    persistSavedHosts(next);
    return { removed: true, id, savedHosts: publicSavedHosts(next), catalog: buildCatalog(discovered, next) };
  }

  function connection(id) {
    const s = sessions.get(id);
    if (!s || s.status !== "connected") throw fail("ssh_session_unavailable", 404);
    return s;
  }
  function publicSession(s) {
    return { id: s.id, host: s.host, user: s.user, port: s.port, status: s.status };
  }
  function start(s, options, command = []) {
    if (closing || !sessions.has(s.id)) throw fail("ssh_session_closed", 410);
    if (s.children.size >= 12) throw fail("ssh_channel_limit", 429);
    const args = ["-F", "none", "-a", "-x", "-e", "none", "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "PreferredAuthentications=publickey",
      "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=2",
      "-p", String(s.port)];
    if (s.user) args.push("-l", s.user);
    if (isolatedRoot) {
      const knownHosts = path.join(sshDir, "known_hosts").replaceAll("\\", "/");
      if (/["%\r\n]/.test(knownHosts)) throw fail("ssh_config_path_unsupported", 400);
      args.push("-o", 'UserKnownHostsFile="' + knownHosts + '"', "-o", "GlobalKnownHostsFile=none", "-o", "IdentityAgent=none");
      if (!s.identity) args.push("-o", "IdentityFile=none", "-o", "IdentitiesOnly=yes");
    }
    if (s.identity) args.push("-o", "IdentitiesOnly=yes", "-i", path.join(sshDir, s.identity));
    const binary = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows",
      process.arch === "ia32" && process.env.PROCESSOR_ARCHITEW6432 ? "Sysnative" : "System32", "OpenSSH", "ssh.exe") : "/usr/bin/ssh";
    const child = spawnProcess(binary, [...args, ...options, s.host, ...command], {
      shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
    });
    s.children.add(child);
    child.stdin.on("error", () => {}); // A closed channel may race its final write; close settles the request.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { child.sshErrorTail = ((child.sshErrorTail || "") + chunk).slice(-2048); });
    child.stderr.on("error", () => { child.sshDiagnosticsFailed = true; });
    child.on("error", e => { child.sshSpawnCode = e.code; });
    child.once("close", () => s.children.delete(child));
    return child;
  }
  function reason(child, sftp = false) {
    // stderr can contain user names, local paths and arbitrary server text.
    // Only a fixed public error code may cross the workbench API.
    const tail = child.sshErrorTail || "";
    if (child.sshSpawnCode === "ENOENT") return fail("openssh_client_missing", 503);
    if (child.sshSpawnCode) return fail("openssh_client_start_failed", 503);
    if (/host key verification failed|host identification has changed/i.test(tail)) return fail("ssh_host_key_untrusted", 409);
    if (/too many authentication failures/i.test(tail)) return fail("ssh_too_many_authentication_failures", 403);
    if (/exceeded MaxStartups|MaxStartups (?:limit )?(?:exceeded|reached|throttling)|too many unauthenticated connections/i.test(tail)) {
      return fail("ssh_remote_connection_limit", 429);
    }
    if (/exceeded MaxSessions|MaxSessions (?:limit )?(?:exceeded|reached)|too many sessions|no more sessions/i.test(tail)) {
      return fail("ssh_remote_session_limit", 429);
    }
    if (sftp && (/subsystem request failed|subsystem (?:not found|disabled|unavailable)/i.test(tail) ||
      /sftp-server(?:\.exe)?: (?:not found|no such file|permission denied|cannot execute)/i.test(tail))) {
      return fail("sftp_subsystem_rejected");
    }
    if (/timed out|timeout, server .* not responding/i.test(tail)) return fail("ssh_operation_timeout", 504);
    if (/channel \d+: open failed|session open refused/i.test(tail)) return fail("ssh_session_rejected");
    if (/ssh: connect to host [^\r\n]+: permission denied/i.test(tail)) return fail("ssh_channel_failed");
    if (/permission denied|authentication failed|no supported authentication methods/i.test(tail)) return fail("ssh_authentication_failed", 403);
    if (/connection (?:reset|refused|closed by)|could not resolve hostname|no route to host|broken pipe/i.test(tail)) return fail("ssh_channel_failed");
    return fail(sftp ? "sftp_channel_closed" : "ssh_channel_failed");
  }
  function terminate(child) {
    // A kill request does not guarantee EOF. Unblock the SFTP iterator even
    // when process exit is delayed. Keep counting the child until 'close'.
    if (child.sshFileOperation) child.stdout.destroy();
    if (child.exitCode == null && child.signalCode == null && !child.killed) {
      child.stdin.destroy();
      child.kill("SIGKILL");
    }
  }
  function stopChild(child) {
    if (stopping.has(child)) return stopping.get(child);
    const work = new Promise((resolve, reject) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        child.removeListener("close", done);
        reject(fail("ssh_process_exit_unconfirmed", 503));
      }, Math.min(timeoutMs, 5000));
      child.once("close", done);
      terminate(child);
    }).finally(() => stopping.delete(child));
    stopping.set(child, work);
    return work;
  }
  function collect(child, marker = false) {
    return new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(() => { finish(fail("ssh_operation_timeout", 504)); terminate(child); }, timeoutMs);
      const onClose = code => finish(!marker && code === 0 ? null : reason(child), output);
      const onData = chunk => {
        output += chunk.toString("utf8");
        if (output.length > maxOutput) { finish(fail("ssh_output_limit")); terminate(child); }
        else if (marker && output.split(/\r?\n/).slice(0,-1).includes(readyLine)) { finish(null); child.stdout.resume(); }
      };
      function finish(err, value) {
        clearTimeout(timer);
        child.removeListener("close", onClose);
        child.stdout.removeListener("data", onData);
        if (err) reject(err); else resolve(value);
      }
      child.once("close", onClose);
      child.stdout.on("data", onData);
    });
  }
  function remove(s) {
    s.status = "disconnected";
    const forget = () => { if (!s.children.size && !s.proxies.size) sessions.delete(s.id); };
    for (const p of s.proxies.values()) {
      p.close().then(() => { s.proxies.delete(p.id); forget(); }, () => { /* Keep ownership for shutdown retry. */ });
    }
    forget();
    for (const child of s.children) {
      child.once("close", forget);
      terminate(child);
    }
  }
  async function connect(data) {
    const { host, user = "", port = 22, identity = "" } = data;
    if (!validHost(host) || (user !== "" && (typeof user !== "string" || !validUser.test(user)))) throw fail("invalid_ssh_destination", 400);
    const normalizedPort = portNumber(port);
    if (identity && !(await discover(sshDir)).keys.some(k => k.id === identity)) throw fail("invalid_ssh_identity", 400);
    if (closing) throw fail("ssh_workspace_closed", 503);
    if (sessions.size >= 8) throw fail("ssh_connection_limit", 429);
    const s = { id: randomUUID(), host, user, port: normalizedPort, identity, status: "connecting", children: new Set(), tunnels: new Map(), proxies: new Map() };
    sessions.set(s.id, s);
    try {
      const child = start(s, ["-T"], [holdConnection]);
      child.once("close", () => remove(s));
      await collect(child, true);
      if (closing || s.status !== "connecting" || !sessions.has(s.id)) throw reason(child);
      s.status = "connected";
      return publicSession(s);
    } catch (e) { remove(s); throw e; }
  }
  function terminalState(t) {
    return { output: t.output, truncated: t.truncated, status: t.status, exitCode: t.exitCode };
  }
  function terminalOpen(s) {
    if (s.terminal?.status === "running") return terminalState(s.terminal);
    const child = start(s, ["-tt"]);
    const t = { child, output: "", truncated: false, status: "running", exitCode: null };
    s.terminal = t;
    const decoder = new StringDecoder("utf8");
    function append(str) {
      t.output += str;
      if (t.output.length > maxOutput) { t.output = t.output.slice(-maxOutput); t.truncated = true; }
    }
    child.stdout.on("data", chunk => append(decoder.write(chunk)));
    child.stderr.on("data", append);
    child.once("close", code => { append(decoder.end()); t.status = "exited"; t.exitCode = code; });
    return terminalState(t);
  }
  async function openTunnel(s, data) {
    if (!["local", "reverse"].includes(data.direction)) throw fail("invalid_tunnel_direction", 400);
    const listenPort = portNumber(data.listenPort);
    const targetPort = portNumber(data.targetPort);
    const direction = data.direction;
    const binding = "127.0.0.1:" + listenPort + ":127.0.0.1:" + targetPort;
    const child = start(s, ["-T", "-o", "ExitOnForwardFailure=yes", direction === "local" ? "-L" : "-R", binding], [holdConnection]);
    const tunnel = { id: randomUUID(), listenPort, targetPort, direction, status: "opening" };
    s.tunnels.set(tunnel.id, { tunnel, child });
    child.once("close", () => s.tunnels.delete(tunnel.id));
    try {
      await collect(child, true);
      if (!s.tunnels.has(tunnel.id)) throw reason(child);
      tunnel.status = "open";
      return tunnel;
    } catch (e) { terminate(child); throw e; }
  }
  function drainDiagnostics(s, child) {
    // stdout EOF can precede the final stderr chunk. 'close' follows both
    // streams, but a broken peer may keep the process open indefinitely.
    if (!s.children.has(child) || child.stderr.readableEnded || child.sshDiagnosticsFailed) return;
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        child.removeListener("close", finish);
        child.stderr.removeListener("end", finish);
        child.stderr.removeListener("error", finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.min(250, timeoutMs));
      child.once("close", finish);
      child.stderr.once("end", finish);
      child.stderr.once("error", finish);
    });
  }
  async function fileOperation(s, action, remotePath, edit) {
    // -s selects subsystem mode; the subsystem name is the command AFTER
    // the destination. This is a separate SSH process, not a multiplexed shell.
    const child = start(s, ["-T", "-s"], ["sftp"]);
    child.sshFileOperation = true;
    const interrupt = () => child.stdout.destroy();
    child.once("error", interrupt);
    child.stdin.once("error", interrupt);
    let expired = false;
    const timer = setTimeout(() => { expired = true; terminate(child); }, edit ? timeoutMs * 4 : timeoutMs);
    try { return await sftpOperation(child, action, remotePath, edit); }
    catch (e) {
      // In particular, never mask a server status or an unconfirmed rename.
      if (e.code !== "sftp_channel_closed" && e.code !== "sftp_transfer_interrupted") throw e;
      if (expired) throw fail("ssh_operation_timeout", 504);
      clearTimeout(timer);
      if (s.status !== "connected") throw fail("ssh_session_closed", 410);
      if (e.code === "sftp_transfer_interrupted") throw e;
      await drainDiagnostics(s, child);
      if (s.status !== "connected") throw fail("ssh_session_closed", 410);
      throw reason(child, true);
    } finally {
      clearTimeout(timer);
      child.removeListener("error", interrupt);
      child.stdin.removeListener("error", interrupt);
      terminate(child);
    }
  }
  function readFiles(s, action, remotePath) {
    assertRemotePath(remotePath);
    const key = action + ":" + remotePath;
    const pending = s.fileReads ??= new Map();
    if (!pending.has(key)) {
      const request = fileOperation(s, action, remotePath).finally(() => pending.delete(key));
      pending.set(key, request);
    }
    return pending.get(key);
  }
  async function openProxy(s, data) {
    const listenPort = data.listenPort === undefined || data.listenPort === 0 ? 0 : portNumber(data.listenPort);
    const targetPort = portNumber(data.targetPort);
    const pathPrefix = proxyPrefix(data.pathPrefix);
    if (s.proxies.size >= 4) throw fail("ssh_proxy_limit", 429);
    const p = createSshHttpProxy({ listenPort, targetPort, pathPrefix, stopChild,
      openChannel() {
        connection(s.id);
        return start(s, ["-T", "-W", "127.0.0.1:" + targetPort]);
      } });
    s.proxies.set(p.id, p);
    try {
      const state = await p.ready;
      connection(s.id);
      return state;
    } catch (e) { await p.close(); s.proxies.delete(p.id); throw e; }
  }
  function readText(id, remotePath) { return fileOperation(connection(id), "readForEdit", remotePath); }
  async function replaceText(id, remotePath, expectedRevision, content, { assertCurrent } = {}) {
    const s = connection(id);
    if (editing) throw fail("ssh_file_edit_busy", 409);
    editing = true;
    // Reads started on either side of a write must not share a snapshot,
    // including after a lost acknowledgement. Existing callers keep theirs.
    s.fileReads = null;
    try {
      return await fileOperation(s, "replace", remotePath, { expectedRevision, content,
        assertCurrent() { connection(id); assertCurrent?.(); } });
    } finally { s.fileReads = null; editing = false; }
  }
  async function dispatch(method, pathname, data = {}) {
    const action = pathname.replace(/^\/api\/ssh\//, "");
    if (action === "discovery" && method === "GET") {
      const discovered = await discover(sshDir);
      const saved = readSavedHosts();
      const active = activeSessions();
      return {
        ...discovered,
        sessions: active,
        savedHosts: publicSavedHosts(saved),
        catalog: buildCatalog(discovered, saved, active),
      };
    }
    if (action === "discovery" || method !== "POST") throw fail("method_not_allowed", 405);
    const allowed = actionFields.get(action);
    if (!allowed) throw fail("ssh_route_not_found", 404);
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some(k => !allowed.includes(k))) throw fail("invalid_ssh_request", 400);
    if (action === "hosts/save") return saveHost(data);
    if (action === "hosts/remove") return removeHost(data);
    if (action === "connect") return connect(data);
    if (action === "disconnect") {
      const s = sessions.get(data.sessionId);
      if (!s) throw fail("ssh_session_unavailable", 404);
      s.status = "disconnected";
      await Promise.all([...s.children].map(stopChild).concat([...s.proxies.values()].map(p => p.close())));
      sessions.delete(s.id);
      return { status: "disconnected" };
    }
    const s = connection(data.sessionId);
    switch (action) {
      case "metrics":
        if (!s.metrics) s.metrics = collect(start(s, ["-T"], [metricCommand])).then(parseMetrics).finally(() => { s.metrics = null; });
        return s.metrics;
      case "terminal/open": return terminalOpen(s);
      case "terminal/input": {
        if (typeof data.input !== "string" || Buffer.byteLength(data.input) > 32768) throw fail("invalid_terminal_input", 400);
        const t = s.terminal;
        if (t?.status !== "running" || t.child.stdin.destroyed) throw fail("terminal_not_running", 409);
        if (t.child.stdin.writableLength > 65536) throw fail("terminal_busy", 429);
        await new Promise((resolve, reject) => t.child.stdin.write(data.input, e => e ? reject(reason(t.child)) : resolve()));
        return { accepted: true };
      }
      case "terminal/output":
        if (!s.terminal) throw fail("terminal_not_open", 409);
        return terminalState(s.terminal);
      case "files/list":
      case "files/preview": return readFiles(s, action.slice(6), data.path ?? ".");
      case "tunnels/list": return { tunnels: [...s.tunnels.values()].map(t => t.tunnel) };
      case "tunnels/open": return openTunnel(s, data);
      case "proxies/list": return { proxies: [...s.proxies.values()].map(p => p.state()).filter(Boolean) };
      case "proxies/open": return openProxy(s, data);
      case "proxies/close": {
        const p = s.proxies.get(data.proxyId);
        if (!p) throw fail("ssh_proxy_not_found", 404);
        await p.close();
        s.proxies.delete(p.id);
        return { status: "closed" };
      }
      case "tunnels/close": {
        const entry = s.tunnels.get(data.tunnelId);
        if (!entry) throw fail("tunnel_not_found", 404);
        await stopChild(entry.child);
        return { status: "closed" };
      }
      default: throw fail("ssh_route_not_found", 404);
    }
  }
  function closeAll() {
    closing = true;
    if (closeWork) return closeWork;
    const releasing = [];
    for (const s of sessions.values()) {
      s.status = "disconnected";
      for (const p of s.proxies.values()) releasing.push(p.close());
      for (const child of s.children) releasing.push(stopChild(child));
    }
    closeWork = Promise.allSettled(releasing).then(results => {
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
      sessions.clear();
      return { closed: true };
    }).finally(() => { closeWork = null; });
    return closeWork;
  }
  return { dispatch, closeAll, getConnection: id => publicSession(connection(id)), readText, replaceText, listCatalog, resolveHostRefs };
}

module.exports = { createSshWorkspace, matchHostRefs };
