"use strict";

const routes = new Map([
  ["/api/skill-folders", { get: relay => relay.listSkillFolders(), keys: [] }],
  ["/api/skill-folders/choose", { post: (relay, data) => relay.chooseSkillFolder(data), keys: [] }],
  ["/api/skill-folders/remove", { post: (relay, data) => relay.removeSkillFolder(data), keys: ["id"] }],
  ["/api/capability-catalog", { get: (relay, scope) => relay.getCapabilityCatalog(scope), keys: ["engine", "project", "sessionId"] }],
  ["/api/capability-catalog/prepare", { post: (relay, scope, options) => relay.prepareCapabilityCatalog(scope,options), cancellable: true, keys: ["engine", "project", "sessionId"] }],
  ["/api/resource-profiles", { get: (relay, scope) => require("./mh-resource-profiles").getResourceProfiles(relay, scope), keys: ["project", "sessionId", "name", "kind", "scope", "projectId"] }],
  ["/api/mh-resources", {
    get: (relay, scope) => scope.name ? relay.readMhResource(scope) : relay.listMhResources(scope),
    post: (relay, body) => relay.writeMhResource(body),
    keys: ["scope", "projectId", "kind", "name"],
    writeKeys: ["scope", "projectId", "kind", "name", "content", "expectedRevision"],
  }],
  ["/api/mh-resources/reveal", { post: (relay, scope) => relay.revealMhResources(scope), keys: ["scope", "projectId"] }],
]);

async function serveResourceRoute(req, res, url, relay, { port, hostParts, isLocalHostname, sendJson, readJson }) {
  const route = routes.get(url.pathname);
  if (!route) return false;
  const peer = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
  const origin = req.headers.origin;
  const write = req.method === "POST";
  if (!isLocalHostname(peer) || Number(hostParts(req.headers.host).port) !== port
    || (write || origin) && origin !== "http://" + req.headers.host
    || req.headers["sec-fetch-site"] && !["same-origin", "none"].includes(req.headers["sec-fetch-site"])) {
    sendJson(res, 403, { error: "same_origin_required" });
    return true;
  }
  if (!(write ? route.post : req.method === "GET" && route.get)) {
    sendJson(res, 405, { error: "method_not_allowed" });
    return true;
  }
  const params = [...url.searchParams.keys()];
  if (write && params.length || new Set(params).size !== params.length || params.some(key => !route.keys.includes(key))) {
    sendJson(res, 400, { error: "invalid_query" });
    return true;
  }
  const data = write ? await readJson(req) : Object.fromEntries(url.searchParams);
  const allowed = write ? (route.writeKeys || route.keys) : route.keys;
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).some(key => !allowed.includes(key))) {
    sendJson(res, 400, { error: "invalid_resource_request" });
    return true;
  }
  if (Object.entries(data).some(([key, value]) => key !== "content" && value != null &&
      (typeof value !== "string" || value.length > (key === "project" ? 32767 : 256) || value.includes("\0")))) {
    sendJson(res, 400, { error: "invalid_resource_field" });
    return true;
  }
  res.setHeader("Cache-Control", "no-store");
  if (route.cancellable) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    // IncomingMessage also emits close after a fully consumed request body.
    const onClose = () => { if (!req.complete || req.socket.destroyed) stop(); };
    req.once("aborted",stop);
    req.once("close",onClose);
    res.once("close",stop);
    try {
      if (req.aborted || req.socket.destroyed || res.destroyed) return true;
      const reply = await route.post(relay,data,{signal:controller.signal});
      if (!controller.signal.aborted && !res.destroyed) sendJson(res,200,reply);
    } catch (err) {
      if (!controller.signal.aborted || err?.name !== "AbortError") throw err;
    } finally {
      req.off("aborted",stop);
      req.off("close",onClose);
      res.off("close",stop);
    }
    return true;
  }
  sendJson(res, 200, await (write ? route.post : route.get)(relay, data));
  return true;
}

module.exports = { isResourceRoute: pathname => routes.has(pathname), serveResourceRoute };
