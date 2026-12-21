"use strict";

function validCommandArgument(value, multiline = false) {
  if (typeof value !== "string" || value.length > 4000) return false;
  // Structured Codex objectives may contain indentation, LF or CRLF. An ACP
  // slash command is a single protocol line, so it rejects all three.
  const invalid = multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029]|\r(?!\n)/ : /[\x00-\x1f\x7f\u2028\u2029]/;
  return !invalid.test(value);
}

module.exports = { validCommandArgument };
