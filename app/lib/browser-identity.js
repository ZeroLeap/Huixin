"use strict";

// Keep the persisted selection and the transport key stable for existing
// Codex threads, ACP sessions and composer drafts. Aliases are input only.
const BROWSER_NAME = "mh_browser";
const BROWSER_ALIAS = "huixin_browser";
const BROWSER_LABEL = "彗心内置浏览器";
const isBrowserName = name => name === BROWSER_NAME || name === BROWSER_ALIAS;
// A native CLI can report arbitrary server names. Its list alone cannot
// establish that this installation supplied the executable.
const nativeServerLabel = name => isBrowserName(name) ? "浏览器（原生会话）" : name;
function canonicalMcpNames(names) {
  if (!names.includes(BROWSER_ALIAS)) return names;
  return [...new Set(names.map(name => name === BROWSER_ALIAS ? BROWSER_NAME : name))];
}

module.exports = { BROWSER_NAME, BROWSER_ALIAS, BROWSER_LABEL, isBrowserName, nativeServerLabel, canonicalMcpNames };
