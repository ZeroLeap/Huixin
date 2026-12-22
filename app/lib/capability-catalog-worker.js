"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { workerData, parentPort } = require("node:worker_threads");
const library = require("./library-sources");
const { parseJsonMcp, parseTomlMcp, publicMcp } = require("./skills-mcp");

function aliases(directory) {
  const out = [];
  let handle;
  try {
    // MH-owned files must stay under the named directory, including its parents.
    if (path.relative(directory, fs.realpathSync(directory))) return out;
    handle = fs.opendirSync(directory);
    for (let i = 0; i < 256; i++) {
      const entry = handle.readSync();
      if (!entry) break;
      if (!entry.isFile() || !/^[\p{L}\p{N}_.-]{1,100}\.json$/u.test(entry.name)) continue;
      const file = path.join(directory, entry.name);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192 || path.relative(file, fs.realpathSync(file))) continue;
      try {
        const row = JSON.parse(library.boundedRead(file,stat.size,library.createBudget()).toString("utf8"));
        if (row && Object.keys(row).length === 1 && typeof row.server === "string")
          out.push({ alias: path.basename(file, ".json"), server: row.server, file });
      } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
    }
  } catch (err) { if (err.code !== "ENOENT") throw err; }
  finally { handle?.closeSync(); }
  return out;
}

function scan({ options, engine, project, roots: configuredRoots, sources: configuredSources, customRoots }) {
  const projects = project ? [{ cwd: project }] : [];
  const roots = configuredRoots || library.discoverRoots({ ...options, catalogEngine:engine }, projects);
  roots.push(...customRoots);
  const sources = configuredSources || library.discoverMcpSources(options, projects);
  function priority(row) {
    if (row.source.includes("-project")) return 0;
    if (row.source === "huixin" || row.source === "mh" || row.source === "mh-plugin" || row.source.startsWith("mh-custom-")) return 1;
    if (library.isEngineCatalogSource(row.source, engine)) return 2;
    return 3;
  }
  roots.sort((a,b) => priority(a) - priority(b));
  sources.sort((a,b) => priority(a) - priority(b));
  // Keep one total budget for each resource kind. Other engines may use the
  // remainder after the current engine, project and shared sources are scanned.
  function scanByScope(rows, read) {
    const budget = library.createBudget(options.libraryLimits);
    const primary = rows.filter(row => priority(row) < 3);
    const remaining = rows.slice(primary.length);
    const current = read(primary,budget), other = read(remaining,budget);
    return { items:current.items.concat(other.items), partial:current.partial || other.partial, engineScopedPartial:current.partial };
  }
  const sweep = scanByScope(roots,(part,budget) => library.scanSkillSources(part,budget,roots));
  const mcp = scanByScope(sources,(part,budget) => library.scanMcpSources(part, { json:parseJsonMcp, toml:parseTomlMcp }, publicMcp,budget));
  const mhHome = options.libraryHome || os.homedir();
  function mergeAliases(primaryDir, legacyDir) {
    const primary = aliases(primaryDir);
    const seen = new Set(primary.map(item => item.alias));
    const legacy = aliases(legacyDir).filter(item => !seen.has(item.alias));
    return primary.concat(legacy);
  }
  const registeredAliases = [
    ...(!configuredSources || options.libraryHome
      ? mergeAliases(path.join(mhHome, ".huixin", "mcp"), path.join(mhHome, ".mh", "mcp"))
      : []),
    ...(project
      ? mergeAliases(path.join(project, ".huixin", "mcp"), path.join(project, ".mh", "mcp"))
      : []),
  ];
  return { roots: roots.map(row => ({ source: row.source, label: row.label, dir: library.location(row, "dir") })),
    sources: sources.map(row => ({ ...row, file: library.location(row, "file") })), skills: sweep.items, servers: mcp.items,
    aliases: registeredAliases, partial: !!(roots.discoveryPartial || sweep.partial || mcp.partial),
    engineScopedPartial: sweep.engineScopedPartial || mcp.engineScopedPartial || !!roots.discoveryPartialSources?.some(source => library.isEngineCatalogSource(source,engine)) };
}

if (parentPort) parentPort.postMessage(scan(workerData));
