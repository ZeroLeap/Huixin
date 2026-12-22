"use strict";

const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { Worker } = require("node:worker_threads");
const library = require("./library-sources");
const { connectionBinding } = require("./connection-binding");
// A not-yet-created member lane shares the parent's project, but has no live adapter or native tools.
const GROUP_PROJECT_SESSION = Symbol("group project session");

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const cancelled = () => Object.assign(fail(409,"能力目录准备已取消"), { name:"AbortError", code:"ABORT_ERR" });
// A caller owns its wait, not the shared scan or the session's native adapter.
async function waitForCatalog(promise, signal) {
  if (!signal) return promise;
  let onAbort;
  const stopped = new Promise((_,reject) => {
    onAbort = () => reject(cancelled());
    signal.addEventListener("abort",onAbort,{once:true});
    if (signal.aborted) onAbort();
  });
  try { return await Promise.race([promise,stopped]); }
  finally { signal.removeEventListener("abort",onAbort); }
}
const samePath = (a,b) => typeof a === "string" && typeof b === "string" && path.relative(path.resolve(a), path.resolve(b)) === "";
function catalogPathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
const projectPath = row => row?.cwd || row?.path || row?.rootPath;
const token = (kind, row) => "mhcap_" + kind + "_" + library.hash(JSON.stringify([row.originalName, row.fingerprint])).slice(0, 40);
const snapshotBytes = 4 * 1024 * 1024;

// Persist only public fields. Older clients treat entries without skills/mcp
// arrays as cold and can still rebuild them in their own format.
function packSummaryRow(row) {
  const fields = [row.name,row.displayName === row.name ? null : row.displayName,row.description,
    row.source,row.sourceLabel === row.source ? null : row.sourceLabel,row.fingerprint,row.reason];
  if (Object.hasOwn(row,"transport")) fields.push(row.transport);
  return fields;
}

function unpackSummaryRow(fields) {
  const [name,label,description,source,sourceLabel,fingerprint,reason] = fields;
  return {name,displayName:label ?? name,description,source,sourceLabel:sourceLabel ?? source,fingerprint,
    ...(fields.length > 7 ? {transport:fields[7]} : {}),available:!reason,reason};
}

function inProject(origin,project) {
  if (!String(origin.source).includes("-project")) return true;
  if (!project || !(origin.path || origin.file)) return false;
  const parts = path.relative(project,origin.path || origin.file).split(path.sep);
  if (origin.path) return parts.length === 3 && /^[.](agents?|huixin|mh|codex|claude|dsh|grok|kimi-code|pi|gemini|github|qwen|opencode)$/.test(parts[0]) && parts[1] === "skills";
  return parts.length === 1 ? [".mcp.json","opencode.json","opencode.jsonc"].includes(parts[0])
    : parts.length === 2 && /^[.](agents?|huixin|codex|kimi-code|gemini|qwen)$/.test(parts[0]);
}
function visibleEntry(row, project, customIds, pluginRoots) {
  // Origins in merged groups can belong to several projects. Only use a local
  // origin, even when an identical copy was originally registered elsewhere.
  const origins = row.sources?.length ? row.sources : [{ source: row.source, path: row.path }];
  const eligible = origins.filter(origin => {
    if (origin.source === "mh-plugin") {
      if (!origin.path) return false;
      const roots = pluginRoots.get(catalogPathKey(path.dirname(origin.path)));
      return !!roots?.some(root => !origin.id || !root.idPrefix || origin.id.startsWith(root.idPrefix + ":"));
    }
    return (!String(origin.source).startsWith("mh-custom-") || customIds.has(origin.source)) && inProject(origin,project);
  });
  if (!eligible.length) return null;
  const primary = eligible.find(o => o.path === row.path && row.path) || eligible[0];
  return { ...row, source: primary.source || row.source, sourceLabel: primary.sourceLabel || row.sourceLabel,
    ...(row.path && primary.path ? { path: primary.path } : {}), sources: eligible };
}

function attachCapabilityCatalog(relay, opts, access) {
  const cache = new Map(), pending = new Map();
  const snapshotFile = opts.dataDir && path.join(opts.dataDir,"capability-catalog-summaries.json");
  let snapshots;
  function summaries() {
    if (snapshots) return snapshots;
    snapshots = {};
    if (snapshotFile) {
      try {
        const stat = fs.lstatSync(snapshotFile);
        if (stat.isFile() && stat.nlink === 1 && stat.size <= snapshotBytes) {
          const saved = JSON.parse(library.boundedRead(snapshotFile,stat.size,library.createBudget()).toString("utf8"));
          if (saved?.version === 1 && saved.entries && typeof saved.entries === "object") snapshots = saved.entries;
        }
      } catch (err) { if (err.code !== "ENOENT") snapshots = {}; }
    }
    return snapshots;
  }
  function saveSummary(key,view,previous) {
    if (!snapshotFile) return;
    const current = summaries();
    const saved = current[key];
    const now = Date.now();
    // An unchanged live scan can reuse its own persisted display snapshot.
    // Refresh the timestamp periodically while the catalog is actively used.
    if (previous?.view.revision === view.revision && saved?.revision === view.revision &&
        now >= saved.time && now - saved.time < 86400000) {
      const stat = fs.lstatSync(snapshotFile,{throwIfNoEntry:false});
      if (stat?.isFile() && stat.nlink === 1 && stat.size <= snapshotBytes) return;
    }
    const rows = { ...current };
    delete rows[key];
    const summary = { skillRows:[], mcpRows:[], revision:view.revision, time:now, engineScopedPartial:view.engineScopedPartial,
      partial:view.partial || view.skills.length > 512 || view.mcp.length > 256 };
    let remaining = snapshotBytes - Buffer.byteLength(JSON.stringify({version:1,entries:{[key]:summary}}));
    for (const [source,destination,limit] of [[view.skills,summary.skillRows,512],[view.mcp,summary.mcpRows,256]]) {
      if (source.slice(limit).some(row => library.isEngineCatalogSource(row.source,view.engine))) summary.engineScopedPartial = true;
      for (const row of source.slice(0,limit)) {
        const packed = packSummaryRow(row);
        // A single custom name/label can exceed the file limit on its own.
        // Keep the rest of the display metadata usable after restarting.
        const size = packed.some(value => typeof value === "string" && value.length > remaining) ?
          Infinity : Buffer.byteLength(JSON.stringify(packed)) + (destination.length ? 1 : 0);
        if (size > remaining) {
          summary.partial = true;
          if (library.isEngineCatalogSource(row.source,view.engine)) summary.engineScopedPartial = true;
          continue;
        }
        destination.push(packed);
        remaining -= size;
      }
    }
    rows[key] = summary;
    const order = Object.keys(rows);
    while (order.length > 32) delete rows[order.shift()];
    let contents = JSON.stringify({version:1,entries:rows});
    let bytes = Buffer.byteLength(contents);
    if (bytes > snapshotBytes) {
      for (const oldest of order) {
        if (bytes <= snapshotBytes || oldest === key) break;
        // Removing a property also removes one comma. Avoid re-encoding all
        // retained scopes after each individual eviction.
        bytes -= Buffer.byteLength(JSON.stringify({[oldest]:rows[oldest]})) - 1;
        delete rows[oldest];
      }
      contents = JSON.stringify({version:1,entries:rows});
    }
    fs.mkdirSync(path.dirname(snapshotFile),{recursive:true});
    const temp = snapshotFile + "." + crypto.randomUUID() + ".tmp";
    try { fs.writeFileSync(temp,contents,{flag:"wx",mode:0o600}); fs.renameSync(temp,snapshotFile); }
    finally { fs.rmSync(temp,{force:true}); }
    snapshots = rows;
  }
  let epoch = 0, workers = 0;
  const waiters = new Set();
  function scopeOf(input = {}) {
    const session = input.sessionId && relay.getSession?.(input.sessionId);
    const engine = input.engine || session?.engine;
    if (!engine || typeof engine !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(engine)) throw fail(400, "缺少有效的智能体标识");
    if (relay._engineAllowed && !relay._engineAllowed(engine)) throw fail(400, "智能体未启用或不存在");
    const projectSession = session || input[GROUP_PROJECT_SESSION];
    if (input.project && projectSession?.project && !samePath(input.project, projectSession.project)) throw fail(409, "能力目录与当前会话项目不一致");
    const project = input.project || session?.project || "";
    if (typeof project !== "string" || project && (!path.isAbsolute(project) || (!projectSession?.project && !access.projects().some(row => samePath(projectPath(row), project)))))
      throw fail(400, "能力目录仅支持已登记项目");
    const protocol = relay._protocol?.(engine) || engine;
    const binding = connectionBinding(relay.store?.state?.connections, engine, protocol);
    const provider = engine === "pi" || protocol === "pi-sdk";
    const key = library.hash(JSON.stringify([engine, project && path.resolve(project), binding, input.executionMode || session?.executionMode || "read-only", session?.permissionRevision || 0,
      provider && (input.sourceConnectionId || session?.sourceConnectionId) || "", provider && (input.sourceConnectionRevision || session?.sourceConnectionRevision) || 0]));
    return { engine, project, key, protocol, sessionId:session?.id || input.sessionId };
  }
  function customPluginSkillRows() {
    const list = typeof access.customPlugins === "function" ? access.customPlugins() : [];
    const out = [];
    for (const p of list || []) {
      if (!p || p.enabled === false) continue;
      const hasContext = Boolean((p.instructions && p.instructions.trim()) || (Array.isArray(p.commands) && p.commands.length)
        || (Array.isArray(p.endpoints) && p.endpoints.length) || (Array.isArray(p.skillPaths) && p.localDir && p.skillPaths.includes(p.localDir)));
      if (!hasContext) continue;
      const blocked = p.available === false ? (p.reason || "自定义插件不可用") : "";
      out.push({
        name: "mhcap_plg_" + p.id,
        displayName: p.displayName || p.name,
        description: String(p.description || "").slice(0, 320),
        source: "mh-plugin",
        sourceLabel: "自定义插件",
        fingerprint: p.revision || null,
        available: !blocked,
        reason: blocked,
      });
    }
    return out;
  }
  function customAppRows() {
    const list = typeof access.customApps === "function" ? access.customApps() : [];
    const out = [];
    for (const a of list || []) {
      if (!a || a.enabled === false) continue;
      const blocked = a.available === false ? (a.reason || "自定义应用不可用") : "";
      out.push({
        name: "mhcap_app_" + a.id,
        id: a.id,
        displayName: a.name,
        description: String(a.description || "").slice(0, 320),
        category: a.category || "tool",
        icon: a.icon || "",
        appType: a.appType || "desktop",
        aiHint: String(a.aiHint || "").slice(0, 400),
        capabilities: Array.isArray(a.capabilities) ? a.capabilities : [],
        available: !blocked,
        reason: blocked,
      });
    }
    return out;
  }
  const empty = s => ({ engine: s.engine, project: s.project, status: "cold", revision: null, skills: [], mcp: [], apps: customAppRows(), partial: false });
  function scopedRows(list, project) {
    const customIds = new Set((relay.customSkillRoots?.() || []).map(row => row.source));
    const pluginRoots = new Map();
    if (list.some(row => row.source === "mh-plugin" || row.sources?.some(origin => origin.source === "mh-plugin"))) {
      for (const root of relay.customPluginSkillRoots?.() || []) {
        const key = catalogPathKey(library.location(root,"dir"));
        if (!pluginRoots.has(key)) pluginRoots.set(key,[]);
        pluginRoots.get(key).push(root);
      }
    }
    return list.map(row => visibleEntry(row, project,customIds,pluginRoots)).filter(Boolean);
  }
  function reason(kind, row, scope) {
    if (row.enabled === false) return "此资源已停用";
    if (row.available === false) return row.reason || "资源不可用";
    if (kind === "mcp") {
      if ((!row.builtin && library.isReservedMcp(row.aliasTarget || row.originalName || row.name)) || (row.aliasTarget && row.builtin)) return "此名称由彗心会话工具保留";
      if (row.runtimeBlocked) return row.reason || "此配置需要原生服务管理";
      if (scope.engine === "pi" || scope.protocol === "pi-sdk") return "当前 Pi 接入未支持外部 MCP";
      if (scope.protocol === "codex" && row.transport === "sse") return "当前 Codex 接入未支持 SSE MCP";
      if (scope.engine === "antigravity" && relay.store?.state?.connections?.antigravity?.acpArgs?.some(arg => String(arg).includes("agy-acp-shim.js"))) return "旧版 Antigravity 桥未支持 MCP";
    }
    return "";
  }
  function transportReason(row,scope) {
    if (scope.protocol !== "acp" || !scope.sessionId || !["sse","http"].includes(row.transport)) return "";
    const live = relay.getJob?.(scope.sessionId) || relay.runtimes?.get(scope.sessionId);
    if (live?.engine !== scope.engine || !live?.adapter?.initializeResult) return "";
    const caps = live.adapter.agentCapabilities?.() || live.adapter.initializeResult.agentCapabilities || {};
    return caps.mcpCapabilities?.[row.transport] === true ? "" : "当前原生连接未声明支持 " + row.transport + " 传输";
  }
  function forSession(view,scope) {
    if (!scope.sessionId || scope.protocol !== "acp") return view;
    const mcp = view.mcp.map(row => {
      const message = row.available && transportReason(row,scope);
      return message ? { ...row, available:false, reason:message } : row;
    });
    if (mcp.every((row,index) => row === view.mcp[index])) return view;
    return {...view, mcp, revision:library.hash(JSON.stringify([view.revision,mcp])).slice(0,32)};
  }
  function assemble(scan, scope) {
    function combine(kind, existing, discovered) {
      const entries = new Map();
      const previous = scopedRows(existing, scope.project);
      const byIdentity = new Map(previous.filter(row => row.fingerprint).map(row => [JSON.stringify([row.originalName || row.name, row.fingerprint]),row]));
      const byPath = new Map();
      for (const row of previous) {
        entries.set(row.name,row);
        if (typeof row.path === "string" && row.path && (!row.fingerprint || row.enabled === false)) {
          const key = catalogPathKey(row.path);
          if (!byPath.has(key)) byPath.set(key,row);
        }
      }
      for (const raw of discovered) {
        const origin = raw.sources?.[0] || {};
        const row = { ...raw, source: raw.source || origin.source, sourceLabel: raw.sourceLabel || origin.sourceLabel };
        if (!row.originalName || !row.fingerprint) continue;
        const id = token(kind,row);
        if (entries.has(id)) continue;
        const existing = byIdentity.get(JSON.stringify([row.originalName, row.fingerprint])) ||
          (byPath.size && typeof row.path === "string" && row.path && byPath.get(catalogPathKey(row.path)));
        if (existing) {
          if (row.sourceDisabled && !existing.sourceDisabled) existing.enabled = false;
          // Keep the alias privately so mixed teams can still resolve portable tokens
          // when one machine already registered the same bundle.
          entries.set(id,{ ...row, name:id, enabled:existing.enabled, aliasOf:existing.name, discovered:true });
        } else entries.set(id,{ ...row, name:id, discovered:true, ...(row.sourceDisabled ? {enabled:false} : {}) });
      }
      return entries;
    }
    const skills = combine("s",access.skills(),scan.skills);
    const servers = combine("m",access.servers(),scan.servers);
    for (const alias of scan.aliases) {
      const target = servers.get(alias.server);
      if (!target || target.discovered) continue;
      const definition = target.fingerprint || library.hash(JSON.stringify([target.transport,target.command,target.args,target.url,target.envRefs,target.headerRefs]));
      const id = "mhcap_a_" + library.hash(JSON.stringify([alias.file, alias.server, definition])).slice(0,40);
      servers.set(id,{ ...target, name:id, aliasTarget:target.name, aliasFile:alias.file, displayName:alias.alias, sourceLabel:"彗心 MCP", source:"mh" });
    }
    const publicRows = (kind, entries) => Array.from(entries.values()).filter(row => !row.aliasOf).map(row => {
      const blocked = reason(kind,row,scope);
      return { name:row.name, displayName:row.displayName || row.originalName || row.name, description:String(row.description || "").slice(0,320),
        source:row.source || "", sourceLabel:row.sourceLabel || row.source || "", fingerprint:row.fingerprint || null,
        ...(kind === "mcp" ? { transport:row.transport || null } : {}), available:!blocked, reason:blocked };
    });
    const view = { engine:scope.engine, project:scope.project, skills:publicRows("skills",skills).concat(customPluginSkillRows()), mcp:publicRows("mcp",servers), apps:customAppRows(),
      partial:scan.partial, engineScopedPartial:scan.engineScopedPartial, status:"ready" };
    view.revision = library.hash(JSON.stringify([scope.key,view])).slice(0,32);
    return { view, skills, servers, roots:scan.roots, sources:scan.sources, time:Date.now() };
  }
  function runWorker(scope, signal) {
    const options = { libraryHome: opts.libraryHome, libraryLimits:opts.libraryLimits };
    const env = opts.libraryEnv || (opts.libraryHome ? {} : process.env);
    // Only path overrides are needed to discover installed skill roots.
    options.libraryEnv = Object.fromEntries(["CODEX_HOME","COPILOT_HOME","KIMI_CODE_HOME"].filter(k => env[k]).map(k => [k,env[k]]));
    const serialize = (list,key) => list?.map(row => ({ source:row.source, label:row.label, kind:row.kind, schema:row.schema, idPrefix:row.idPrefix, [key]:library.location(row,key) }));
    const extraRoots = [...(relay.customSkillRoots?.() || []), ...(relay.customPluginSkillRoots?.() || [])];
    const data = { options, project:scope.project, engine:scope.engine, roots:serialize(opts.skillRoots,"dir"), sources:serialize(opts.mcpSources,"file"),
      customRoots:serialize(extraRoots,"dir") };
    return new Promise((resolve,reject) => {
      const worker = new Worker(path.join(__dirname,"capability-catalog-worker.js"), { workerData:data, env:{} });
      const stop = () => { worker.terminate().catch(reject); };
      signal.addEventListener("abort",stop,{once:true});
      const onExit = () => {
        signal.removeEventListener("abort",stop);
        if (signal.aborted) resolve(null);
        else reject(fail(502,"后台能力目录读取失败"));
      };
      worker.once("exit",onExit);
      worker.once("message",result => {
        worker.off("exit",onExit);
        signal.removeEventListener("abort",stop);
        resolve(result);
      });
      worker.once("error",reject);
    });
  }
  async function scanScope(scope, signal) {
    if (workers >= 2) {
      const acquired = await new Promise(resolve => {
        const grant = () => { signal.removeEventListener("abort",stop); resolve(true); };
        const stop = () => { waiters.delete(grant); resolve(false); };
        waiters.add(grant);
        signal.addEventListener("abort",stop,{once:true});
      });
      if (!acquired) return null;
    } else workers++;
    try {
      return signal.aborted ? null : await runWorker(scope,signal);
    } finally {
      const next = waiters.values().next().value;
      if (next) { waiters.delete(next); next(); } else workers--;
    }
  }
  relay.invalidateCapabilityCatalog = function() {
    epoch++;
    for (const job of pending.values()) job.controller.abort();
    cache.clear(); pending.clear(); snapshots = {};
    if (snapshotFile) fs.rmSync(snapshotFile,{force:true});
  };
  relay.getCapabilityCatalog = function(input) {
    const scope = scopeOf(input);
    const entry = cache.get(scope.key);
    if (entry) return forSession(entry.view,scope);
    const saved = summaries()[scope.key];
    if (!saved || Date.now()-saved.time > 7*86400000) return empty(scope);
    let skills = saved.skills, mcp = saved.mcp;
    if (Array.isArray(saved.skillRows) && Array.isArray(saved.mcpRows)) {
      if (saved.skillRows.length > 512 || saved.mcpRows.length > 256 ||
          !saved.skillRows.every(row => Array.isArray(row) && row.length === 7) ||
          !saved.mcpRows.every(row => Array.isArray(row) && row.length === 8)) return empty(scope);
      skills = saved.skillRows.map(unpackSummaryRow);
      mcp = saved.mcpRows.map(unpackSummaryRow);
    }
    if (!Array.isArray(skills) || !Array.isArray(mcp)) return empty(scope);
    return { ...empty(scope), skills, mcp, partial:saved.partial,
      ...(typeof saved.engineScopedPartial === "boolean" ? { engineScopedPartial:saved.engineScopedPartial } : {}),
      revision:saved.revision, status:"stale" };
  };
  relay.prepareCapabilityCatalog = async function(input, {signal, nativeRead} = {}) {
    if (signal?.aborted) throw cancelled();
    const scope = scopeOf(input);
    for (let attempt = 0; ; attempt++) {
      const generation = epoch;
      const hit = cache.get(scope.key);
      const fresh = hit && Date.now() - hit.time < 60000;
      if (fresh && !nativeRead) return forSession(hit.view,scope);
      let job = fresh ? null : pending.get(scope.key);
      if (!fresh && !job) {
        if (pending.size >= 64) throw fail(429,"能力目录正在准备，请稍后重试");
        job = { controller:new AbortController(), clients:0 };
        job.scan = scanScope(scope,job.controller.signal);
        pending.set(scope.key,job);
      }
      if (job) job.clients++;
      try {
        // A static cache hit can become invalid while the native overlay loads.
        const [result] = await waitForCatalog(Promise.all([job?.scan,nativeRead]),signal);
        if (signal?.aborted) throw cancelled();
        // Sessions sharing a key can independently change binding during a scan.
        const current = scopeOf(input);
        if (current.key !== scope.key) throw fail(409,"项目或连接在目录读取期间已改变");
        if (generation !== epoch) {
          if (!attempt) continue;
          throw fail(409,"能力目录在读取期间已改变，请重新读取");
        }
        if (fresh) return forSession(hit.view,current);
        if (job.error) throw job.error;
        if (!job.view) {
          try {
            const entry = assemble(result,current);
            saveSummary(scope.key,entry.view,hit);
            cache.delete(scope.key); cache.set(scope.key,entry);
            if (cache.size > 64) cache.delete(cache.keys().next().value);
            job.view = entry.view;
          } catch (err) { job.error = err; throw err; }
        }
        return forSession(job.view,current);
      } finally {
        if (job && --job.clients === 0) {
          if (pending.get(scope.key) === job) pending.delete(scope.key);
          if (!job.view && !job.error) job.controller.abort();
        }
      }
    }
  };
  return {
    forScope(input) {
      if (!input?.engine) return null;
      const scope = scopeOf(input);
      return { scope, cached:cache.get(scope.key), filter:rows => scopedRows(rows,scope.project), reason:(kind,row) => reason(kind,row,scope) || (kind === "mcp" ? transportReason(row,scope) : "") };
    }
  };
}
module.exports = { attachCapabilityCatalog, GROUP_PROJECT_SESSION, isReservedMcp: library.isReservedMcp };
