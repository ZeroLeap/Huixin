"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../v05/js/view-integrations.js"), "utf8");

function dialogFixture() {
  const events = [], requests = [];
  const nodes = new Map();
  function field(key) {
    if (!nodes.has(key)) nodes.set(key, { value: "", textContent: "", children: [], focus() {}, append(node) { this.children.push(node); }, replaceChildren() { this.children = []; } });
    return nodes.get(key);
  }
  const dialog = { isConnected: true, querySelector: selector => field(selector.slice(8, -1)) };
  field("kind").value = "skills";
  const items = [{ name: "saved", kind: "skills", content: "Existing", revision: "rev" }];
  const MH = { actions: {}, views: {}, model: { projects: [] }, esc: String, modal: o => o.onMount(dialog),
    emit: name => events.push(name), api: {
      get: async url => { requests.push(url); return url.includes("name=") ? { item: items[0] } : { root: "fixture", items }; },
      post: async (url, body) => { requests.push({ url, body }); if (body.expectedRevision) throw new Error("资源版本已变化"); return {}; }
    } };
  vm.runInNewContext(source, { window: { MH }, document: { createElement: () => ({}) }, URLSearchParams });
  MH.actions["ig-resources"]();
  return { MH, field, requests, events };
}

test("saving a new project skill writes a standard SKILL.md and refreshes discovery", async () => {
  const { field, requests, events } = dialogFixture();
  field("scope").value = "p-1";
  await field("scope").onchange();
  field("add").onclick();
  field("name").value = "audit";
  field("content").value = "Audit release notes\nCheck each item.";
  await field("save").onclick();
  const write = requests.find(v => typeof v === "object");
  assert.equal(write.url, "/api/mh-resources");
  assert.equal(write.body.projectId, "p-1");
  assert.equal(write.body.scope, "project");
  assert.equal(write.body.expectedRevision, null);
  assert.match(write.body.content, /^---\nname: audit\ndescription: "Audit release notes"\n---\n/);
  assert.ok(events.includes("resourceFilesChanged"));
});

test("revision conflicts preserve the edited text and original scope", async () => {
  const { field, requests } = dialogFixture();
  await field("scope").onchange();
  await field("list").children[0].onclick();
  assert.equal(field("scope").disabled, true);
  assert.equal(field("name").readOnly, true);
  field("content").value = "My changes";
  await field("save").onclick();
  assert.equal(field("content").value, "My changes");
  assert.equal(field("editor").hidden, false);
  assert.match(field("status").textContent, /版本已变化/);
  assert.equal(requests.find(v => typeof v === "object").body.expectedRevision, "rev");
});
