"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const {createRemoteControl} = require("./remote-control");

const fail = (code, statusCode = 400) => Object.assign(new Error(code), {statusCode});
const loopback = "127.0.0.1";
function privateIPv4(host) {
  if (!net.isIPv4(host)) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function localPrivateIPv4() {
  try {
    const ifaces = os.networkInterfaces();
    const out = [];
    for (const [name, list] of Object.entries(ifaces || {})) {
      for (const item of list || []) {
        if (!item || item.internal || item.family !== "IPv4") continue;
        if (!privateIPv4(item.address)) continue;
        if (!out.some(x => x.address === item.address)) out.push({name, address: item.address});
      }
    }
    return out;
  } catch { return []; }
}

// Node provides keys, signatures and certificate parsing but no X.509 issuer.
// Encode only the fixed fields of a single self-signed, IP-bound leaf. No
// system certificate installation, external openssl command, or key file.
function temporaryTls(host) {
  const {privateKey, publicKey} = crypto.generateKeyPairSync("ec", {namedCurve: "prime256v1"});
  function der(tag, ...parts) {
    const data = Buffer.concat(parts), n = data.length;
    const length = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
    return Buffer.concat([Buffer.from([tag, ...length]), data]);
  }
  const seq = (...parts) => der(0x30, ...parts);
  const oid = hex => der(6, Buffer.from(hex, "hex"));
  function date(ms) {
    const utc = new Date(ms), text = utc.toISOString().slice(0, 19).replace(/\D/g, "") + "Z";
    return utc.getUTCFullYear() < 2050 ? der(23, Buffer.from(text.slice(2))) : der(24, Buffer.from(text));
  }
  const name = seq(der(0x31, seq(oid("550403"), der(12, Buffer.from("Huixin LAN")))));
  const algorithm = seq(oid("2a8648ce3d040302")); // ecdsa-with-SHA256
  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 127) || 1;
  const ip = der(0x87, Buffer.from(host.split(".").map(Number)));
  const san = seq(oid("551d11"), der(4, seq(ip)));
  const now = Date.now();
  const info = seq(der(0xa0, der(2, Buffer.from([2]))), der(2, serial), algorithm, name,
    seq(date(now - 300000), date(now + 365 * 86400000)), name,
    publicKey.export({type:"spki", format:"der"}), der(0xa3, seq(san)));
  const signature = crypto.sign("sha256", info, privateKey);
  const cert = new crypto.X509Certificate(seq(info, algorithm, der(3, Buffer.from([0]), signature)));
  return {key:privateKey.export({type:"pkcs8", format:"pem"}), cert:cert.toString()};
}

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    function onError() { reject(fail("lan_address_unavailable", 503)); }
    server.once("error", onError);
    server.listen({host, port, exclusive:true}, () => {
      server.off("error", onError);
      resolve();
    });
  });
}
async function closeListener(server) {
  if (!server) return;
  await new Promise((resolve, reject) => {
    server.close(err => err && err.code !== "ERR_SERVER_NOT_RUNNING" ? reject(err) : resolve());
    server.closeAllConnections();
  });
}

function gateway(session, tls, allowed) {
  const server = https.createServer({key:tls.key, cert:tls.cert, minVersion:"TLSv1.2",
    handshakeTimeout:10000, requestTimeout:15000, headersTimeout:10000}, (req, res) => {
    function deny(status, code) {
      res.writeHead(status, {"Content-Type":"application/json", "Cache-Control":"no-store", Connection:"close"});
      res.end(JSON.stringify({error:{code}}));
    }
    const origin = session.origin;
    if (!origin || session.stopping) return deny(503, "lan_unavailable");
    if (!allowed(req.socket.remoteAddress)) return deny(403, "invalid_peer");
    if (req.headers.host !== origin.host || req.headersDistinct.host?.length !== 1) return deny(403, "invalid_host");
    if (req.headers.origin !== undefined && (req.headers.origin !== origin.origin || req.headersDistinct.origin?.length !== 1)) {
      return deny(403, "invalid_origin");
    }
    // No absolute URLs, dot segments, encoded separators or non-App routes.
    if (!/^\/remote\/app(?:\/[A-Za-z0-9_-]+)+$/.test(req.url.split("?", 1)[0])) return deny(404, "not_found");
    // Reuse the same v2 handler, including auth, rate limits, long polls and
    // revocation. Keep the real TLS socket and peer, never proxy user URLs.
    req.headers.host = session.internal.host;
    if (req.headers.origin) req.headers.origin = session.internal.origin;
    session.relay.emit("request", req, res);
  });
  server.maxConnections = 48;
  server.on("connection", socket => {
    if (!allowed(socket.remoteAddress) || session.stopping) return socket.destroy();
    session.sockets.add(socket);
    socket.once("close", () => session.sockets.delete(socket));
  });
  return server;
}

function createLanControl(options = {}) {
  const dataDir = path.resolve(options.dataDir);
  const allowed = options.insecureLocalTest === true ? ip => ip === loopback : privateIPv4;
  let current = null, closed = false;
  function status() {
    const addresses = localPrivateIPv4();
    if (!current?.origin || current.stopping) return {
      state:current && !current.stopping ? "connecting" : "disconnected", online:false, serverUrl:"", addresses,
    };
    const {online, state, lastError, lastSyncAt, sharedCount, truncated,
      shareMode, sessionIds, workbench, workbenchError} = current.control.status();
    return {online, state, lastError, lastSyncAt, sharedCount, truncated, shareMode, sessionIds, workbench,
      ...(workbenchError ? {workbenchError} : {}),
      serverUrl:current.origin.origin, fingerprint256:current.fingerprint256, ephemeral:!!current.temporary, addresses};
  }
  function validate(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some(k => !["host","port","shareMode","sessionIds","workbench"].includes(k))) {
      throw fail("invalid_lan_connection");
    }
    const {host, port = 8791, shareMode = "selected", sessionIds = [], workbench = false} = input;
    if (!allowed(host)) throw fail("invalid_lan_address");
    if (!Number.isInteger(port) || port > 65535 || (port < 1024 && !(host === loopback && port === 0))) throw fail("invalid_lan_port");
    if (!["selected","all"].includes(shareMode)) throw fail("invalid_share_mode");
    if (typeof workbench !== "boolean" || (workbench && shareMode !== "all")) throw fail("invalid_workbench_scope");
    if (!Array.isArray(sessionIds) || sessionIds.length > 20 || new Set(sessionIds).size !== sessionIds.length ||
        sessionIds.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) ||
        (shareMode === "selected" && sessionIds.length === 0)) throw fail("invalid_shared_sessions");
    return {host, port, shareMode, sessionIds:[...sessionIds], workbench};
  }
  function assertOpen(s) {
    if (s !== current || s.stopping || closed) throw fail("remote_operation_superseded", 409);
  }
  async function start(s, {host, port, shareMode, sessionIds, workbench}) {
    const tls = options.tls ?? temporaryTls(host);
    let privateKey;
    try {
      const certificate = new crypto.X509Certificate(tls.cert);
      privateKey = crypto.createPrivateKey(tls.key);
      if (!certificate.checkPrivateKey(privateKey) || !certificate.checkIP(host) ||
          Date.now() < certificate.validFromDate || Date.now() >= certificate.validToDate) {
        throw fail("invalid_lan_tls");
      }
      s.fingerprint256 = certificate.fingerprint256;
      s.gateway = gateway(s, tls, allowed);
    } catch { throw fail("invalid_lan_tls", 503); }
    fs.mkdirSync(dataDir, {recursive:true, mode:0o700});
    // Stable credentials can only resume with the same certificate, endpoint
    // and explicit sharing scope. A temporary certificate has no durable apps.
    const scope = JSON.stringify([s.fingerprint256, host, port, shareMode, [...sessionIds].sort(), workbench]);
    const scopeId = crypto.createHash("sha256").update(scope).digest("hex");
    if (!options.tls) s.temporary = fs.mkdtempSync(path.join(dataDir, "temporary-"));
    const root = s.temporary || path.join(dataDir, scopeId);
    const deviceToken = crypto.randomBytes(32).toString("base64url");
    // The relay also uses its v1 secret to fingerprint v2 idempotency keys.
    // Derive a stable, domain-separated secret; v1 login stays disabled.
    const mobileToken = crypto.createHmac("sha256", privateKey.export({format:"der",type:"pkcs8"}))
      .update("Huixin LAN v2 " + scopeId).digest("base64url");
    const createServer = options.createRemoteServer || require("../../remote/server.cjs").createRemoteServer;
    s.relay = createServer({dataDir:path.join(root, "relay"), publicOrigin:"http://127.0.0.1:0",
      insecureLocalTest:true, embeddedLan:true, mobileToken, deviceToken});
    await listen(s.relay, loopback, 0);
    assertOpen(s);
    s.internal = new URL("http://127.0.0.1:" + s.relay.address().port);
    s.control = createRemoteControl({dataDir:path.join(root, "bridge"), keyring:{}, localUrl:options.localUrl,
      createBridge:options.createBridge, getSession:options.getSession, pollMs:options.pollMs, insecureLocalTest:true});
    await s.control.connect({serverUrl:s.internal.origin, deviceToken, sessionIds, shareMode, ...(workbench ? {workbench} : {})});
    assertOpen(s);
    // Never open a public-facing socket until the initial scoped mirror is ready.
    await listen(s.gateway, host, port);
    assertOpen(s);
    s.origin = new URL("https://" + host + ":" + s.gateway.address().port);
  }
  async function dispose(s) {
    try {
      for (const socket of s.sockets) socket.destroy();
      const [, stopped] = await Promise.allSettled([s.ready, s.control?.close()]);
      await Promise.all([closeListener(s.gateway), closeListener(s.relay)]);
      if (s.temporary) {
        const dir = fs.realpathSync.native(s.temporary);
        const expected = path.join(fs.realpathSync.native(dataDir), path.basename(s.temporary));
        if (dir !== expected || !/^temporary-[a-zA-Z0-9]+$/.test(path.basename(dir))) {
          throw fail("lan_cleanup_failed", 503);
        }
        await fs.promises.rm(dir, {recursive:true, maxRetries:3});
      }
      if (stopped.status === "rejected") throw fail("remote_bridge_stop_failed", 503);
    } catch (err) {
      if (err.message === "remote_bridge_stop_failed") throw err;
      throw fail("lan_cleanup_failed", 503);
    }
    finally { if (s === current) current = null; }
  }
  async function disconnect() {
    const s = current;
    if (s) await (s.stopping ??= dispose(s));
    return status();
  }
  async function connect(input) {
    if (closed) throw fail("remote_control_closed", 409);
    if (current) throw fail("lan_already_active", 409);
    const config = validate(input);
    const s = current = {sockets:new Set()};
    try {
      s.ready = start(s, config);
      await s.ready;
      assertOpen(s);
      return status();
    } catch (err) {
      await (s.stopping ??= dispose(s));
      if (err?.statusCode && /^[a-z][a-z0-9_]{0,79}$/.test(err.message)) throw err;
      throw fail("lan_unavailable", 503);
    }
  }
  function active() {
    if (!current?.origin || current.stopping || closed) throw fail("remote_not_connected", 409);
    return current;
  }
  async function pairing() {
    const s = active();
    const {code, expiresAt} = await s.control.pairing();
    assertOpen(s);
    const serverUrl = s.origin.origin, fingerprint256 = s.fingerprint256;
    return {code, expiresAt, serverUrl, fingerprint256, qr:{v:2, url:serverUrl, code, fingerprint256}};
  }
  return {status, connect, disconnect, pairing, apps:async () => active().control.apps(),
    revokeApp:async id => active().control.revokeApp(id), close() { closed = true; return disconnect(); }};
}

module.exports = {createLanControl, temporaryTls};
