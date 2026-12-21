"use strict";

const fs = require("node:fs");
const path = require("node:path");

const error = (code, statusCode = 400) => Object.assign(new Error(code), { statusCode });
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const validId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const safeError = err => err && /^[a-z][a-z0-9_]{0,80}$/.test(err.message || "") ? err.message : "remote_unavailable";

function createRemoteControl(options = {}) {
  if (!options.dataDir || typeof options.localUrl !== "function" || typeof options.createBridge !== "function" || typeof options.getSession !== "function") {
    throw error("remote_configuration_missing", 503);
  }
  const dataDir = path.resolve(options.dataDir);
  const configFile = path.join(dataDir, "connection.json");
  const journalPath = path.join(dataDir, "bridge-journal.json");
  let config = {serverUrl: "", sessionIds: [], shareMode: "selected"};
  let state = "disconnected", lastSyncAt = null, lastError = null;
  let active = null, timer = null, epoch = 0, closed = false, tail = Promise.resolve();

  function normalizeServerUrl(value) {
    let url;
    try { url = new URL(value); } catch { throw error("invalid_remote_server"); }
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        (url.protocol !== "https:" && !(options.insecureLocalTest === true && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
      throw error("invalid_remote_server");
    }
    return url.origin;
  }
  function normalizeShareMode(value = "selected") {
    if (!["selected", "all"].includes(value)) throw error("invalid_share_mode");
    return value;
  }
  function normalizeSessionIds(value, shareMode) {
    if (shareMode === "all" && value === undefined) return [];
    if (!Array.isArray(value) || (shareMode !== "all" && !value.length) || value.length > 20 || value.some(id => !validId(id)) || new Set(value).size !== value.length) {
      throw error("invalid_shared_sessions");
    }
    return [...value];
  }
  if (fs.existsSync(configFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, "utf8"));
      const shareMode = normalizeShareMode(saved.shareMode);
      config = {serverUrl: normalizeServerUrl(saved.serverUrl), sessionIds: normalizeSessionIds(saved.sessionIds, shareMode), shareMode};
    } catch { lastError = "remote_saved_configuration_invalid"; }
  }

  function status() {
    const stats = active && typeof active.bridge.stats === "function" ? active.bridge.stats() : null;
    return {
      state, online: Boolean(active && state === "connected" && lastSyncAt && Date.now() - Date.parse(lastSyncAt) < 15000),
      lastSyncAt, lastError, serverUrl: config.serverUrl, sessionIds: [...config.sessionIds],
      shareMode: config.shareMode,
      sharedCount: stats && Number.isInteger(stats.sharedCount) && stats.sharedCount >= 0 ? stats.sharedCount : 0,
      truncated: Boolean(stats && stats.truncated),
      credentialRequired: !active,
    };
  }
  function persistConfig(next) {
    fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});
    const temp = configFile + ".tmp";
    // Omitted is the durable v1-compatible representation of the selected default.
    const saved = {...next};
    if (saved.shareMode === "selected") delete saved.shareMode;
    fs.writeFileSync(temp, JSON.stringify(saved), {mode: 0o600, flush: true});
    fs.renameSync(temp, configFile);
    config = next;
  }
  function enqueue(operation) {
    const result = tail.then(operation, operation);
    tail = result.catch(() => {});
    return result;
  }
  async function deviceRequest(connection, endpoint, method = "POST") {
    let response;
    try {
      response = await fetch(new URL(endpoint, connection.serverUrl), {
        method, redirect: "error", signal: AbortSignal.timeout(options.requestTimeoutMs || 8000),
        headers: {Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json"},
        ...(method === "POST" ? {body: "{}"} : {}),
      });
    } catch { throw error("remote_unavailable", 502); }
    if (!response.ok) throw error(response.status === 401 ? "remote_auth_failed" : response.status === 429 ? "remote_rate_limited" : "remote_request_rejected", 502);
    let result;
    try { result = await response.json(); } catch { throw error("remote_invalid_response", 502); }
    return result;
  }
  function clearTimer() { if (timer) clearTimeout(timer); timer = null; }
  function requestStop() {
    if (!active) return;
    try { void Promise.resolve(active.bridge.stop()).catch(() => {}); }
    catch { lastError = "remote_bridge_stop_failed"; }
  }
  async function disposeActive() {
    clearTimer();
    const old = active;
    if (!old) return;
    // Stop and drain before revocation; no late tick can revive the remote snapshot.
    try { await old.bridge.stop(); }
    catch { lastError = "remote_bridge_stop_failed"; throw error("remote_bridge_stop_failed", 503); }
    active = null;
    try { await deviceRequest(old, "/remote/device/disconnect"); }
    catch { lastError = "remote_revoke_failed"; }
    old.token = null;
  }
  function schedule(connection, generation) {
    if (closed || active !== connection || epoch !== generation) return;
    clearTimer();
    timer = setTimeout(async () => {
      timer = null;
      try {
        await connection.bridge.tick();
        if (active === connection && epoch === generation) {
          state = "connected"; lastSyncAt = new Date().toISOString(); lastError = null;
        }
      } catch (err) {
        if (active === connection && epoch === generation) { state = "error"; lastError = safeError(err); }
      } finally { schedule(connection, generation); }
    }, options.pollMs || 2000);
    timer.unref?.();
  }
  function connect(body) {
    if (closed) return Promise.reject(error("remote_control_closed", 409));
    if (!record(body) || Object.keys(body).some(k => !["serverUrl", "deviceToken", "sessionIds", "shareMode"].includes(k))) return Promise.reject(error("invalid_remote_connection"));
    let next;
    try {
      const shareMode = normalizeShareMode(body.shareMode);
      next = {serverUrl: normalizeServerUrl(body.serverUrl), sessionIds: normalizeSessionIds(body.sessionIds, shareMode), shareMode};
      if (typeof body.deviceToken !== "string" || !/^\S{32,4096}$/.test(body.deviceToken)) throw error("invalid_device_token");
      if (next.shareMode === "selected") for (const id of next.sessionIds) options.getSession(id);
    } catch (err) { return Promise.reject(err.statusCode ? err : error("invalid_shared_sessions")); }
    const token = body.deviceToken;
    const generation = ++epoch;
    clearTimer();
    requestStop();
    state = "connecting";
    return enqueue(async () => {
      if (epoch !== generation || closed) throw error("remote_operation_superseded", 409);
      await disposeActive();
      if (epoch !== generation || closed) throw error("remote_operation_superseded", 409);
      try {
        persistConfig(next);
        const bridge = options.createBridge({serverUrl: next.serverUrl, localUrl: options.localUrl(), sessionIds: next.sessionIds,
          ...(Object.hasOwn(body, "shareMode") ? {shareMode: next.shareMode} : {}),
          deviceToken: token, journalPath, insecureLocalTest: options.insecureLocalTest === true});
        const connection = {serverUrl: next.serverUrl, token, bridge};
        active = connection;
        lastSyncAt = null; lastError = null;
        await bridge.tick();
        if (epoch !== generation || closed || active !== connection) throw error("remote_operation_superseded", 409);
        state = "connected"; lastSyncAt = new Date().toISOString();
        schedule(connection, generation);
        return status();
      } catch (err) {
        await disposeActive();
        if (epoch === generation && !closed) { state = "error"; lastError = safeError(err); }
        throw error(safeError(err), err.statusCode || 502);
      }
    });
  }
  function disconnect() {
    ++epoch;
    clearTimer();
    requestStop();
    state = "disconnected";
    return enqueue(async () => {
      if (active) lastError = null;
      await disposeActive();
      state = "disconnected";
      return status();
    });
  }
  function pairing() {
    const generation = epoch;
    return enqueue(async () => {
      const connection = active;
      if (closed || !connection || generation !== epoch || !status().online) throw error("remote_not_connected", 409);
      const result = await deviceRequest(connection, "/remote/device/pairing");
      if (generation !== epoch || active !== connection || closed) throw error("remote_operation_superseded", 409);
      if (!result || !/^[A-HJ-NP-Z2-9]{10}$/.test(result.code || "") || !Number.isFinite(Date.parse(result.expiresAt))) throw error("remote_invalid_response", 502);
      return {code: result.code, expiresAt: result.expiresAt, serverUrl: connection.serverUrl, mobileUrl: connection.serverUrl + "/mobile/"};
    });
  }
  function appRequest(endpoint, method) {
    const generation = epoch;
    return enqueue(async () => {
      const connection = active;
      if (closed || !connection || generation !== epoch) throw error("remote_not_connected", 409);
      const result = await deviceRequest(connection, endpoint, method);
      if (generation !== epoch || active !== connection || closed) throw error("remote_operation_superseded", 409);
      return result;
    });
  }
  function apps() { return appRequest("/remote/device/apps", "GET"); }
  function revokeApp(id) {
    if (!validId(id)) return Promise.reject(error("invalid_app_id"));
    return appRequest("/remote/device/apps/" + encodeURIComponent(id), "DELETE");
  }
  async function close() {
    if (closed) return tail;
    closed = true;
    return disconnect();
  }
  return {status, connect, disconnect, pairing, apps, revokeApp, close};
}

module.exports = {createRemoteControl};
