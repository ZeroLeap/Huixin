"use strict";

const ACP_COMMAND_LIMIT = 512;
const validCommandName = name => typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,95}$/.test(name);

// Apply one bound to distinct commands across the wire, project preview and
// persisted session. An explicitly advertised Swarm workflow remains visible
// even when skills fill the directory before built-in commands arrive.
function selectAcpCommands(values) {
  const selected = [];
  if (!Array.isArray(values)) return selected;
  const seen = new Set();
  for (const value of values) {
    const name = value?.name;
    if (selected.length === ACP_COMMAND_LIMIT) {
      if (seen.has("swarm")) break;
      if (name === "swarm") {
        selected[selected.length - 1] = value;
        break;
      }
      continue;
    }
    if (!validCommandName(name) || seen.has(name)) continue;
    seen.add(name);
    selected.push(value);
  }
  return selected;
}

module.exports = { ACP_COMMAND_LIMIT, selectAcpCommands, validCommandName };
