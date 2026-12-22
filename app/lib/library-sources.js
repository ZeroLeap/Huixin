"use strict";

// Discovery reads only fixed integration roots. It never launches a harness or copies bundles.
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { BROWSER_LABEL, isBrowserName } = require("./browser-identity");
const isReservedMcp = name => isBrowserName(name) || name === "mh_web" || name === "mh_context_evidence";
const LIMITS = Object.freeze({ roots: 256, entries: 4096, depth: 12, files: 2048, fileBytes: 10 * 1024 * 1024, bundleBytes: 128 * 1024 * 1024, configBytes: 4 * 1024 * 1024 });
const SYNC_LIMITS = Object.freeze({ bytes: 512 * 1024 * 1024, files: 32768, nodes: 120000, items: 4000, roots: 256 });
const PLUGIN_SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", ".venv", "__pycache__",
  "dist", "build", "out", "coverage", "assets", "docs", "examples",
  "templates", "tests", "test", "scripts", "vendor", "public", "src",
  "tmp", ".tmp", "mcp", "extension-host", ".codex-plugin", ".claude-plugin", ".openai",
]);
const PLUGIN_MANIFEST_NAMES = new Set([".codex-plugin", ".claude-plugin", "plugin.json", "manifest.json", "package.json"]);
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");
const location = (entry, key) => path.resolve(typeof entry[key] === "function" ? entry[key]() : entry[key]);
const keyPath = (value) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
function within(root, target) { const rel = path.relative(root, target); return !rel || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)); }
function trusted(target, roots) { return roots.some(root => within(location(root, "dir"), target)); }
function isEngineCatalogSource(source, engine) {
  return source === engine || source.startsWith(engine + "-") || source === "agents"
    || source === "huixin" || source.startsWith("huixin-")
    || source === "mh" || source === "mh-plugin" || source === "cua-driver"
    || source.startsWith("mh-custom-") || source.includes("-project");
}
function scanErrorMessage(err, fallback) {
  if (!err) return fallback;
  if (err.statusCode === 400 && typeof err.message === "string" && err.message.trim()) return err.message.trim().slice(0, 180);
  if (err.code === "EACCES" || err.code === "EPERM") return "目录或文件无读取权限（" + err.code + "）";
  if (err.code === "ELOOP") return "存在循环符号链接（ELOOP）";
  if (err.code === "ENOTDIR") return "路径不是有效目录（ENOTDIR）";
  return fallback;
}
function problem(message) { const err = new Error(message); err.statusCode = 400; return err; }
function createBudget(overrides = {}) {
  const limits = Object.fromEntries(Object.entries(SYNC_LIMITS).map(([key, maximum]) => [key, Number.isSafeInteger(overrides[key]) && overrides[key] > 0 ? Math.min(overrides[key], maximum) : maximum]));
  return { limits, used: { bytes: 0, files: 0, nodes: 0, items: 0, roots: 0 }, exhausted: false, cache: new Map(),
    consume(kind, amount = 1) {
      if (this.exhausted) throw problem("库同步总预算已耗尽");
      if (this.used[kind] + amount > this.limits[kind]) { this.exhausted = true; throw problem("库同步总预算已耗尽"); }
      this.used[kind] += amount;
    } };
}
function directoryEntries(dir, budget, maximum = LIMITS.entries) {
  budget.consume("nodes");
  const handle = fs.opendirSync(dir); const entries = [];
  try {
    let entry;
    while ((entry = handle.readSync())) {
      budget.consume("nodes"); entries.push(entry);
      if (entries.length > maximum) throw problem("目录条目超过扫描上限");
    }
  } finally { handle.closeSync(); }
  return entries;
}
function boundedRead(file, size, budget) {
  budget.consume("files"); budget.consume("bytes", size);
  const before = fs.statSync(file);
  if (!before.isFile() || before.nlink !== 1 || before.size !== size || path.relative(file,fs.realpathSync(file))) throw problem("资源文件链接或大小已改变");
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const buffer = Buffer.alloc(size + 1); let offset = 0;
  try {
    const opened = fs.fstatSync(descriptor);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1 || opened.size !== size) throw problem("资源在打开时发生变化");
    while (offset < buffer.length) { const read = fs.readSync(descriptor, buffer, offset, buffer.length - offset, null); if (!read) break; offset += read; }
    const after = fs.fstatSync(descriptor);
    if (after.mtimeMs !== opened.mtimeMs || after.nlink !== 1) throw problem("资源在读取时发生变化");
  } finally { fs.closeSync(descriptor); }
  if (offset !== size) throw problem("资源在扫描时发生变化，请重新同步");
  return buffer.subarray(0, offset);
}

function fingerprintSkill(directory, roots, limits = LIMITS, budget = createBudget(), includeBody = false) {
  budget.consume("nodes");
  const real = fs.realpathSync(directory);
  if (!trusted(real, roots)) throw problem("技能真实路径超出允许的技能目录");
  const cached = budget.cache.get(keyPath(real));
  if (cached && (!includeBody || typeof cached.body === "string")) return cached;
  const manifest = []; let count = 0; let bytes = 0; let nodes = 0; let skillText;
  function walk(file, relative, depth, ancestry) {
    budget.consume("nodes");
    if (++nodes > limits.entries) throw problem("技能资源总条目超过扫描上限");
    if (depth > limits.depth) throw problem("技能目录深度超过扫描上限");
    const actual = fs.realpathSync(file);
    if (!trusted(actual, roots)) throw problem("技能资源链接逃出允许目录");
    const stat = fs.statSync(actual);
    if (stat.isDirectory()) {
      if (ancestry.has(keyPath(actual))) throw problem("技能资源包含循环链接");
      const next = new Set(ancestry); next.add(keyPath(actual));
      const entries = directoryEntries(actual, budget, limits.entries).map(entry => entry.name).sort();
      if (entries.length > limits.entries) throw problem("技能目录条目超过扫描上限");
      manifest.push([relative, "directory"]);
      for (const name of entries) walk(path.join(actual, name), relative ? relative + "/" + name : name, depth + 1, next);
    } else if (stat.isFile()) {
      count += 1; bytes += stat.size;
      if (count > limits.files || stat.size > limits.fileBytes || bytes > limits.bundleBytes) throw problem("技能资源大小或文件数超过扫描上限");
      const data = boundedRead(actual, stat.size, budget);
      if (relative === "SKILL.md") {
        if (stat.size > 128 * 1024) throw problem("技能说明超过 128 KiB");
        skillText = includeBody ? data.toString("utf8") : data.subarray(0,4096).toString("utf8");
      }
      manifest.push([relative, hash(data)]);
    } else throw problem("技能资源包含不支持的文件类型");
  }
  walk(real, "", 0, new Set());
  const md = path.join(real, "SKILL.md");
  if (!fs.statSync(md).isFile()) throw problem("缺少 SKILL.md");
  const text = skillText || "";
  const scope = (text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/) || [null, ""])[1];
  const value = (field) => ((scope.match(new RegExp("^" + field + ":\\s*(.+)$", "m")) || [])[1] || "").trim().replace(/^['"]|['"]$/g, "");
  const result = { fingerprint: hash(JSON.stringify(manifest)), realpath: real, originalName: value("name") || path.basename(directory), description: value("description").slice(0, 180) };
  if (includeBody) result.body = skillText;
  budget.cache.set(keyPath(real), result); return result;
}

function resolveDshBuiltinSkillsDir(env = process.env, home = os.homedir()) {
  const rel = path.join("resources", "app", "dsh", "node_modules", "@deepseek-ai", "dsh-agent-preset", "skills");
  const dshHome = String((env && (env.HUIXIN_DSH_HOME || env.DSH_HOME)) || "").trim();
  if (dshHome) return path.join(dshHome, rel);
  const candidates = [];
  const localAppData = String((env && env.LOCALAPPDATA) || path.join(home, "AppData", "Local")).trim();
  if (localAppData) candidates.push(path.join(localAppData, "Programs", "DSH", rel));
  const programFiles = String((env && (env.ProgramFiles || env.PROGRAMFILES)) || "").trim();
  if (programFiles) candidates.push(path.join(programFiles, "DSH", rel));
  if (process.platform === "darwin") {
    candidates.push(path.join("/Applications", "DSH.app", "Contents", "Resources", "app", "dsh", "node_modules", "@deepseek-ai", "dsh-agent-preset", "skills"));
  }
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch (_) {}
  }
  return null;
}

function discoverRoots(options = {}, projects = []) {
  const budget = options.libraryBudget || createBudget(options.libraryLimits);
  const home = options.libraryHome || os.homedir();
  const env = options.libraryEnv || (options.libraryHome ? {} : process.env);
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  const kimiHome = env.KIMI_CODE_HOME || path.join(home, ".kimi-code");
  const copilotHome = env.COPILOT_HOME || path.join(home, ".copilot");
  const roots = [];
  const add = (source, label, dir, details) => roots.push({ source, label, dir: () => dir, ...details });
  for (const [source, label, folder] of [["claude", "Claude", ".claude"], ["grok", "Grok", ".grok"], ["dsh", "DSH", ".dsh"], ["kimi-legacy", "Kimi 旧版", ".kimi"], ["gemini", "Gemini", ".gemini"], ["qwen", "Qwen", ".qwen"]]) add(source, label, path.join(home, folder, "skills"));
  add("codex", "Codex", path.join(codexHome, "skills"));
  add("kimi", "Kimi Code", path.join(kimiHome, "skills"));
  add("copilot", "Copilot", path.join(copilotHome, "skills"));
  add("pi", "Pi", path.join(home, ".pi", "agent", "skills"));
  const dshBuiltinDir = (!options.libraryHome || env.HUIXIN_DSH_HOME || env.DSH_HOME)
    ? resolveDshBuiltinSkillsDir(env, home)
    : null;
  if (dshBuiltinDir) add("dsh-builtin", "DSH 内置", dshBuiltinDir);
  add("opencode", "OpenCode", path.join(home, ".config", "opencode", "skills"));
  add("agents", "共享 .agents · DSH/Codex/Kimi/Qwen", path.join(home, ".agents", "skills"));
  add("huixin", "彗心用户技能", path.join(home, ".huixin", "skills"));
  add("mh", "彗心用户技能（旧 .mh 兼容）", path.join(home, ".mh", "skills"));
  add("antigravity", "Antigravity", path.join(home, ".gemini", "config", "skills"));
  add("antigravity-cli", "Antigravity CLI", path.join(home, ".gemini", "antigravity-cli", "skills"));
  add("antigravity-builtin", "Antigravity 内置", path.join(home, ".gemini", "antigravity-cli", "builtin", "skills"), {readOnly:true});
  add("codex-system", "Codex 系统", path.join(codexHome, "skills", ".system"));
  add("cua-driver", "Cua Driver", path.join(home, ".cua-driver", "skills"), { readOnly: true });
  // Installed plugin layout: cache/<registry>/<plugin>/<version>/skills (bounded directories only).
  let visited = 0;
  const incomplete = new Set();
  function plugins(dir, depth, source, label, boundary) {
    if (depth > 4) return;
    if (++visited > LIMITS.entries) { incomplete.add(source); return; }
    let entries;
    try {
      budget.consume("nodes");
      if (!within(boundary, fs.realpathSync(dir))) throw problem("插件目录链接超出允许路径");
      entries = directoryEntries(dir, budget);
    } catch (err) { if (err.code !== "ENOENT") incomplete.add(source); return; }
    const packageInfo = () => ({ readOnly:true, idPrefix:source + ":" + hash(keyPath(dir)).slice(0,16) });
    if (source !== "antigravity-plugin" && depth > 0) {
      const skillsEntry = entries.find(entry => entry.name === "skills" && entry.isDirectory() && !entry.isSymbolicLink());
      const isPackageRoot = !!skillsEntry || entries.some(entry => PLUGIN_MANIFEST_NAMES.has(entry.name));
      if (skillsEntry) add(source, label, path.join(dir, skillsEntry.name), packageInfo());
      if (isPackageRoot) return;
    }
    for (const entry of entries.slice(0, LIMITS.entries)) {
      if (budget.exhausted) { incomplete.add(source); break; }
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (lower.startsWith("plugin-backup-")) continue;
      const child = path.join(dir, entry.name);
      if (source === "antigravity-plugin") {
        // Only plugins/<installed package>/skills. Sample or vendor subtrees
        // inside a package must not become independent trusted roots.
        const skills = path.join(child, "skills");
        try {
          budget.consume("nodes");
          if (fs.lstatSync(skills,{throwIfNoEntry:false})?.isDirectory() && !path.relative(skills,fs.realpathSync(skills))) {
            add(source,label + " · " + entry.name,skills,{readOnly:true,idPrefix:source + ":" + encodeURIComponent(entry.name)});
          }
        } catch (err) { if (err.code !== "ENOENT") incomplete.add(source); }
      } else if (entry.name === "skills") add(source, label, child, packageInfo());
      else if (!PLUGIN_SKIP_DIRS.has(lower) && !entry.name.startsWith(".")) plugins(child, depth + 1, source, label, boundary);
    }
  }
  const caches = [
    ["antigravity-plugin", "Antigravity 已安装插件", path.join(home, ".gemini", "config", "plugins")],
    ["codex-plugin", "Codex 已安装插件", path.join(codexHome, "plugins", "cache")],
    ["claude-plugin", "Claude 已安装插件", path.join(home, ".claude", "plugins", "cache")],
  ];
  if (options.catalogEngine) caches.sort(([a],[b]) =>
    Number(isEngineCatalogSource(b,options.catalogEngine)) - Number(isEngineCatalogSource(a,options.catalogEngine)));
  for (const [source,label,dir] of caches) plugins(dir,0,source,label,dir);
  roots.discoveryPartial = incomplete.size > 0;
  roots.discoveryPartialSources = [...incomplete];
  for (const project of projects.slice(0, 100)) {
    const cwd = project && (project.cwd || project.path || project.rootPath);
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
    add("huixin-project", "彗心项目技能", path.join(cwd, ".huixin", "skills"));
    add("mh-project", "彗心项目技能（旧 .mh 兼容）", path.join(cwd, ".mh", "skills"));
    add("antigravity-project", "Antigravity 项目（兼容目录）", path.join(cwd, ".agent", "skills"));
    for (const [source, folder, label] of [["claude", ".claude", "Claude"], ["codex", ".codex", "Codex"], ["grok", ".grok", "Grok"], ["dsh", ".dsh", "DSH"], ["kimi", ".kimi-code", "Kimi Code"], ["pi", ".pi", "Pi"], ["gemini", ".gemini", "Gemini"], ["qwen", ".qwen", "Qwen"], ["copilot", ".github", "Copilot"], ["opencode", ".opencode", "OpenCode"], ["agents", ".agents", "共享 .agents · DSH/Codex/Kimi/Qwen/OpenCode"]]) add(source + "-project", label + " 项目", path.join(cwd, folder, "skills"));
  }
  return roots;
}

function discoverMcpSources(options = {}, projects = []) {
  const home = options.libraryHome || os.homedir();
  const env = options.libraryEnv || (options.libraryHome ? {} : process.env);
  const sources = [];
  const add = (source, label, kind, file, schema) => sources.push({ source, label, kind, file: () => file, schema });
  add("huixin", "彗心用户 MCP", "json", path.join(home, ".huixin", "mcp.json"));
  add("claude", "Claude", "json", path.join(home, ".claude.json"));
  add("codex", "Codex", "toml", path.join(env.CODEX_HOME || path.join(home, ".codex"), "config.toml"));
  add("antigravity", "Antigravity", "json", path.join(home, ".gemini", "config", "mcp_config.json"));
  add("antigravity-ide", "Antigravity IDE", "json", path.join(home, ".gemini", "antigravity", "mcp_config.json"));
  add("antigravity-cli", "Antigravity CLI", "json", path.join(home, ".gemini", "antigravity-cli", "mcp_config.json"));
  add("grok", "Grok", "json", path.join(home, ".grok", "config.json"));
  add("kimi", "Kimi Code", "json", path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "mcp.json"));
  add("kimi-legacy", "Kimi 旧版", "json", path.join(home, ".kimi", "mcp.json"));
  add("gemini", "Gemini", "json", path.join(home, ".gemini", "settings.json"), "gemini");
  add("qwen", "Qwen", "json", path.join(home, ".qwen", "settings.json"), "qwen");
  add("copilot", "Copilot", "json", path.join(env.COPILOT_HOME || path.join(home, ".copilot"), "mcp-config.json"));
  add("opencode", "OpenCode", "json", path.join(home, ".config", "opencode", "opencode.json"), "opencode");
  add("opencode-jsonc", "OpenCode JSONC", "jsonc", path.join(home, ".config", "opencode", "opencode.jsonc"), "opencode");
  for (const project of projects.slice(0, 100)) {
    const cwd = project && (project.cwd || project.path || project.rootPath);
    if (typeof cwd !== "string" || !path.isAbsolute(cwd)) continue;
    add("huixin-project", "彗心项目 MCP", "json", path.join(cwd, ".huixin", "mcp.json"));
    add("claude-project", "Claude 项目", "json", path.join(cwd, ".mcp.json"));
    add("antigravity-project", "Antigravity 项目", "json", path.join(cwd, ".agents", "mcp_config.json"));
    add("codex-project", "Codex 项目", "toml", path.join(cwd, ".codex", "config.toml"));
    add("kimi-project", "Kimi Code 项目", "json", path.join(cwd, ".kimi-code", "mcp.json"));
    add("gemini-project", "Gemini 项目", "json", path.join(cwd, ".gemini", "settings.json"), "gemini");
    add("qwen-project", "Qwen 项目", "json", path.join(cwd, ".qwen", "settings.json"), "qwen");
    add("opencode-project", "OpenCode 项目", "json", path.join(cwd, "opencode.json"), "opencode");
    add("opencode-project-jsonc", "OpenCode 项目 JSONC", "jsonc", path.join(cwd, "opencode.jsonc"), "opencode");
  }
  return sources;
}

function scanSkillSources(roots, budget = createBudget(), trustRoots = roots) {
  const items = []; const statuses = []; let partial = roots.length > LIMITS.roots || !!roots.discoveryPartial;
  for (const root of roots.slice(0, LIMITS.roots)) {
    if (budget.exhausted) { partial = true; break; }
    const dir = location(root, "dir"); const status = { source: root.source, label: root.label, dir, found: false, error: null };
    statuses.push(status);
    let entries;
    try {
      budget.consume("roots"); budget.consume("nodes");
      if (!trusted(fs.realpathSync(dir), trustRoots)) throw problem("技能根链接逃出允许目录");
      entries = directoryEntries(dir, budget); status.found = true;
    } catch (err) {
      if (err.code !== "ENOENT") { status.error = scanErrorMessage(err, "技能根读取失败或链接超出信任范围"); partial = true; }
      continue;
    }
    if (entries.length > LIMITS.entries) { partial = true; status.error = "技能根条目超过扫描上限"; }
    for (const entry of entries.slice(0, LIMITS.entries).sort((a, b) => a.name.localeCompare(b.name))) {
      if (budget.exhausted) { partial = true; break; }
      if (entry.name === ".system") continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillPath = path.join(dir, entry.name);
      const source = { source: root.source, sourceLabel: root.label, path: skillPath, id: (root.idPrefix || root.source) + ":" + entry.name };
      try {
        budget.consume("items"); budget.consume("nodes");
        const actual = fs.realpathSync(skillPath);
        if (!trusted(actual, trustRoots)) throw problem("技能链接逃出允许目录");
        let stat;
        try { stat = fs.statSync(path.join(actual, "SKILL.md")); } catch (err) { if (err.code === "ENOENT") continue; throw err; }
        if (!stat.isFile() || stat.size > 128 * 1024) throw problem("技能说明超过安全上限");
        const info = fingerprintSkill(skillPath, trustRoots, LIMITS, budget);
        items.push({ ...info, source: root.source, sourceLabel: root.label, path: skillPath, available: true, sources: [source] });
      } catch (err) {
        partial = true;
        if (budget.exhausted) { status.error = "库同步总预算已耗尽，剩余来源未扫描"; break; }
        items.push({ originalName: entry.name, path: skillPath, fingerprint: hash("unreadable:" + keyPath(skillPath)), available: false, comparison: "unproven", reason: scanErrorMessage(err, "技能资源无法安全读取；请检查链接、权限或扫描上限"), sources: [source] });
      }
      if (items.length >= LIMITS.entries) { partial = true; break; }
    }
    if (items.length >= LIMITS.entries) break;
  }
  return { items, statuses, partial };
}

// A sweep keeps only verified metadata between bounded batches. Quota retries always
// start the complete bundle again; an unfinished digest is never made available.
function createSkillSweep(roots) {
  return { roots: roots.slice(0, LIMITS.roots), trustRoots: roots, rootIndex: 0, entryIndex: 0, entries: null,
    items: [], statuses: [], partial: roots.length > LIMITS.roots || !!roots.discoveryPartial,
    candidates: 0, completed: 0, retry: null, done: false };
}
function scanSkillBatch(state, budget) {
  const finishRoot = () => { state.rootIndex += 1; state.entryIndex = 0; state.entries = null; state.completed += 1; state.retry = null; };
  while (state.rootIndex < state.roots.length) {
    if (budget.exhausted) return state;
    const root = state.roots[state.rootIndex], dir = location(root, "dir");
    let status = state.statuses[state.rootIndex];
    if (!status) state.statuses.push(status = { source: root.source, label: root.label, dir, found: false, error: null });
    if (!state.entries) {
      const token = "root:" + state.rootIndex;
      try {
        budget.consume("roots"); budget.consume("nodes");
        if (!trusted(fs.realpathSync(dir), state.trustRoots)) throw problem("技能根链接逃出允许目录");
        state.entries = directoryEntries(dir, budget).filter(entry => entry.name !== ".system" && (entry.isDirectory() || entry.isSymbolicLink())).sort((a, b) => a.name.localeCompare(b.name));
        status.found = true; state.retry = null;
      } catch (err) {
        if (budget.exhausted && state.retry !== token) { state.retry = token; return state; }
        if (err.code !== "ENOENT") { status.error = scanErrorMessage(err, "技能根读取失败、链接超出信任范围或超过单批扫描上限"); state.partial = true; }
        finishRoot(); continue;
      }
    }
    while (state.entryIndex < state.entries.length) {
      if (budget.exhausted) return state;
      if (state.candidates >= SYNC_LIMITS.items) {
        state.partial = true; status.error = "技能候选总数超过扫描上限"; state.done = true; return state;
      }
      const entry = state.entries[state.entryIndex], skillPath = path.join(dir, entry.name);
      const origin = { source: root.source, sourceLabel: root.label, path: skillPath, id: (root.idPrefix || root.source) + ":" + entry.name };
      const token = "skill:" + state.rootIndex + ":" + state.entryIndex;
      try {
        budget.consume("items"); budget.consume("nodes");
        const actual = fs.realpathSync(skillPath);
        if (!trusted(actual, state.trustRoots)) throw problem("技能链接逃出允许目录");
        let stat;
        try { stat = fs.statSync(path.join(actual, "SKILL.md")); } catch (err) { if (err.code !== "ENOENT") throw err; }
        if (stat) {
          if (!stat.isFile() || stat.size > 128 * 1024) throw problem("技能说明超过安全上限");
          const info = fingerprintSkill(skillPath, state.trustRoots, LIMITS, budget);
          state.items.push({ ...info, source: root.source, sourceLabel: root.label, path: skillPath, available: true, sources: [origin] });
        }
      } catch (err) {
        if (budget.exhausted && state.retry !== token) { state.retry = token; return state; }
        state.partial = true;
        state.items.push({ originalName: entry.name, fingerprint: hash("unreadable:" + keyPath(skillPath)), path: skillPath,
          source: root.source, sourceLabel: root.label, available: false, comparison: "unproven",
          reason: scanErrorMessage(err, "技能资源无法安全完整读取；请检查链接、权限或扫描上限"), sources: [origin] });
      }
      state.entryIndex += 1; state.candidates += 1; state.completed += 1; state.retry = null;
    }
    finishRoot();
  }
  state.done = true; return state;
}

function scanMcpSources(sources, parsers, publicMcp, budget = createBudget()) {
  const items = []; const statuses = []; let partial = sources.length > LIMITS.roots;
  for (const source of sources.slice(0, LIMITS.roots)) {
    if (budget.exhausted) { partial = true; break; }
    const file = location(source, "file"); const status = { source: source.source, label: source.label, file, found: false, error: null }; statuses.push(status);
    try {
      budget.consume("roots"); budget.consume("nodes");
      const stat = fs.statSync(file); status.found = true;
      if (!stat.isFile() || stat.size > LIMITS.configBytes) throw problem("配置超过读取上限");
      // Config symlinks may only refer to the explicitly registered config directory.
      const actual = fs.realpathSync(file);
      if (!within(path.dirname(file), actual)) throw problem("配置链接逃出允许目录");
      if (typeof parsers[source.kind] !== "function") { status.unsupported = true; throw problem("配置格式尚不支持"); }
      const parsed = parsers[source.kind](boundedRead(actual, stat.size, budget).toString("utf8"), source);
      if (!Array.isArray(parsed)) throw problem("配置解析失败");
      if (parsed.length > LIMITS.entries) throw problem("配置条目超过扫描上限");
      const prefix = source.source.includes("-project") ? source.source + ":" + hash(keyPath(file)).slice(0,16) : source.source;
      for (const raw of parsed) {
        budget.consume("items"); budget.consume("nodes");
        const safe = publicMcp(raw);
        const reserved = isReservedMcp(raw.name);
        if (reserved) safe.runtimeBlocked = true;
        const origin = { source: source.source, sourceLabel: source.label, file, id: prefix + ":" + raw.name, originalName: raw.name };
        const shape = {
          transport: safe.transport, command: safe.command || null, args: safe.args || [], url: raw.url || null,
          ...(safe.envRefs && Object.keys(safe.envRefs).length ? { envRefs: safe.envRefs } : {}),
          ...(safe.headerRefs && Object.keys(safe.headerRefs).length ? { headerRefs: safe.headerRefs } : {}),
        };
        // Never compare redacted credentials. Unprovable configurations remain separate by source identity.
        const fingerprint = hash(JSON.stringify(safe.runtimeBlocked ? ["unproven", keyPath(file), raw.name] : shape));
        const blockedReason = safe.nativeManaged && Array.isArray(safe.detectedEnvKeys) && safe.detectedEnvKeys.length
          ? "原生配置含环境变量（" + safe.detectedEnvKeys.slice(0, 4).join("、") + (safe.detectedEnvKeys.length > 4 ? " 等" : "") + "），可在原生会话使用，或点击「配置」核对环境变量引用"
          : "含认证、环境或高级配置，不能证明等价；请在原生配置使用或手动登记环境变量引用";
        items.push({ ...safe, source: source.source, sourceLabel: source.label, originalName: raw.name, fingerprint, runtimeVersion: 1, available: !reserved,
          comparison: safe.runtimeBlocked ? "unproven" : "exact-config", reason: reserved ? "此名称由彗心会话工具保留" :
            safe.runtimeBlocked ? blockedReason : "", sources: [origin] });
      }
    } catch (err) {
      if (err.code !== "ENOENT") { status.error = scanErrorMessage(err, "MCP 配置读取失败、格式不支持或超过安全上限"); partial = true; }
    }
  }
  return { items, statuses, partial };
}

const CLI_BUILTIN_SOURCES = new Set(["codex-system", "antigravity-builtin"]);
function isCliBuiltinSource(source) {
  return CLI_BUILTIN_SOURCES.has(String(source || "").toLowerCase());
}
function versionedPluginSlot(itemOrSource, fallbackOriginalName) {
  if (!itemOrSource) return null;
  const source = String(itemOrSource.source || "").toLowerCase();
  if (!source.endsWith("-plugin")) return null;
  const normalized = String(itemOrSource.path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const match = normalized.match(/\/plugins\/cache\/([^/]+)\/([^/]+)\/([^/]+)\/skills\/([^/]+)$/i);
  if (!match) return null;
  const origName = itemOrSource.originalName || fallbackOriginalName || itemOrSource.name || "";
  return {
    slot: [source, match[1].toLowerCase(), match[2].toLowerCase(), match[4].toLowerCase(), String(origName).toLowerCase()].join("|"),
    version: match[3],
  };
}
function normalizeName(value) { return String(value || "entry").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 70) || "entry"; }
function reconcile(kind, previous, scanned) {
  const groups = []; const used = new Set(previous.map(item => item.name));
  const sourceKey = (source) => keyPath(source.path || source.file || ".") + "|" + String(source.originalName || "");
  // An MCP name is also a routing key. Keep stored digests stable for existing
  // registrations but never let one server claim a different server's route.
  const identity = item => kind === "mcp" ? JSON.stringify([item.originalName || item.name, item.fingerprint]) : item.fingerprint;
  const byFingerprint = new Map(); const bySource = new Map();
  const versionKey = value => process.platform === "win32" ? String(value || "").toLowerCase() : String(value || "");
  const builtinPathKey = (filePath, origName) => keyPath(filePath) + "|" + String(origName || "").toLowerCase();
  const entryOrigins = (entry) => {
    const origins = Array.isArray(entry.sources) ? entry.sources.filter(Boolean).slice() : [];
    if (typeof entry.path === "string" && entry.path && !origins.some(source => typeof source.path === "string" && source.path
        && keyPath(source.path) === keyPath(entry.path)
        && (!entry.source || String(source.source || "").toLowerCase() === String(entry.source).toLowerCase()))) {
      origins.unshift({ source: entry.source, path: entry.path });
    }
    return origins;
  };
  const liveByPluginSlot = new Map();
  const scannedPluginVersionsBySlot = new Map();
  const liveByBuiltinPath = new Map();
  const inheritedDisabledByKey = new Map();
  for (const item of scanned.items) {
    const key = identity(item);
    if (!byFingerprint.has(key)) byFingerprint.set(key, []);
    byFingerprint.get(key).push(item);
    for (const source of item.sources) if (!bySource.has(sourceKey(source))) bySource.set(sourceKey(source), item);
    if (kind === "skills" && !scanned.viewOnly) {
      const origName = item.originalName || item.name || "";
      for (const origin of entryOrigins(item)) {
        const pluginSlot = versionedPluginSlot(origin, origName);
        if (pluginSlot) {
          if (!scannedPluginVersionsBySlot.has(pluginSlot.slot)) scannedPluginVersionsBySlot.set(pluginSlot.slot, new Set());
          scannedPluginVersionsBySlot.get(pluginSlot.slot).add(versionKey(pluginSlot.version));
          if (item.available !== false) {
            if (!liveByPluginSlot.has(pluginSlot.slot)) liveByPluginSlot.set(pluginSlot.slot, []);
            liveByPluginSlot.get(pluginSlot.slot).push({ item, version: pluginSlot.version });
          }
        }
        if (item.available !== false && typeof origin.path === "string" && origin.path && isCliBuiltinSource(origin.source)) {
          const bKey = builtinPathKey(origin.path, origName);
          if (!liveByBuiltinPath.has(bKey)) liveByBuiltinPath.set(bKey, item);
        }
      }
    }
  }
  // Preserve every existing route name and its bound meaning; a modified bundle becomes a new group.
  const upgradedUnprovenPaths = new Set();
  for (const old of previous) {
    let match; let primaryVerified = false;
    const oldUnprovenPlaceholder = old.available === false && old.comparison === "unproven";
    if (old.fingerprint) {
      const primary = old.path ? { path: old.path } : (old.sources || []).find(source => source.source === old.source);
      const preferred = primary && bySource.get(sourceKey(primary));
      if (preferred && !preferred._used && (identity(preferred) === identity(old) || (kind === "skills" && oldUnprovenPlaceholder && preferred.available !== false))) {
        match = preferred; primaryVerified = true;
        if (oldUnprovenPlaceholder) upgradedUnprovenPaths.add(sourceKey(primary));
      } else {
        const candidates = byFingerprint.get(identity(old)) || [];
        while (candidates.length && !match) { const candidate = candidates.pop(); if (!candidate._used) match = candidate; }
      }
    } else {
      for (const source of old.sources || (old.path ? [{ path: old.path }] : [])) { const candidate = bySource.get(sourceKey(source)); if (candidate && !candidate._used) { match = candidate; primaryVerified = true; break; } }
    }
    if (match) {
      match._used = true;
      const primary = {};
      if (primaryVerified) for (const key of ["path", "realpath", "source", "sourceLabel", "originalName"]) if (old[key] !== undefined && !(oldUnprovenPlaceholder && key === "originalName")) primary[key] = old[key];
      const updated = { ...old, ...match, ...primary, name: old.name, id: old.id || hash(kind + ":" + old.name).slice(0, 24), enabled: old.enabled !== false, managed: true };
      if (kind === "mcp") {
        if (match.sourceDisabled && !old.sourceDisabled) updated.enabled = false;
        for (const key of ["sourceDisabled","nativeManaged","detectedEnvKeys","detectedHeaderKeys","envRefs","headerRefs","description"]) {
          if (!Object.hasOwn(match,key)) delete updated[key];
        }
      } else if (match.available) {
        updated.comparison = "bundle-sha256";
        updated.reason = "";
      }
      groups.push(updated);
    } else if (scanned.viewOnly) {
      groups.push({ ...old, id: old.id || hash(kind + ":" + old.name).slice(0, 24), originalName: old.originalName || old.name, enabled: old.enabled !== false, available: old.available !== false,
        sources: old.sources || (old.path ? [{ source: old.source, sourceLabel: old.sourceLabel, path: old.path }] : []), comparison: old.comparison || (old.fingerprint ? "bundle-sha256" : "manual"), reason: old.reason || "" });
    } else if (!old.managed) {
      groups.push({ ...old, id: old.id || hash(kind + ":" + old.name).slice(0, 24), originalName: old.originalName || old.name, enabled: old.enabled !== false, available: old.available !== false,
        sources: old.sources || (old.path ? [{ source: old.source, sourceLabel: old.sourceLabel, path: old.path }] : []), comparison: old.comparison || "manual", reason: old.reason || "" });
    } else if (oldUnprovenPlaceholder && old.path && upgradedUnprovenPaths.has(sourceKey({ path: old.path }))) {
      continue;
    } else {
      if (kind === "skills") {
        const oldOrigName = old.originalName || old.name || "";
        const oldOrigins = entryOrigins(old);
        let supersededReplacements = null;
        if (oldOrigins.length) {
          const oldSlots = oldOrigins.map(origin => versionedPluginSlot(origin, oldOrigName));
          if (oldSlots.every(Boolean)) {
            const oldVersionsBySlot = new Map();
            for (const entry of oldSlots) {
              if (!oldVersionsBySlot.has(entry.slot)) oldVersionsBySlot.set(entry.slot, new Set());
              oldVersionsBySlot.get(entry.slot).add(versionKey(entry.version));
            }
            let oldVersionPresent = false;
            const replacements = [];
            for (const [slot, oldVersions] of oldVersionsBySlot.entries()) {
              const scannedVersions = scannedPluginVersionsBySlot.get(slot);
              if (scannedVersions && [...oldVersions].some(version => scannedVersions.has(version))) {
                oldVersionPresent = true;
                break;
              }
              for (const candidate of liveByPluginSlot.get(slot) || []) {
                if (!oldVersions.has(versionKey(candidate.version))) replacements.push(candidate.item);
              }
            }
            if (!oldVersionPresent && replacements.length) supersededReplacements = replacements;
          }
        }
        if (!supersededReplacements && oldOrigins.length
            && oldOrigins.every(origin => typeof origin.path === "string" && origin.path && isCliBuiltinSource(origin.source))
            && (!old.source || isCliBuiltinSource(old.source))) {
          const replacements = [];
          for (const origin of oldOrigins) {
            const rep = liveByBuiltinPath.get(builtinPathKey(origin.path, oldOrigName));
            if (rep && identity(rep) !== identity(old)) replacements.push(rep);
          }
          if (replacements.length) supersededReplacements = replacements;
        }
        if (supersededReplacements) {
          if (old.enabled === false) {
            for (const rep of supersededReplacements) inheritedDisabledByKey.set(identity(rep), true);
          }
          if (old.originalName) used.add(old.originalName);
          continue;
        }
      }
      groups.push({ ...old, available: false, reason: scanned.partial ? "来源读取不完整；保留原登记，暂不可选择" : "已登记来源未找到；保留启用偏好" });
    }
  }
  const merged = new Map(groups.filter(group => group.available && group.fingerprint).map(group => [identity(group), group]));
  for (const item of scanned.items) {
    if (item._used) continue;
    const existing = merged.get(identity(item));
    if (existing) {
      for (const source of item.sources) if (!existing.sources.some(other => sourceKey(other) === sourceKey(source))) existing.sources.push(source);
      continue;
    }
    const original = item.originalName;
    let name = original;
    if (used.has(name) || (kind === "mcp" && (!/^[A-Za-z0-9_-]{1,100}$/.test(name) || isReservedMcp(name)))) name = normalizeName(original) + "__" + item.fingerprint.slice(0, 8);
    let serial = 1; const base = name;
    while (used.has(name)) name = base + "_" + serial++;
    used.add(name);
    const enabled = inheritedDisabledByKey.has(identity(item)) ? false : (item.sourceDisabled ? false : true);
    const group = { ...item, name, id: hash(kind + ":" + name).slice(0, 24), enabled, managed: true };
    groups.push(group); if (group.available) merged.set(identity(item), group);
  }
  const availableNames = new Map();
  const activeNames = new Map();
  // Existing routes may intentionally retain separate preferences, including
  // after an unreadable mirror recovers. Count verified versions, not routes.
  function recordVersion(index, group) {
    const key = String(group.originalName || group.name).toLowerCase();
    if (!index.has(key)) index.set(key, new Set());
    index.get(key).add(group.fingerprint || group.id || group.name);
  }
  for (const group of groups) {
    if (group.available !== false) {
      recordVersion(availableNames, group);
      if (group.enabled !== false && !group.runtimeBlocked) recordVersion(activeNames, group);
    }
  }
  return groups.map(group => {
    const clean = { ...group }; delete clean._used;
    const canonicalSource = source => [String(source.source || ""), sourceKey(source), String(source.id || "")].join("|");
    clean.sources = (clean.sources || []).slice().sort((a, b) => { const left = canonicalSource(a); const right = canonicalSource(b); return left < right ? -1 : left > right ? 1 : 0; });
    clean.displayName = kind === "mcp" && clean.builtin && isBrowserName(clean.name) ? BROWSER_LABEL : clean.originalName || clean.name;
    clean.description = clean.description || "";
    clean.fingerprint = clean.fingerprint || null;
    clean.manual = clean.source === "mh" && !clean.builtin;
    const lowerName = (clean.originalName || clean.name).toLowerCase();
    clean.conflict = clean.available !== false && availableNames.get(lowerName)?.size > 1;
    clean.activeConflict = clean.available !== false && clean.enabled !== false && !clean.runtimeBlocked && activeNames.get(lowerName)?.size > 1;
    clean.comparison = clean.comparison || (clean.fingerprint ? "bundle-sha256" : "unproven");
    clean.reason = clean.reason || (clean.conflict ? "同名内容不同，保留为独立条目" : "");
    return Object.fromEntries(Object.keys(clean).sort().map(key => [key, clean[key]]));
  });
}

function summary(groups) {
  return {
    total: groups.length,
    enabled: groups.filter(g => g.enabled !== false && g.available !== false && !g.runtimeBlocked).length,
    duplicates: groups.reduce((n, g) => n + Math.max(0, (g.sources || []).length - 1), 0),
    conflicts: groups.filter(g => g.conflict).length,
    activeConflicts: groups.filter(g => g.activeConflict).length,
    missing: groups.filter(g => g.available === false).length,
    blocked: groups.filter(g => g.available !== false && g.runtimeBlocked).length,
  };
}

module.exports = { LIMITS, SYNC_LIMITS, createBudget, boundedRead, hash, location, within, fingerprintSkill, discoverRoots, discoverMcpSources, isEngineCatalogSource, isReservedMcp, scanSkillSources, createSkillSweep, scanSkillBatch, scanMcpSources, reconcile, summary };
