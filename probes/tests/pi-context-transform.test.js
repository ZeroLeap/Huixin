"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const {compactOldToolResults} = require("../lib/pi-context-transform");
test("request transform preserves recent three user turns, system bytes and non-retrievable results", () => {
  const system = {role: "system", content: "stable prompt", toolsAdded: [{name: "stable"}]};
  const result = (id, toolName = "mh_read_file", extra = {}) => ({role: "toolResult", toolCallId: id, toolName, content: [{type: "text", text: "long tool output ".repeat(100)}], ...extra});
  const messages = [system, {role: "user"}, {role: "assistant", content: [{type: "toolCall", id: "old", arguments: {path: "source.txt"}}]},
    result("old"), result("command", "mh_run_command", {details: {outputPath: "tool-output/output.log"}}), result("unknown", "mh_run_command"),
    result("error", "mh_read_file", {isError: true}), {role: "user"}, result("recent"), {role: "user"}, {role: "user"}];
  const before = structuredClone(messages), next = compactOldToolResults(messages, () => 500);
  assert.deepEqual(messages, before); assert.equal(next[0], system);
  assert.match(next[3].content[0].text, /source.txt.*500 tokens/);
  assert.match(next[4].content[0].text, /tool-output\/output.log/);
  for (const index of [5, 6, 8]) assert.equal(next[index], messages[index]);
  assert.equal(next[3].toolCallId, "old"); assert.equal(next[3].toolName, "mh_read_file");
});
