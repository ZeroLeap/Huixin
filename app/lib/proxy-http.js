"use strict";

const http = require("node:http");
const https = require("node:https");
const tls = require("node:tls");
const zlib = require("node:zlib");
const systemProxy = require("./system-proxy");

const BODY_LIMIT = 4 * 1024 * 1024;

function responseTooLarge() {
  return Object.assign(new Error("响应体过大"), { code: "RESPONSE_TOO_LARGE" });
}

function decompressBody(buffer, contentEncoding, maxBytes) {
  const enc = String(contentEncoding || "").toLowerCase();
  const limits = { maxOutputLength: maxBytes };
  if (enc === "gzip") return zlib.gunzipSync(buffer, limits);
  if (enc === "deflate") return zlib.inflateSync(buffer, limits);
  if (enc === "br") return zlib.brotliDecompressSync(buffer, limits);
  return buffer;
}

function selectProxyForUrl(target, env) {
  const get = (name) => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name && env[k]?.trim());
    return key ? env[key].trim() : "";
  };
  const raw = get("HTTPS_PROXY") || get("ALL_PROXY") || get("HTTP_PROXY");
  if (!raw) return null;
  for (const part of get("NO_PROXY").split(/[;,]/)) {
    const rule = part.trim().toLowerCase().replace(/^\*\./, ".");
    if (!rule) continue;
    const host = rule.includes(":") ? target.hostname + ":" + (target.port || "443") : target.hostname;
    if (rule === "*" || rule === host || (rule.startsWith(".") && host.endsWith(rule))) return null;
  }
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "http://" + raw;
  if (!URL.canParse(url)) throw new Error("系统代理地址无效");
  const proxy = new URL(url);
  if (!["http:", "https:"].includes(proxy.protocol)) throw new Error("账号请求需要 HTTP 或 HTTPS 代理");
  return proxy;
}

function isRetryableTransportError(err) {
  if (!err || err.code === "ABORT_ERR" || err.code === "RESPONSE_TOO_LARGE") return false;
  if (["TIMEOUT", "ETIMEDOUT", "ECONNRESET", "EPIPE", "ECONNABORTED", "ERR_SSL_UNEXPECTED_EOF_WHILE_READING"].includes(err.code)) {
    return true;
  }
  const msg = String(err.message || "");
  return /socket disconnected|secure TLS|socket hang up|ECONNRESET|ETIMEDOUT|请求超时|TLS/i.test(msg);
}

// Shared quota/OAuth/avatar transport. The deadline covers system discovery, CONNECT, TLS and the body.
async function requestViaSystemProxyOnce({
  url, method = "GET", headers = {}, body = null, timeoutMs = 15000, signal, env = process.env,
  responseType = "json", maxBytes = BODY_LIMIT,
}) {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new Error("账号请求需要 HTTPS");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BODY_LIMIT) {
    throw new RangeError("无效的响应体大小上限");
  }
  const reqHeaders = { Accept: "application/json", "Accept-Encoding": "gzip, deflate", ...headers };
  const bodyBuf = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  if (bodyBuf) reqHeaders["Content-Length"] = String(bodyBuf.length);

  return new Promise((resolve, reject) => {
    let settled = false;
    let tunnelSocket = null;
    let req = null;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (err) {
        req?.destroy();
        tunnelSocket?.destroy();
        reject(err);
      } else {
        resolve(result);
      }
    };
    const timer = setTimeout(() => finish(Object.assign(new Error("请求超时"), { code: "TIMEOUT" })), timeoutMs);
    const abort = () => finish(Object.assign(new Error("请求已取消"), { code: "ABORT_ERR" }));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });

    const handleResponse = (res) => {
      res.on("error", finish);
      if (Number(res.headers["content-length"]) > maxBytes) return finish(responseTooLarge());
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) return finish(responseTooLarge());
        chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        let decoded;
        try {
          decoded = decompressBody(Buffer.concat(chunks, total), res.headers["content-encoding"], maxBytes);
        } catch (err) {
          if (err.code === "ERR_BUFFER_TOO_LARGE") return finish(responseTooLarge());
          return finish(new Error("响应体过大或压缩数据无效"));
        }
        if (responseType === "buffer") {
          return finish(null, { status: res.statusCode || 0, headers: res.headers, data: decoded });
        }
        const text = decoded.toString("utf8");
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { /* OAuth errors may be plain text. */ }
        finish(null, { status: res.statusCode || 0, headers: res.headers, text, data });
      });
    };

    const send = () => {
      let agent = false;
      if (tunnelSocket) {
        // agent:false creates Node's own Agent which ignores an options.createConnection override.
        // A single-use agent must bind TLS to the exact socket returned by CONNECT.
        agent = new https.Agent({ keepAlive: false });
        agent.createConnection = () => tls.connect({
          socket: tunnelSocket,
          servername: target.hostname,
          ALPNProtocols: ["http/1.1"],
        });
      }
      req = https.request({
        hostname: target.hostname, port: target.port || 443, path: target.pathname + target.search,
        method, headers: reqHeaders, agent,
      }, handleResponse);
      req.on("error", finish);
      req.end(bodyBuf);
    };

    systemProxy.withSystemProxyEnvAsync(env).then((resolved) => {
      if (settled) return;
      const proxy = selectProxyForUrl(target, resolved);
      if (!proxy) return send();
      const authority = target.hostname + ":" + (target.port || "443");
      const proxyHeaders = { Host: authority };
      if (proxy.username) {
        const credentials = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
        proxyHeaders["Proxy-Authorization"] = "Basic " + Buffer.from(credentials).toString("base64");
      }
      const proxyMod = proxy.protocol === "https:" ? https : http;
      req = proxyMod.request({
        hostname: proxy.hostname, port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
        method: "CONNECT", path: authority, headers: proxyHeaders, agent: false,
      });
      req.on("connect", (res, socket, head) => {
        if (settled) return socket.destroy();
        tunnelSocket = socket;
        if (typeof socket.once === "function") socket.once("error", finish);
        if (res.statusCode !== 200) return finish(new Error(`系统代理连接失败（HTTP ${res.statusCode}）`));
        if (head && head.length && typeof socket.unshift === "function") socket.unshift(head);
        try { send(); } catch (err) { finish(err); }
      });
      req.on("error", finish);
      req.end();
    }).catch(finish);
  });
}

async function requestViaSystemProxy(options = {}) {
  const maxRetries = Number.isSafeInteger(options.retries) ? Math.max(0, Math.min(2, options.retries)) : 0;
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await requestViaSystemProxyOnce(options);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || options.signal?.aborted || !isRetryableTransportError(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
      if (options.signal?.aborted) throw err;
    }
  }
  throw lastErr;
}

module.exports = { requestViaSystemProxy };
