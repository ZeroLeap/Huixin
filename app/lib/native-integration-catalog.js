"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { connectionBinding } = require("./connection-binding");
const { nativeServerLabel, canonicalMcpNames } = require("./browser-identity");

const prefix = "mhcap_native_";
const catalogTtlMs = 15000;
const conflict = message => Object.assign(new Error(message), { statusCode: 409 });
const digest = values => crypto.createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 40);
const safeName = value => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(value);
const isLiveToken = name => typeof name === "string" && name.startsWith(prefix);
const nativeSkillPaths = new WeakMap();

function catalogTransportUnavailable(adapter, runtime) {
  return !adapter || adapter.client?.closed || adapter.client?.transportError
    || (runtime?.adapter === adapter && (runtime.releasing || runtime.configurationInvalidated));
}

// Codex owns these handles. Keep the path out of HTTP projections and never
// open it in MH. Return it only to the same adapter that reported the skill.
function rememberNativeSkill(item, skillPath) {
  if (typeof skillPath === "string" && skillPath.length <= 4096 && path.isAbsolute(skillPath)
    && !/[\x00-\x1f]/.test(skillPath) && path.basename(skillPath).toLowerCase() === "skill.md") {
    nativeSkillPaths.set(item,skillPath);
  }
}

function attachNativeCatalogOverlay(relay) {
  const get = relay.getCapabilityCatalog;
  const prepare = relay.prepareCapabilityCatalog;
  const resolve = relay.resolveIntegrations;
  const cache = new Map();
  // Weak identity keeps replaced adapters isolated even with reused thread IDs.
  const adapters = new WeakMap();
  const pending = new Map();
  function binding(scope) {
    if (!scope?.sessionId) return null;
    const session = relay.getSession(scope.sessionId);
    const engine = scope.engine || session.engine;
    const protocol = relay._protocol(engine);
    if (engine !== session.engine || !["codex","acp"].includes(protocol)) return null;
    if (scope.project && path.relative(scope.project, session.project) !== "") return null;
    const runtime = relay.runtimes.get(session.id);
    const live = relay.getJob(session.id) || runtime;
    if (catalogTransportUnavailable(live?.adapter,runtime) || !live.nativeId || live.engine !== engine ||
      (session.nativeIds?.[engine] || session.nativeId) !== live.nativeId) return null;
    const configured = connectionBinding(relay.store.state.connections, engine, protocol);
    if (live.nativeBindingHash && live.nativeBindingHash !== configured || live.project && live.project !== session.project) return null;
    if (!adapters.has(live.adapter)) adapters.set(live.adapter, crypto.randomUUID());
    const key = digest([session.id, session.project, engine, live.nativeId,
      live.runtimeGeneration ?? live.generation ?? null, adapters.get(live.adapter),
      session.accountConnectionId || null, configured]);
    return { key, engine, protocol, sessionId:session.id, adapter:live.adapter, thread:live.nativeId };
  }

  function describe(status, live) {
    const names = new Map();
    const servers = [];
    const source = live.engine + "-session";
    const label = { codex:"Codex", grok:"Grok", claude:"Claude", antigravity:"Antigravity" }[live.engine] || live.engine;
    const sourceLabel = label + " 当前会话";
    if (status.mcp?.state === "loaded") for (const server of status.mcp.servers || []) {
      if (!safeName(server.name)) continue;
      const evidence = server.toolEvidence || "unconfirmed";
      const tools = evidence === "unconfirmed" ? [] : [...new Set((server.tools || []).filter(safeName))];
      const enabled = tools.length > 0;
      const name = prefix + digest([live.key, server.name]);
      const toolChoices = tools.map(tool => {
        const token = prefix + digest([live.key, server.name, tool]);
        names.set(token, { server:server.name, tool });
        return { name:token, displayName:tool };
      });
      if (enabled) names.set(name, { server:server.name });
      servers.push({ name, displayName:nativeServerLabel(server.name), available:enabled, runtimeSource:true, sessionOnly:true,
        source, sourceLabel, toolEvidence:evidence, tools, toolChoices,
        reason:enabled ? "" : evidence === "reported" ? "此会话的服务器未报告可用工具" : "此会话的工具目录尚未确认" });
    }
    const skills = (live.protocol === "codex" ? status.skills?.items || [] : []).filter(item => safeName(item.name)).map(item => {
      const handle = nativeSkillPaths.get(item);
      const name = prefix + digest([live.key, "skill", item.name, handle || null]);
      const available = Boolean(item.enabled && handle && status.skills.state === "loaded");
      if (available) names.set(name,{ skill:item.name, path:handle });
      return { name, displayName:item.name, source:"codex-session", sourceLabel:"Codex 当前会话", sessionOnly:true, runtimeSource:true, available,
        reason:available ? "" : item.enabled === false ? "原生会话中已停用" : "原生技能路径尚未确认" };
    });
    let nativeStatus = "partial";
    if (status.mcp?.state === "loaded" && status.skills?.state === "loaded") nativeStatus = "reported";
    else if (status.skills?.state === "not_exposed") nativeStatus = status.mcp?.state === "loaded" ? "partial" : status.mcp?.state;
    return { names, servers, skills, nativeStatus, revision:digest([nativeStatus,servers,skills]), time:Date.now(),
      adapterRevision:live.adapter.mcpCatalogRevision };
  }
  function fresh(entry, live) {
    return entry && Date.now() - entry.time < catalogTtlMs && live.adapter.mcpCatalogRevision === entry.adapterRevision;
  }
  async function refresh(scope, live, force = false) {
    const previous = cache.get(live.key);
    if (!force && fresh(previous,live)) return previous;
    let promise = pending.get(live.key);
    if (!promise) {
      if (pending.size >= 32) throw conflict("原生工具目录正在更新，请稍后重试");
      promise = (async () => {
        const revision = live.adapter.mcpCatalogRevision;
        const status = await relay.sessionIntegrations(live.sessionId);
        if (binding(scope)?.key !== live.key) throw conflict("原生连接已改变，请重新选择工具");
        if (live.adapter.mcpCatalogRevision !== revision) throw conflict("原生工具目录在读取期间发生变化，请重新读取");
        const entry = describe(status, live);
        cache.set(live.key,entry);
        if (cache.size > 128) cache.delete(cache.keys().next().value);
        return entry;
      })();
      pending.set(live.key,promise);
    }
    try { return await promise; }
    catch (err) { cache.delete(live.key); throw err; }
    finally { if (pending.get(live.key) === promise) pending.delete(live.key); }
  }
  function overlay(base, entry) {
    const mcp = base.mcp.map(row => ({ ...row, toolEvidence:row.toolEvidence || "unconfirmed", tools:row.tools || [] }));
    if (!entry) return { ...base, mcp, nativeStatus:"unconfirmed" };
    return { ...base, mcp:[...mcp,...entry.servers], skills:[...base.skills,...entry.skills],
      nativeStatus:entry.nativeStatus, nativeExpiresAt:entry.time + catalogTtlMs,
      revision:digest([base.revision,entry.revision]) };
  }
  relay.getCapabilityCatalog = scope => {
    const base = get(scope), live = binding(scope);
    const entry = live && cache.get(live.key);
    return overlay(base,fresh(entry,live) && entry);
  };
  relay.prepareCapabilityCatalog = async (scope, {signal} = {}) => {
    signal?.throwIfAborted();
    const live = binding(scope);
    const nativeRead = live && refresh(scope,live).catch(() => null);
    const [base,entry] = await Promise.all([prepare(scope,{signal,nativeRead}),nativeRead]);
    return overlay(base, live && binding(scope)?.key === live.key && fresh(entry,live) && entry);
  };
  relay.resolveIntegrations = (selection, scope) => {
    const all = selection?.mcpServerNames || selection?.mcpNames || [];
    const skillNames = selection?.skillNames || [];
    if (![all,skillNames].some(list => Array.isArray(list) && list.some(isLiveToken))) return resolve(selection,scope);
    if ([all,skillNames].some(list => !Array.isArray(list) || list.length > 32)) throw conflict("每项能力选择最多可包含 32 个资源");
    const mcp = all.filter(isLiveToken), skills = skillNames.filter(isLiveToken);
    const tokens = [...new Set([...mcp,...skills])];
    const live = binding(scope), entry = live && cache.get(live.key);
    if (mcp.some(token => !entry?.names.get(token)?.server) || skills.some(token => !entry?.names.get(token)?.skill)) {
      throw conflict("此能力仅属于原会话或目录已变化，请在接手成员的目录重新选择");
    }
    const integrations = resolve({ ...selection, mcpServerNames:all.filter(name => !isLiveToken(name)), skillNames:skillNames.filter(name => !isLiveToken(name)) },scope);
    integrations.mcpServerNames = canonicalMcpNames(all.slice());
    integrations.skillNames = skillNames.slice();
    if (skills.length) integrations.codexInput = [...(integrations.codexInput || []), ...skills.map(token => {
      const item = entry.names.get(token);
      return { type:"skill", name:item.skill, path:item.path };
    })];
    if (mcp.length) {
      const instructions = mcp.map(token => entry.names.get(token)).map(item => item.tool ? item.server + " / " + item.tool : item.server);
      integrations.skillContext = [integrations.skillContext, "用户在当前原生会话选用了 MCP：" + instructions.join("、")].filter(Boolean).join("\n\n");
    }
    integrations.assertNativeCatalogBinding = async (adapter, thread) => {
      if (adapter !== live.adapter || thread !== live.thread || binding(scope)?.key !== live.key) throw conflict("原生连接已更换，需重新确认所选能力");
      const current = await refresh(scope,live,true);
      if (tokens.some(token => !current.names.has(token))) throw conflict("所选 Skill 或工具已从当前会话目录移除");
    };
    return integrations;
  };
}

module.exports = { attachNativeCatalogOverlay, rememberNativeSkill, isLiveToken, catalogTransportUnavailable };
