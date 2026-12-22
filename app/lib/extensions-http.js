"use strict";

const http = require("node:http");

const CONTROL_PREFIX = /^\/api\/extensions(?:\/|$)/;
const PROXY_ROUTE = /^\/ext\/([a-zA-Z0-9_-]{1,64})(\/.*)?$/;
const MAX_PROXY_BODY_BYTES = 4 * 1024 * 1024;

function fail(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function isExtensionRoute(pathname) {
  return CONTROL_PREFIX.test(pathname) || PROXY_ROUTE.test(pathname);
}

function assertLocalSameOrigin(req, port, { hostParts, isLocalHostname, requireOriginOnWrite = true }) {
  const peer = String(req.socket?.remoteAddress || "").replace(/^::ffff:/, "");
  const headers = req.headers || {};
  const host = hostParts(headers.host);
  const method = String(req.method || "GET").toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  const expectedOrigin = `http://${headers.host}`;
  if (!isLocalHostname(peer)) throw fail(403, "local_only");
  if (port > 0 && Number(host.port) !== Number(port)) throw fail(403, "same_origin_required");
  if (headers.origin && headers.origin !== expectedOrigin) throw fail(403, "same_origin_required");
  if (!isRead && requireOriginOnWrite && headers.origin && headers.origin !== expectedOrigin) {
    throw fail(403, "same_origin_required");
  }
  const site = headers["sec-fetch-site"];
  if (site && !["same-origin", "none"].includes(site)) throw fail(403, "same_origin_required");
}

function proxyRequestToSidecar(req, res, { port, token, targetPath }) {
  return new Promise((resolve) => {
    const fwdHeaders = {
      host: `127.0.0.1:${port}`,
      "x-sidecar-token": token,
    };
    const passKeys = ["accept", "accept-language", "content-type", "content-length", "cache-control", "if-none-match", "if-modified-since"];
    for (const k of passKeys) {
      if (req.headers[k] !== undefined) fwdHeaders[k] = req.headers[k];
    }

    const upstream = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: targetPath,
        method: req.method || "GET",
        headers: fwdHeaders,
        timeout: 60000,
      },
      (upRes) => {
        const resHeaders = { ...upRes.headers };
        // Remove hop-by-hop headers & ensure same-origin embeddable
        delete resHeaders["transfer-encoding"];
        delete resHeaders["connection"];
        delete resHeaders["keep-alive"];
        delete resHeaders["x-frame-options"];
        resHeaders["cache-control"] = "no-store";
        resHeaders["cross-origin-resource-policy"] = "same-origin";
        res.writeHead(upRes.statusCode || 502, resHeaders);
        upRes.pipe(res);
        upRes.once("end", resolve);
        upRes.once("error", () => {
          if (!res.destroyed) res.destroy();
          resolve();
        });
      }
    );

    upstream.once("timeout", () => {
      upstream.destroy(new Error("插件服务响应超时"));
    });
    upstream.once("error", (err) => {
      if (!res.headersSent && !res.destroyed) {
        const payload = Buffer.from(JSON.stringify({ error: err.message || "插件服务不可用" }), "utf8");
        res.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.length,
          "Cache-Control": "no-store",
        });
        res.end(payload);
      } else if (!res.destroyed) {
        res.destroy();
      }
      resolve();
    });

    req.once("aborted", () => upstream.destroy());

    if (req.method === "GET" || req.method === "HEAD") {
      upstream.end();
      return;
    }

    let received = 0;
    req.on("data", (chunk) => {
      received += chunk.length;
      if (received > MAX_PROXY_BODY_BYTES) {
        upstream.destroy(new Error("请求体过大"));
        if (!res.headersSent) {
          res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "请求体超过上限" }));
        }
        return;
      }
      upstream.write(chunk);
    });
    req.once("end", () => upstream.end());
    req.once("error", () => upstream.destroy());
  });
}

function renderProxyErrorHtml(title, detail) {
  const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;font:13.5px/1.6 "Segoe UI","PingFang SC",system-ui,sans-serif;background:#141418;color:#e4e4e8;display:grid;place-items:center;padding:20px}
@media(prefers-color-scheme:light){html,body{background:#f5f6f8;color:#1c1d20}.card{background:#fff;border-color:rgba(0,0,0,.09)}}
.card{max-width:360px;width:100%;padding:22px;border-radius:14px;background:#1c1c22;border:1px solid rgba(255,255,255,.1);text-align:center}
h2{margin:0 0 8px;font-size:15px}p{margin:0 0 16px;font-size:12.5px;opacity:.76;word-break:break-word}
button{height:32px;padding:0 16px;border-radius:9px;border:0;background:#ea6e36;color:#fff;font:600 12.5px/1 inherit;cursor:pointer}
</style></head><body><div class="card"><h2>${esc(title)}</h2><p>${esc(detail)}</p><button onclick="location.reload()">重新加载</button></div></body></html>`;
}

async function serveExtensionRoute(req, res, url, extensionsHost, helpers) {
  const { pathname } = url;
  const method = String(req.method || "GET").toUpperCase();
  const { port, hostParts, isLocalHostname, readJson, sendJson } = helpers;

  assertLocalSameOrigin(req, port, { hostParts, isLocalHostname });

  // 1) Reverse proxy `/ext/:id` and `/ext/:id/*`
  const proxyMatch = PROXY_ROUTE.exec(pathname);
  if (proxyMatch) {
    const extId = proxyMatch[1];
    const subPath = proxyMatch[2];
    if (!subPath) {
      res.writeHead(302, {
        Location: `/ext/${encodeURIComponent(extId)}/${url.search || ""}`,
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }

    try {
      const rt = await extensionsHost.ensureRunning(extId);
      if (rt.kind === "web") {
        res.writeHead(302, { Location: rt.url, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      const targetPath = `${subPath}${url.search || ""}`;
      await proxyRequestToSidecar(req, res, { port: rt.port, token: rt.token, targetPath });
    } catch (err) {
      const wantsHtml = method === "GET" && String(req.headers.accept || "").includes("text/html");
      if (wantsHtml && !res.headersSent) {
        const html = Buffer.from(renderProxyErrorHtml("拓展插件暂不可用", err.message || String(err)), "utf8");
        res.writeHead(err.statusCode || 502, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": html.length,
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }
      throw err;
    }
    return;
  }

  // 2) Extension management APIs `/api/extensions*`
  if (pathname === "/api/extensions" && method === "GET") {
    sendJson(res, 200, extensionsHost.list());
    return;
  }

  if (pathname === "/api/extensions/scan" && method === "GET") {
    const scanned = typeof extensionsHost.scanLocalExtensions === "function"
      ? extensionsHost.scanLocalExtensions()
      : extensionsHost.scanAntigravityPlugins();
    sendJson(res, 200, scanned);
    return;
  }

  if (pathname === "/api/extensions/register" && method === "POST") {
    const body = await readJson(req, 32768);
    sendJson(res, 201, extensionsHost.registerExtension(body));
    return;
  }

  const actionMatch = pathname.match(/^\/api\/extensions\/([a-zA-Z0-9_-]{1,64})\/(start|stop|restart)$/);
  if (actionMatch && method === "POST") {
    const extId = actionMatch[1];
    const action = actionMatch[2];
    await readJson(req, 4096).catch(() => ({}));
    if (action === "start") {
      await extensionsHost.ensureRunning(extId);
      const def = extensionsHost.getDefinition(extId);
      sendJson(res, 200, { ok: true, extension: def ? extensionsHost.toPublicInfo(def) : null });
      return;
    }
    if (action === "stop") {
      const out = await extensionsHost.stop(extId);
      const def = extensionsHost.getDefinition(extId);
      sendJson(res, 200, { ...out, extension: def ? extensionsHost.toPublicInfo(def) : null });
      return;
    }
    if (action === "restart") {
      sendJson(res, 200, await extensionsHost.restart(extId));
      return;
    }
  }

  const itemMatch = pathname.match(/^\/api\/extensions\/([a-zA-Z0-9_-]{1,64})$/);
  if (itemMatch) {
    const extId = itemMatch[1];
    if (method === "GET") {
      const def = extensionsHost.getDefinition(extId);
      if (!def) throw fail(404, "未找到该拓展插件");
      sendJson(res, 200, { extension: extensionsHost.toPublicInfo(def) });
      return;
    }
    if (method === "PATCH") {
      const body = await readJson(req, 4096);
      if (!body || typeof body !== "object" || typeof body.enabled !== "boolean") {
        throw fail(400, "缺少 enabled 布尔参数");
      }
      sendJson(res, 200, await extensionsHost.setEnabled(extId, body.enabled));
      return;
    }
    if (method === "DELETE") {
      sendJson(res, 200, await extensionsHost.removeExtension(extId));
      return;
    }
  }

  throw fail(404, "extension_route_not_found");
}

module.exports = {
  isExtensionRoute,
  serveExtensionRoute,
};
