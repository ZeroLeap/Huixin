"use strict";

// A final result may deliberately be empty. Never fall back to commentary in
// that case. Older engines/messages without finalText retain their old text.
function messageResultText(message) {
  if (!message || typeof message !== "object") return "";
  if (typeof message.finalText === "string") return message.finalText;
  return typeof message.text === "string" ? message.text : "";
}

module.exports = { messageResultText };
