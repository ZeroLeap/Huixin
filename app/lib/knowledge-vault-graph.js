"use strict";

const posix = require("node:path").posix;

// Resolve targets only against the bounded set of Markdown notes supplied by the
// vault scanner. Link text is never passed to a filesystem API.
function linkResolver(paths) {
  const exact = new Set(paths);
  const byLeaf = new Map();
  const folded = new Map();
  for (const file of paths) {
    for (const [index, key] of [[byLeaf, posix.basename(file).toLowerCase()], [folded, file.toLowerCase()]]) {
      index.set(key, index.has(key) ? null : file);
    }
  }
  function find(file) {
    return exact.has(file) ? file : folded.get(file.toLowerCase());
  }
  return (source, rawTarget, wiki) => {
    let target = rawTarget.trim();
    if (!wiki) {
      try { target = decodeURIComponent(target); } catch { return null; }
    }
    if (target.startsWith("#")) return source;
    target = target.split("#")[0];
    if (!target || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target) || target.includes("\\")) return null;
    // A dot inside a basename is legitimate, even when the .md suffix was omitted.
    if (!/\.md$/i.test(target)) target += ".md";
    const dir = posix.dirname(source);
    if (wiki && target.includes("/") && !target.startsWith(".")) return find(posix.normalize(target.replace(/^\//, "")));
    const relative = posix.normalize(posix.join(dir, target));
    if (relative === ".." || relative.startsWith("../")) return null;
    const near = find(relative);
    if (near || !wiki || target.includes("/")) return near;
    return byLeaf.get(target.toLowerCase());
  };
}

function* references(text) {
  let fence;
  let inComment = false;
  for (let line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    let cursor = 0;
    const visible = [];
    for (const comment of line.matchAll(/%%/g)) {
      if (!inComment) visible.push(line.slice(cursor, comment.index));
      inComment = !inComment;
      cursor = comment.index + 2;
    }
    if (!inComment) visible.push(line.slice(cursor));
    line = visible.join(" ");
    const ticks = [...line.matchAll(/`+/g)];
    const next = new Map(), closing = [];
    for (let i = ticks.length - 1; i >= 0; --i) {
      const length = ticks[i][0].length;
      closing[i] = next.get(length);
      next.set(length, i);
    }
    cursor = 0;
    const prose = [];
    for (let i = 0; i < ticks.length; ++i) {
      if (closing[i] === undefined) continue;
      prose.push(line.slice(cursor, ticks[i].index));
      i = closing[i];
      cursor = ticks[i].index + ticks[i][0].length;
    }
    prose.push(line.slice(cursor));
    line = prose.join(" ");
    for (const match of line.matchAll(/(?<!\\)\[\[([^\[\]\n|]+)(?:\|[^\[\]\n]*)?\]\]|(?<!\\)\[[^\[\]\n]*\]\((?:<([^<>\n]+)>|([^\s()]+))\)/g)) {
      yield { target: match[1] ?? match[2] ?? match[3], wiki: match[1] !== undefined };
    }
  }
}

async function buildGraph(files, load) {
  const resolve = linkResolver(files);
  const nodes = files.map(id => ({ id, label: posix.basename(id).replace(/\.md$/i, "") }));
  const edges = [], unresolved = [];
  let occurrences = 0;
  for (const source of files) {
    const destinations = new Set(), missing = new Set();
    for (const { target, wiki } of references(await load(source))) {
      if (++occurrences > 100000) throw Object.assign(new Error("知识库链接超过索引上限"), { statusCode: 413 });
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(target)) continue;
      const resolved = resolve(source, target, wiki);
      if (resolved) destinations.add(resolved);
      else missing.add(target);
    }
    for (const target of destinations) edges.push({ source, target });
    for (const target of missing) unresolved.push({ source, target });
  }
  return { nodes, edges, unresolved };
}

module.exports = { buildGraph };
