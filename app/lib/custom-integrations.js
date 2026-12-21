"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { boundedRead, createBudget } = require("./library-sources");
const { atomicJson } = require("./store-persistence");

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const windows = process.platform === "win32";
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_SKILL_BYTES = 128 * 1024;
const REGISTRY_LIMITS = { plugins: 32 * 1024 * 1024, apps: 16 * 1024 * 1024 };
const controls = /[\x00-\x1f\x7f]/;
const localAbsolute = value => path.isAbsolute(value) &&
  (!windows || /^[A-Za-z]:[\\/][^:"<>|?*]*$/.test(value));

function localPath(value, field) {
  if (typeof value !== "string" || controls.test(value) || value.length > 1024 || !localAbsolute(value.trim())) {
    throw fail(400, field + "必须是本机绝对路径");
  }
  return path.resolve(value.trim());
}

// Check every candidate, including intermediate metadata folders, before probing
// a child. boundedRead verifies descriptor identity, link count and read size.
function pluginEntry(file, directory, limit) {
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (!(directory ? st.isDirectory() : st.isFile() && st.nlink === 1) ||
        st.isSymbolicLink() || path.relative(file, fs.realpathSync(file))) {
      throw fail(400, "插件目录及内容必须是常规文件或目录，不支持链接");
    }
    if (!directory && st.size > limit) throw fail(413, "插件文件大小超过 " + (limit / 1024) + " KiB 上限");
    return st;
  } catch (error) {
    if (error.statusCode) throw error;
    throw fail(400, "插件目录或文件无法访问");
  }
}

function pluginDirectory(dir) {
  if (!pluginEntry(dir, true)) throw fail(404, "未找到插件目录");
  const skills = path.join(dir, "skills");
  const skillPaths = pluginEntry(skills, true) ? [skills] : [];
  if (pluginEntry(path.join(dir, "SKILL.md"), false, MAX_SKILL_BYTES)) skillPaths.push(dir);
  return skillPaths;
}

function pluginFile(dir, name) {
  const file = path.join(dir, name);
  if (path.dirname(file) !== dir && !pluginEntry(path.dirname(file), true)) return null;
  const st = pluginEntry(file, false, name === "SKILL.md" ? MAX_SKILL_BYTES : MAX_MANIFEST_BYTES);
  if (!st) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(boundedRead(file, st.size, createBudget()));
  } catch (err) {
    if (err.statusCode) throw err;
    throw fail(400, "插件文件读取失败或不是 UTF-8 文本");
  }
}

function parseManifest(value) {
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw fail(413, "插件清单超过 512 KiB 上限");
    const parsed = typeof value === "string" ? JSON.parse(text.trim()) : value;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
  }
  throw fail(400, "插件清单必须是有效的 JSON 对象");
}

// All custom fields are public in the editor and export, with some also sent
// to the model. Reject credential-shaped values before storing or projecting.
function assertPublic(value, secretLike) {
  if (typeof value === "string") {
    if (secretLike(value) || /-----BEGIN [A-Z ]*PRIVATE KEY-----/i.test(value)) {
      throw fail(400, "自定义配置不能包含明文凭据");
    }
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) assertPublic(child, secretLike);
  }
}

function httpUrl(value, secretLike) {
  const invalid = () => fail(400, "请填写不含凭据的完整 HTTP/HTTPS 地址");
  if (typeof value !== "string" || value.length > 4096 || controls.test(value) ||
      !/^https?:\/\/[^/\\?#\s]/i.test(value.trim()) || value.includes("\\")) throw invalid();
  let url, decoded;
  try { url = new URL(value); decoded = decodeURIComponent(url.href); } catch (_) { throw invalid(); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096 ||
      controls.test(decoded) || secretLike(decoded) || /(?:[?&#])(?:auth|key|session|signature|sig|access_key|private_key|passwd)=/i.test(decoded)) throw invalid();
  return url.href;
}

function desktopCommand(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 1024 || controls.test(value) ||
      !(localAbsolute(name) || /^[\p{L}\p{N}_+-][\p{L}\p{N}_.+-]*$/u.test(name)) ||
      (windows && path.extname(name) && !/\.(?:exe|com|cmd|bat|lnk)$/i.test(name))) {
    throw fail(400, "请填写本机可执行文件的绝对路径或单独命令名，参数需单独填写");
  }
  return name;
}

function resolveExecutablePath(command, env) {
  const candidates = localAbsolute(command) ? [command] : String(env.PATH || env.Path || "")
    .split(path.delimiter).filter(localAbsolute).map(dir => path.join(dir, command));
  const suffixes = windows && !path.extname(command) ? [".exe", ".com", ".cmd", ".bat", ".lnk"] : [""];
  for (const candidate of candidates) for (const suffix of suffixes) {
    const file = path.resolve(candidate + suffix);
    try {
      if (!fs.statSync(file).isFile()) continue;
      if (!windows) fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch (_) { /* Try the next absolute PATH entry. */ }
  }
  return null;
}

function launchArgs(args, secretLike) {
  if (!Array.isArray(args) || args.length > 32 || args.some(arg => typeof arg !== "string" ||
      controls.test(arg) || arg.length > 4096) || args.join(" ").length > 16384) {
    throw fail(400, "启动参数必须是最多 32 项的单行字符串数组，每项最多 4096 字符，总计最多 16384 字符");
  }
  if (args.some(arg => /^(?:--?|\/)(?:[\w.-]*[-_])?(?:password|passwd|secret|token|authorization|cookie|api[-_]?key|private[-_]?key)(?:$|[=:\s])/i.test(arg))) {
    throw fail(400, "启动参数不能包含明文凭据");
  }
  assertPublic(args, secretLike);
  return args.slice();
}

function checkScriptArgs(exe, args) {
  if (!windows) return;
  if (/\.lnk$/i.test(exe) && args.length) throw fail(400, "快捷方式不支持附加参数，请选择实际可执行文件");
  // cmd.exe still interprets its /c string when spawn's shell option is false.
  if (/\.(?:cmd|bat)$/i.test(exe) && [exe, ...args].some(arg => /["%!&|<>^]/.test(arg))) {
    throw fail(400, "批处理路径或参数含不支持的特殊字符");
  }
}

function desktopLaunch(exe, args, cwd, background) {
  checkScriptArgs(exe, args);
  const options = { cwd, windowsHide: background, shell: false };
  if (windows && /\.lnk$/i.test(exe)) {
    return [path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), [exe], options];
  }
  if (windows && /\.(?:cmd|bat)$/i.test(exe)) {
    const cmd = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
    const plan = require("./cli-update-runner").spawnPlan(exe, args, "win32", cmd);
    if (plan.args.at(-1).length > 8000) throw fail(400, "批处理启动命令过长");
    return [plan.command, plan.args, { ...options, windowsVerbatimArguments: true }];
  }
  return [exe, args, options];
}

function launchEnvironment(source) {
  const allowed = /^(?:SystemRoot|WINDIR|COMSPEC|PATH|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramData|CommonProgramFiles(?:\(x86\))?|TEMP|TMP|TMPDIR|USERPROFILE|HOMEDRIVE|HOMEPATH|USERNAME|USER|APPDATA|LOCALAPPDATA|HOME|LANG|LC_ALL|LC_CTYPE|DISPLAY|WAYLAND_DISPLAY|XDG_RUNTIME_DIR|XDG_CONFIG_HOME|XDG_DATA_HOME|DBUS_SESSION_BUS_ADDRESS)$/i;
  return Object.fromEntries(Object.entries(source).filter(([key]) => allowed.test(key)));
}

// The relay owns the data directory. Keep read/modify/replace synchronous
// within that writer, and never overwrite a malformed or future-version file.
function readRegistry(file, key, idPattern, normalize) {
  try {
    const info = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!info) return [];
    if (!info.isFile() || info.size > REGISTRY_LIMITS[key]) throw new Error();
    const canonical = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    const record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(boundedRead(canonical, info.size, createBudget())));
    const list = record[key], ids = new Set(), names = new Set();
    if (record.version !== 1 || !Array.isArray(list) || list.length > 256 || Object.keys(record).length !== 2) throw new Error();
    for (const row of list) {
      const { id, createdAt, updatedAt, ...fields } = row;
      if (typeof id !== "string" || !idPattern.test(id) || ids.has(id) || names.has(row.name.toLowerCase()) ||
          new Date(createdAt).toISOString() !== createdAt || new Date(updatedAt).toISOString() !== updatedAt ||
          !isDeepStrictEqual(row, { ...normalize(fields, row), updatedAt })) throw new Error();
      ids.add(id); names.add(row.name.toLowerCase());
    }
    return list;
  } catch (_) {
    throw fail(409, (key === "plugins" ? "自定义插件" : "自定义应用") + "清单读取或校验失败，已保留原文件，请修复后重试");
  }
}

function writeRegistry(file, key, list) {
  const record = { version: 1, [key]: list };
  if (Buffer.byteLength(JSON.stringify(record)) + 1 > REGISTRY_LIMITS[key]) throw fail(413, "自定义清单超过容量上限");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicJson(file, record, fs, randomUUID());
}

module.exports = {
  localPath, pluginDirectory, pluginFile, parseManifest, assertPublic, httpUrl, desktopCommand, resolveExecutablePath,
  launchArgs, checkScriptArgs, desktopLaunch, launchEnvironment, readRegistry, writeRegistry,
};
