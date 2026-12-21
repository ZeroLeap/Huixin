"use strict";

const localPrefixes = /^\/api\/(ssh(?:\/|$)|memory\/(?:facts|vaults)(?:\/|$)|system-prompts$)/;
const sessionRoute = /^\/api\/sessions\/([A-Za-z0-9_-]{1,160})\/(panel|ssh)(?:\/|$)/;
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function isWorkbenchRoute(pathname) {
  return localPrefixes.test(pathname) || sessionRoute.test(pathname);
}

async function serveWorkbenchRoute(req, res, url, relay, { port, hostParts, isLocalHostname, readJson, sendJson }) {
  const { pathname, searchParams } = url;
  const { method, headers } = req;
  const read = method === "GET";
  const origin = "http://" + headers.host;
  const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  if (!isLocalHostname(peer) || Number(hostParts(headers.host).port) !== port
      || (!read || headers.origin) && headers.origin !== origin
      || headers["sec-fetch-site"] && !["same-origin", "none"].includes(headers["sec-fetch-site"])) {
    throw fail(403, "same_origin_required");
  }
  if (relay.closing) throw fail(503, "工作台正在关闭");
  const scoped = sessionRoute.exec(pathname);
  if (scoped) {
    relay.assertSessionContentAvailable?.(scoped[1]);
    relay.getSession(scoped[1]);
  }
  if (!["GET", "POST", "PUT", "DELETE"].includes(method)) throw fail(405, "method_not_allowed");
  const keys = [...searchParams.keys()];
  if ((!read && keys.length) || keys.length !== new Set(keys).size) throw fail(400, "invalid_query");
  // Terminal output, tunnel shutdown and SSH disconnect must keep working
  // if a disk error puts the session store into read-only mode.
  const persists = pathname === "/api/system-prompts" || pathname.startsWith("/api/memory/")
    || pathname === "/api/ssh/hosts/save" || pathname === "/api/ssh/hosts/remove"
    || scoped?.[2] === "panel" && pathname.includes("/panel/pages");
  const noBody = (method === "DELETE" || pathname === "/api/memory/facts/scan" || pathname === "/api/memory/facts/approve-all")
    && !headers["transfer-encoding"] && !Number(headers["content-length"]);
  // JSON can encode a one-byte text character using six ASCII bytes.
  const textLimit = pathname === "/api/memory/vaults/note" ? 1024 * 1024
    : scoped?.[2] === "panel" && pathname.includes("/panel/pages") ? 256 * 1024 : 0;
  const data = read ? Object.fromEntries(searchParams) : noBody ? {} : textLimit
    ? await readJson(req, textLimit * 6 + 32768, "文档请求超过大小限制") : await readJson(req);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw fail(400, "invalid_workbench_request");
  if (relay.closing) throw fail(503, "工作台正在关闭");
  if (scoped) relay.assertSessionContentAvailable?.(scoped[1]);
  if (!read && persists) relay.assertPersistenceWritable();
  let status = 200, result;
  if (scoped?.[2] === "panel") {
    ({ status, body: result } = await relay.panelWorkspace.dispatch({ method, pathname, body: data }));
  } else if (scoped?.[2] === "ssh") {
    result = await relay.sshChat.dispatch(method, pathname, data);
  } else if (pathname.startsWith("/api/ssh/")) {
    if (read && keys.length) throw fail(400, "invalid_query");
    if (pathname === "/api/ssh/tunnels/open" && data.direction === "reverse" && Number(data.targetPort) === port) {
      throw fail(403, "工作台监听端口不能通过反向隧道公开");
    }
    result = await relay.sshWorkspace.dispatch(method, pathname, data);
  } else if (pathname === "/api/system-prompts") {
    if (read && keys.some(key => key !== "name")) throw fail(400, "invalid_query");
    if (read) result = keys.length ? await relay.systemPrompts.read(data.name) : await relay.systemPrompts.list();
    else if (method === "POST") result = await relay.systemPrompts.write(data);
    else if (method === "DELETE") result = await relay.systemPrompts.remove(data);
    else throw fail(405, "method_not_allowed");
  } else if (pathname.startsWith("/api/memory/vaults")) {
    result = await relay.knowledgeVault.dispatch(method, pathname, data);
  } else if (pathname.startsWith("/api/memory/facts")) {
    if (read && keys.length) throw fail(400, "invalid_query");
    result = await relay.agentMemory.dispatch(method, pathname, data);
  } else throw fail(404, "workbench_route_not_found");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  sendJson(res, status, result);
}

module.exports = { isWorkbenchRoute, serveWorkbenchRoute };
