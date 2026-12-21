"use strict";

const validName = name => typeof name === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(name);
const empty = state => ({ state, servers: [] });

// Both wire formats can carry credentials or configuration alongside the tool
// list. Only project allowlisted identity and status fields out of the adapter.
function publicServers(rows, grok) {
  const names = new Set(), ambiguous = new Set(), servers = [];
  for (const row of rows) {
    if (!validName(row?.name)) continue;
    if (names.has(row.name)) ambiguous.add(row.name);
    names.add(row.name);
  }
  for (const row of rows) {
    if (servers.length >= 256) break;
    if (!names.delete(row?.name)) continue;
    const session = grok ? row.session : row;
    const state = session?.status;
    const known = grok ? ["ready", "initializing", "setuprequired", "unavailable"]
      : ["connected", "failed", "needs-auth", "pending", "disabled"];
    const ready = grok ? state === "ready" && session.enabled === true && !session.authRequired
      && !session.setupRequired && !session.blockedReason : state === "connected";
    const server = { name: row.name, status: known.includes(state) ? state : "unknown", tools: [], toolEvidence: "unconfirmed" };
    if (ready && !ambiguous.has(row.name) && Array.isArray(session.tools)) {
      const tools = new Set();
      let partial = false;
      for (const item of session.tools) {
        if (item?.enabled === false) continue;
        if (!validName(item?.name) || (grok && item.enabled !== undefined && item.enabled !== true)) { partial = true; continue; }
        if (tools.size === 100) { partial = true; break; }
        tools.add(item.name);
      }
      server.tools = [...tools];
      server.toolEvidence = partial ? "partial" : "reported";
    }
    servers.push(server);
  }
  return { state: "loaded", servers, ...(names.size > 0 ? { truncated: true } : {}) };
}

async function readSessionMcpCatalog(adapter, sessionId, engine) {
  const grok = engine === "grok" && adapter.authPreference === "grok";
  const claude = engine === "claude" && adapter.initializeResult?.agentInfo?.name === "claude-native-bridge"
    && adapter.initializeResult.agentCapabilities?._meta?.mh?.sessionMcpStatus === true;
  if (!grok && !claude) return empty("not_exposed");
  if (!sessionId || sessionId !== adapter.sessionId || !adapter.client || adapter.metadataOnly) return empty("not_started");
  try {
    const result = grok
      ? await adapter.client.request("_x.ai/mcp/list", { sessionId, cache: true }, 4000)
      : await adapter.client.request("_mh/session/mcp_status", { sessionId }, 4000);
    if (sessionId !== adapter.sessionId) return empty("not_started");
    if (!Array.isArray(result?.servers)) return empty("error");
    // An unknown Grok session may receive the process-wide inventory.
    if (grok && result.sessionMcpResolved !== true) return empty("unconfirmed");
    return publicServers(result.servers, grok);
  } catch (err) {
    return empty((err?.rpcError?.code ?? err?.code) === -32601 ? "not_exposed" : "error");
  }
}

module.exports = { readSessionMcpCatalog };
