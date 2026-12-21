"use strict";

const { createHash } = require("node:crypto");
const { normalizeSshHostIds, parseSshSlashTokens, sshReferences, validateSshTargets, resolveSshTargets } = require("./ssh-chat");
const { matchHostRefs } = require("./ssh-workspace");

// Only the server can supply a preflight catalog or an accepted selection.
// No host metadata is copied into a task, message or delivery receipt.
const SSH_CATALOG = Symbol("submission SSH catalog");
const ACCEPTED_TARGETS = Symbol("accepted SSH targets");
const USER_PROMPT = Symbol("submitted prompt without generated context");
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const targetHash = targets => digest(targets.map(({ connected, ...target }) => target));
const invalid = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function requestKey(input, text) {
  const { explicit, inline } = sshReferences(input.sshHostIds, text);
  const mode = input.collaborationMode ?? null;
  if (mode != null && !["plan", "default"].includes(mode)) throw invalid(400, "无效的协作模式");
  return explicit.length || inline.length || mode ? digest([explicit, inline, mode]) : null;
}

function checkRetry(previous, input, text) {
  if ((previous || null) !== requestKey(input, text)) throw invalid(409, "请求编号已用于不同的主机或协作模式");
}

function freezeTargets(catalog, ids, text) {
  if (!catalog) return null;
  const { explicit, inline } = sshReferences(ids, text);
  if (!explicit.length && !inline.length) return null;
  const selected = matchHostRefs(catalog, [...explicit, ...inline], { explicitCount: explicit.length });
  return targetHash(validateSshTargets(selected));
}

async function resolveAcceptedTargets(workspace, ids, text, expected) {
  const targets = await resolveSshTargets(workspace, ids, text);
  if (expected && targetHash(targets) !== expected) {
    throw Object.assign(invalid(409, "已选 SSH 主机资料发生变化，请重新选择后发送"), { code: "SSH_TARGET_CHANGED" });
  }
  return targets;
}

// Picking an inline completion also attaches a chip. A chip mentioned in
// a split draft belongs only to the sections naming it. Toolbar-only chips
// are shared by all recipients.
function splitHostIds(catalog, ids, sections) {
  const selected = normalizeSshHostIds(ids);
  if (!selected.length) return null;
  const tokens = new Map([...sections].map(([id, text]) => [id, parseSshSlashTokens(text)]));
  if (![...tokens.values()].some(list => list.length)) return null;
  if (!catalog) throw invalid(409, "请先核对分段消息中的 SSH 主机");
  const result = new Map([...tokens.keys()].map(id => [id, []]));
  for (const ref of selected) {
    validateSshTargets(matchHostRefs(catalog, [ref]));
    const owners = new Set();
    for (const [id, list] of tokens) {
      if (list.some(token => {
        const match = matchHostRefs(catalog, [ref, token], { explicitCount: 1 });
        return !match.ambiguous && !match.unresolved.length && match.resolved.length === 1;
      })) owners.add(id);
    }
    for (const [id, refs] of result) if (!owners.size || owners.has(id)) refs.push(ref);
  }
  return result;
}

module.exports = { SSH_CATALOG, ACCEPTED_TARGETS, USER_PROMPT, requestKey, checkRetry, freezeTargets, resolveAcceptedTargets, splitHostIds };
