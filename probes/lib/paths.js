"use strict";

const fs = require("fs");
const path = require("path");

function tryRealpath(p) {
  try {
    return { ok: true, path: fs.realpathSync.native(p) };
  } catch (err) {
    return { ok: false, error: err.code || String(err) };
  }
}

function lexicalInside(root, target) {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isLinkLike(stats) {
  if (!stats) return false;
  if (stats.isSymbolicLink()) return true;
  if (process.platform === "win32" && typeof stats.isDirectory === "function" && stats.isDirectory()) {
    return false;
  }
  return false;
}

function assertInsideAuthorized(root, target, options = {}) {
  const create = Boolean(options.create);
  if (!root || !target) return { ok: false, reason: "missing_path" };
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const rootReal = tryRealpath(resolvedRoot);
  if (!rootReal.ok) return { ok: false, reason: "root_unresolvable", error: rootReal.error };

  let lstat = null;
  try {
    lstat = fs.lstatSync(resolvedTarget);
  } catch (_) {
    lstat = null;
  }
  const exists = Boolean(lstat);

  if (exists) {
    const real = tryRealpath(resolvedTarget);
    if (!real.ok) return { ok: false, reason: "target_unresolvable", error: real.error };
    if (!lexicalInside(rootReal.path, real.path)) {
      return { ok: false, reason: "realpath_outside", realPath: real.path };
    }
    return { ok: true, realPath: real.path, resolvedPath: resolvedTarget };
  }

  if (!create) return { ok: false, reason: "missing" };
  const parent = path.dirname(resolvedTarget);
  if (!fs.existsSync(parent)) return { ok: false, reason: "parent_missing", parent };
  const parentReal = tryRealpath(parent);
  if (!parentReal.ok) return { ok: false, reason: "parent_unresolvable", error: parentReal.error };
  if (!lexicalInside(rootReal.path, parentReal.path)) {
    return { ok: false, reason: "parent_outside", realPath: parentReal.path };
  }
  const projected = path.join(parentReal.path, path.basename(resolvedTarget));
  if (!lexicalInside(rootReal.path, projected)) {
    return { ok: false, reason: "projected_outside", realPath: projected };
  }
  return { ok: true, realPath: projected, resolvedPath: resolvedTarget };
}

function isPathInside(root, target) {
  return assertInsideAuthorized(root, target, { create: false }).ok
    || assertInsideAuthorized(root, target, { create: true }).ok;
}

module.exports = {
  tryRealpath,
  lexicalInside,
  isLinkLike,
  assertInsideAuthorized,
  isPathInside,
};
