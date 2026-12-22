"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createRemoteKeyring} = require("./remote-keyring");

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
  const credentials = createRemoteKeyring(dataDir, options.keyring);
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
  function normalizeConfig(value) {
    const shareMode = normalizeShareMode(value.shareMode);
    for (const key of ["rememberDevice", "workbench"]) {
      if (Object.hasOwn(value, key) && typeof value[key] !== "boolean") throw error("invalid_remote_connection");
    }
    if (value.workbench && shareMode !== "all") throw error("invalid_workbench_scope");
    return {
      serverUrl: normalizeServerUrl(value.serverUrl), sessionIds: normalizeSessionIds(value.sessionIds, shareMode),
      shareMode, v2: Object.hasOwn(value, "shareMode"), rememberDevice: value.rememberDevice === true,
      workbench: value.workbench === true,
    };
  }
  function checkSessions(value) {
    if (value.shareMode === "selected") {
      for (const id of value.sessionIds) {
        try { options.getSession(id); } catch { throw error("invalid_shared_sessions"); }
      }
    }
  }
  if (fs.existsSync(configFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(configFile, "utf8"));
      config = normalizeConfig(saved);
      if (saved.credentialRemovalPending === true) {
        config.rememberDevice = false;
        config.credentialRemovalPending = true;
        lastError = "remote_credential_delete_failed";
      }
    } catch { lastError = "remote_saved_configuration_invalid"; }
  }

  function status() {
    const stats = active && typeof active.bridge.stats === "function" ? active.bridge.stats() : null;
    return {
      state, online: Boolean(active && state === "connected" && lastSyncAt && Date.now() - Date.parse(lastSyncAt) < 15000),
      lastSyncAt, lastError, serverUrl: config.serverUrl, sessionIds: [...config.sessionIds],
      shareMode: config.shareMode,
      rememberDevice: config.rememberDevice === true, workbench: config.workbench === true,
      ...(["workbench_unsupported", "workbench_unavailable"].includes(stats?.workbenchError)
        ? {workbenchError: stats.workbenchError} : {}),
      sharedCount: stats && Number.isInteger(stats.sharedCount) && stats.sharedCount >= 0 ? stats.sharedCount : 0,
      truncated: Boolean(stats && stats.truncated),
      credentialRequired: !active,
    };
  }
  function persistConfig(next) {
    const temp = configFile + ".tmp";
    // Only remembered App connections must distinguish explicit selected from v1.
    const saved = {serverUrl: next.serverUrl, sessionIds: next.sessionIds};
    if (next.shareMode === "all" || (next.rememberDevice && next.v2)) saved.shareMode = next.shareMode;
    if (next.workbench) saved.workbench = true;
    if (next.rememberDevice) saved.rememberDevice = true;
    if (next.credentialRemovalPending) saved.credentialRemovalPending = true;
    try {
      fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});
      fs.writeFileSync(temp, JSON.stringify(saved), {mode: 0o600, flush: true});
      fs.renameSync(temp, configFile);
    } catch { throw error("remote_configuration_write_failed", 503); }
    config = next;
  }
  async function forgetCredential() {
    if (!config.rememberDevice && !config.credentialRemovalPending) return;
    // Disable startup first. Even if the store is locked, a restart won't reconnect.
    try {
      if (config.rememberDevice) persistConfig({...config, rememberDevice: false, credentialRemovalPending: true});
    } finally {
      await credentials.remove();
    }
    persistConfig({...config, credentialRemovalPending: false});
    if (lastError === "remote_credential_delete_failed") lastError = null;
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
    if (response.status === 401 && active === connection) {
      await expireCredential();
      throw error(lastError, 502);
    }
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
  async function disposeActive(revoke = true) {
    clearTimer();
    const old = active;
    if (!old) return;
    // Stop and drain before revocation; no late tick can revive the remote snapshot.
    try { await old.bridge.stop(); }
    catch { lastError = "remote_bridge_stop_failed"; throw error("remote_bridge_stop_failed", 503); }
    active = null;
    if (revoke) {
      try { await deviceRequest(old, "/remote/device/disconnect"); }
      catch { lastError = "remote_revoke_failed"; }
    }
    old.token = null;
  }
  async function deactivate(forget, revoke = true) {
    try { if (forget) await forgetCredential(); }
    finally { await disposeActive(revoke); }
  }
  async function expireCredential() {
    state = "error"; lastError = "remote_auth_failed";
    try { await deactivate(true, false); }
    catch (err) { lastError = safeError(err); }
  }
  function openConnection(next, token) {
    const bridge = options.createBridge({serverUrl: next.serverUrl, localUrl: options.localUrl(), sessionIds: [...next.sessionIds],
      ...(next.v2 ? {shareMode: next.shareMode} : {}), ...(next.workbench ? {workbench: true} : {}),
      deviceToken: token, journalPath, insecureLocalTest: options.insecureLocalTest === true});
    active = {serverUrl: next.serverUrl, token, bridge, failures: 0};
    lastSyncAt = null; lastError = null;
    return active;
  }
  function schedule(connection, generation) {
    if (closed || active !== connection || epoch !== generation) return;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void enqueue(() => poll(connection, generation));
    }, Math.min(60000, (options.pollMs || 2000) * 2 ** connection.failures));
    timer.unref?.();
  }
  async function poll(connection, generation) {
    if (closed || epoch !== generation || active !== connection) return;
    try {
      await connection.bridge.tick();
      if (epoch !== generation) return;
      state = "connected"; lastSyncAt = new Date().toISOString(); lastError = null;
      connection.failures = 0;
    } catch (err) {
      if (epoch !== generation) return;
      state = "error"; lastError = safeError(err);
      if (lastError === "remote_auth_failed") {
        // The relay rejected this device. Retrying won't fix a revoked token.
        await expireCredential();
        return;
      }
      connection.failures = Math.min(5, connection.failures + 1);
    }
    schedule(connection, generation);
  }
  function restore() {
    // A user operation always wins against a delayed startup hook.
    if (closed || epoch !== 0 || !config.rememberDevice) return Promise.resolve(status());
    const generation = ++epoch;
    state = "connecting";
    return enqueue(async () => {
      if (generation !== epoch) return status();
      try {
        checkSessions(config);
        const token = await credentials.read(config);
        if (generation === epoch) await poll(openConnection(config, token), generation);
      } catch (err) {
        if (generation === epoch) { state = "error"; lastError = safeError(err); }
      }
      return status();
    });
  }
  function connect(body) {
    if (closed) return Promise.reject(error("remote_control_closed", 409));
    if (!record(body) || Object.keys(body).some(k => !["serverUrl", "deviceToken", "sessionIds", "shareMode", "rememberDevice", "workbench"].includes(k))) return Promise.reject(error("invalid_remote_connection"));
    let next;
    try {
      next = normalizeConfig(body);
      if (typeof body.deviceToken !== "string" || !/^\S{32,4096}$/.test(body.deviceToken)) throw error("invalid_device_token");
      checkSessions(next);
    } catch (err) { return Promise.reject(err.statusCode ? err : error("invalid_shared_sessions")); }
    const token = body.deviceToken;
    const generation = ++epoch;
    clearTimer();
    requestStop();
    state = "connecting";
    return enqueue(async () => {
      if (epoch !== generation || closed) throw error("remote_operation_superseded", 409);
      let staged = false;
      try {
        await deactivate(true);
        if (epoch !== generation || closed) throw error("remote_operation_superseded", 409);
        // Mark the slot before writing. A crashed helper may have committed a
        // credential even if its response was lost. Only a real sync opts in.
        persistConfig({...next, rememberDevice: false, credentialRemovalPending: next.rememberDevice});
        if (next.rememberDevice) {
          staged = true;
          await credentials.write(next, token);
          if (epoch !== generation || closed) throw error("remote_operation_superseded", 409);
        }
        const connection = openConnection(next, token);
        await connection.bridge.tick();
        if (epoch !== generation || closed || active !== connection) throw error("remote_operation_superseded", 409);
        if (next.rememberDevice) persistConfig(next);
        state = "connected"; lastSyncAt = new Date().toISOString();
        schedule(connection, generation);
        return status();
      } catch (err) {
        try {
          if (staged && ["remote_credential_unavailable", "remote_credential_too_large"].includes(err?.message)) {
            persistConfig({...config, credentialRemovalPending: false});
          }
          await deactivate(staged && config.credentialRemovalPending, err?.message !== "remote_auth_failed");
        } catch (cleanupError) { err = cleanupError; }
        if (epoch === generation && !closed) { state = "error"; lastError = safeError(err); }
        throw error(safeError(err), err?.statusCode || 502);
      }
    });
  }
  function halt(forget) {
    ++epoch;
    clearTimer();
    requestStop();
    state = "disconnected";
    return enqueue(async () => {
      if (active) lastError = null;
      try { await deactivate(forget); }
      catch (err) { state = "error"; lastError = safeError(err); throw err; }
      state = "disconnected";
      return status();
    });
  }
  function disconnect() {
    if (closed) return Promise.reject(error("remote_control_closed", 409));
    return halt(true);
  }
  function pairing() {
    const generation = epoch;
    return enqueue(async () => {
      const connection = active;
      if (closed || !connection || generation !== epoch || !status().online) throw error("remote_not_connected", 409);
      const result = await deviceRequest(connection, "/remote/device/pairing");
      if (generation !== epoch || active !== connection || closed) throw error("remote_operation_superseded", 409);
      if (!result || !/^[A-HJ-NP-Z2-9]{10}$/.test(result.code || "") || !Number.isFinite(Date.parse(result.expiresAt))) throw error("remote_invalid_response", 502);
      return {code: result.code, expiresAt: result.expiresAt, serverUrl: connection.serverUrl, mobileUrl: connection.serverUrl + "/mobile/",
        qr: {v: 2, url: connection.serverUrl, code: result.code}};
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
    return halt(false);
  }
  return {status, restore, connect, disconnect, pairing, apps, revokeApp, close};
}

module.exports = {createRemoteControl};
