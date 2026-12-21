"use strict";

const http = require("node:http");
const { Duplex } = require("node:stream");
const { randomUUID } = require("node:crypto");
const { fail } = require("./ssh-workspace-sftp");

const hopHeaders = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade", "proxy-connection"];
const localHeaders = ["host", "cookie", "set-cookie", "authorization", "www-authenticate", "referer",
  "origin", "forwarded", "expect", "alt-svc", "refresh", "clear-site-data", "service-worker-allowed"];

function forwardedHeaders(headers) {
  const skipped = new Set([...hopHeaders, ...localHeaders, ...(headers.connection || "")
    .toLowerCase().split(",").map(s => s.trim())]);
  const result = Object.create(null);
  for (const [key, value] of Object.entries(headers)) {
    if (!skipped.has(key) && !/^(x-forwarded-|access-control-|sec-fetch-)/.test(key)) result[key] = value;
  }
  return result;
}

function validPath(value) {
  if (typeof value !== "string" || !value.startsWith("/") || value.length > 8192 || /\/\/|[\\#\x00-\x1f\x7f]/.test(value)) return false;
  try {
    return value.split("/").every(part => {
      const decoded = decodeURIComponent(part);
      return decoded !== "." && decoded !== ".." && !/[/\\%?#\x00-\x1f\x7f]/.test(decoded);
    });
  } catch { return false; }
}

function proxyPrefix(value) {
  if (value === undefined || value === "") return "/";
  if (!validPath(value) || value.includes("?") || /[^\x21-\x7e]/.test(value)) throw fail("invalid_proxy_path_prefix", 400);
  return value.replace(/\/$/, "") || "/";
}

function localRedirect(location, target, upstreamPath, prefix) {
  let url;
  try { url = new URL(location, target + upstreamPath); } catch { throw fail("ssh_proxy_invalid_redirect"); }
  if (url.origin !== target || url.username || url.password || !validPath(url.pathname) ||
      prefix && url.pathname !== prefix && !url.pathname.startsWith(prefix + "/")) throw fail("ssh_proxy_redirect_outside_target");
  return (url.pathname.slice(prefix.length) || "/") + url.search + url.hash;
}

function createSshHttpProxy({ listenPort, targetPort, pathPrefix, openChannel, stopChild }) {
  const id = randomUUID();
  const prefix = pathPrefix === "/" ? "" : pathPrefix;
  const authority = "127.0.0.1:" + targetPort;
  const target = new URL("http://" + authority).origin;
  // Desktop Chrome resolves *.localhost to loopback. An opaque hostname per
  // listener isolates host cookies; an IP:port alone would share those cookies.
  const listenHost = "mh-" + id + ".localhost";
  const children = new Set();
  const sockets = new Set();
  let ending = false, closeWork, publicState;
  const server = http.createServer({ headersTimeout: 20000, requestTimeout: 120000, maxHeaderSize: 16384 }, (req, res) => {
    function send(status, message) {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", connection: "close" });
      res.end(message);
    }
    if (ending || !publicState) { send(503, "proxy_closed"); return; }
    const ownHost = listenHost + ":" + server.address().port;
    const ownOrigin = new URL("http://" + ownHost).origin;
    const site = req.headers["sec-fetch-site"];
    const sameSiteNavigation = site === "same-site" && req.headers["sec-fetch-mode"] === "navigate" && ["GET", "HEAD"].includes(req.method);
    if (!/^127\./.test(req.socket.remoteAddress || "") || (req.headers.host !== ownHost && !(ownHost.endsWith(":80") && req.headers.host === listenHost)) ||
        req.headers.origin && req.headers.origin !== ownOrigin ||
        site && !["none", "same-origin"].includes(site) && !sameSiteNavigation ||
        req.headers["service-worker"] || req.headers["sec-fetch-dest"] === "serviceworker") {
      send(403, "proxy_origin_denied"); return;
    }
    if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(req.method)) { send(405, "proxy_method_denied"); return; }
    const requestedPath = req.url.split("?", 1)[0];
    if (!validPath(requestedPath) || req.url.includes("#")) { send(400, "invalid_proxy_target"); return; }
    let child;
    try { child = openChannel(); } catch (e) { send(e.statusCode || 502, "ssh_proxy_channel_unavailable"); return; }
    children.add(child);
    child.once("close", () => children.delete(child));
    const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
    stream.on("error", () => {}); // ClientRequest reports the transport failure.
    const upstreamPath = prefix + req.url;
    const headers = forwardedHeaders(req.headers);
    headers.host = authority;
    headers.connection = "close";
    let upstream, timer, finished = false;
    function release() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      upstream?.destroy();
      if (children.has(child)) stopChild(child).catch(() => { /* Still owned; close() retries and verifies. */ });
    }
    function upstreamError() {
      if (finished) return;
      send(502, "ssh_proxy_upstream_unavailable");
      release();
    }
    try {
      upstream = http.request({ method: req.method, hostname: "127.0.0.1", port: targetPort,
        path: upstreamPath, headers, createConnection: () => stream }, reply => {
        try {
          const responseHeaders = forwardedHeaders(reply.headers);
          if (reply.headers.location) responseHeaders.location = localRedirect(reply.headers.location, target, upstreamPath, prefix);
          const policies = [reply.headers["content-security-policy"], "worker-src 'none'; frame-ancestors 'none'"].filter(Boolean);
          responseHeaders["content-security-policy"] = policies;
          responseHeaders["cross-origin-resource-policy"] = "same-origin";
          responseHeaders["referrer-policy"] = "no-referrer";
          responseHeaders["cache-control"] = "no-store";
          res.writeHead(reply.statusCode, responseHeaders);
          res.flushHeaders();
          timer.refresh();
          reply.on("data", () => timer.refresh());
          reply.on("error", upstreamError);
          reply.pipe(res);
        } catch { reply.on("error", () => {}); upstreamError(); }
      });
      timer = setTimeout(() => { send(504, "ssh_proxy_upstream_timeout"); release(); }, 60000);
      upstream.once("error", upstreamError);
      upstream.once("upgrade", (_response, socket) => { socket.destroy(); upstreamError(); });
      res.once("close", release);
      req.once("error", release);
      req.on("data", () => timer.refresh());
      req.pipe(upstream);
    } catch { upstreamError(); }
  });

  server.maxConnections = 32;
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  function rejectProtocol(socket, status) {
    socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n", () => socket.destroy());
  }
  server.on("connect", (_req, socket) => rejectProtocol(socket, "405 Method Not Allowed"));
  server.on("upgrade", (_req, socket) => rejectProtocol(socket, "426 Upgrade Required"));
  const ready = new Promise((resolve, reject) => {
    server.once("error", e => {
      reject(fail(e.code === "EADDRINUSE" ? "ssh_proxy_port_in_use" : "ssh_proxy_listen_failed", e.code === "EADDRINUSE" ? 409 : 503));
    });
    server.listen({ host: "127.0.0.1", port: listenPort, exclusive: true }, () => {
      const port = server.address().port;
      publicState = { id, listenPort: port, targetPort, pathPrefix, url: "http://" + listenHost + ":" + port + "/", status: "open" };
      resolve(publicState);
    });
  });
  async function close() {
    ending = true;
    if (closeWork) return closeWork;
    closeWork = (async () => {
      try { await ready; } catch { return; }
      const stopped = server.listening ? new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve())) : Promise.resolve();
      for (const socket of sockets) socket.destroy();
      const results = await Promise.allSettled([stopped, ...[...children].map(stopChild)]);
      const failure = results.find(r => r.status === "rejected");
      if (failure) throw failure.reason;
    })().finally(() => { closeWork = null; });
    return closeWork;
  }
  return { id, ready, close, state: () => !ending && publicState };
}

module.exports = { createSshHttpProxy, proxyPrefix };
