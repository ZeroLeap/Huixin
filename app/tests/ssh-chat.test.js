"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createSshChat } = require("../lib/ssh-chat");

const hash = text => createHash("sha256").update(text).digest("hex");
const status = statusCode => error => error.statusCode === statusCode;

function fixture(overrides = {}) {
  const sessions = new Map(["one", "two"].map(id => [id, { id, messages: [] }]));
  const hosts = new Set(["first", "second"]);
  const files = new Map([["first:/a/sample.md", "# First\n"], ["first:/b/sample.md", "# Other\n"], ["second:/a/sample.md", "# Second\n"]]);
  let writes = 0, reads = 0;
  const ssh = {
    getConnection(id) {
      if (!hosts.has(id)) throw Object.assign(new Error("gone"), { statusCode: 404 });
      return { id, host: id + ".example", user: "test", port: 22, status: "connected", identity: "internal" };
    },
    async readText(id, path) {
      reads++;
      const content = files.get(id + ":" + path);
      return { path, content, truncated: false, revision: hash(content) };
    },
    async replaceText(id, path, expected, content, { assertCurrent }) {
      assertCurrent();
      if (hash(files.get(id + ":" + path)) !== expected) throw Object.assign(new Error("changed"), { statusCode: 409 });
      files.set(id + ":" + path, content);
      writes++;
      return { path, revision: hash(content) };
    },
    ...overrides,
  };
  const chat = createSshChat({ getSession: id => sessions.get(id), sshWorkspace: ssh });
  const request = (id, action, body) => chat.dispatch(action ? "POST" : "GET", "/api/sessions/" + id + "/ssh" + (action ? "/" + action : ""), body);
  const connect = async (id, connectionId, expectedBindingId = null) => (await request(id, "bind", { connectionId, expectedBindingId })).binding.id;
  const open = (id, bindingId) => request(id, "drafts/open", { bindingId, path: "/a/sample.md", instruction: "增加标题" });
  return { chat, ssh, request, connect, open, hosts, files, sessions, writes: () => writes, reads: () => reads };
}

test("explicit binding projects only display fields, requires current generation and expires on disconnect", async () => {
  const f = fixture();
  assert.deepEqual(await f.request("one"), { binding: null, drafts: [] });
  assert.equal(f.reads(), 0);
  await assert.rejects(f.connect("one", "absent"), status(404));
  const first = await f.connect("one", "first");
  assert.equal(Object.hasOwn((await f.request("one")).binding, "identity"), false);
  await assert.rejects(f.connect("one", "second"), status(409));
  const second = await f.connect("one", "second", first);
  assert.notEqual(first, second);
  await assert.rejects(f.request("one", "unbind", { bindingId: first }), status(409));
  f.hosts.delete("second");
  assert.deepEqual(await f.request("one"), { binding: null, drafts: [] });
  assert.equal((await f.request("two")).binding, null);
  await assert.rejects(f.request("missing"), status(404));
});

test("user-requested resource summary is sampled only for the bound host", async () => {
  const calls = [];
  const metrics = { sampledAt: "2026-12-02T12:30:00Z", cpu: { percent: 0 } };
  const f = fixture({ async dispatch(...args) { calls.push(args); return metrics; } });
  const bindingId = await f.connect("one", "first");
  assert.equal(calls.length, 0);
  await assert.rejects(f.request("one", "inspect", { bindingId, kind: "command" }), status(400));
  await assert.rejects(f.request("one", "inspect", { bindingId, kind: "metrics", sessionId: "second" }), status(400));
  const snapshot = await f.request("one", "inspect", { bindingId, kind: "metrics" });
  assert.deepEqual(snapshot.metrics, metrics);
  assert.deepEqual(snapshot.source, { kind: "ssh-metrics", bindingId, host: "first.example", port: 22, sampledAt: metrics.sampledAt });
  assert.match(snapshot.composeText, /"percent":0/);
  await f.connect("one", "second", bindingId);
  assert.match(snapshot.composeText, /first\.example/);
  assert.ok(snapshot.composeText.includes(metrics.sampledAt));
  assert.deepEqual(calls, [["POST", "/api/ssh/metrics", { sessionId: "first" }]]);
});

test("status response arriving after host switch is rejected instead of becoming a chat prompt", async () => {
  let release;
  const f = fixture({ dispatch() { return new Promise(resolve => { release = resolve; }); } });
  const bindingId = await f.connect("one", "first");
  const pending = f.request("one", "inspect", { bindingId, kind: "metrics" });
  await f.connect("one", "second", bindingId);
  release({ sampledAt: new Date().toISOString() });
  await assert.rejects(pending, status(409));
});

test("valid completed proposal is reviewed and only the exact confirmed file version is committed", async () => {
  const f = fixture();
  const bindingId = await f.connect("one", "first");
  const { draft, composeText } = await f.open("one", bindingId);
  assert.ok(composeText.includes(draft.id));
  const body = { bindingId, draftId: draft.id, expectedRevision: draft.revision };
  const message = { id: "m1", role: "agent", status: "streaming", text: "" };
  f.sessions.get("one").messages.push(message);
  await assert.rejects(f.request("one", "drafts/propose", { ...body, messageId: message.id }), status(409));
  message.status = "completed";
  message.text = JSON.stringify({ draftId: "wrong-draft", expectedRevision: 1, content: "changed" });
  await assert.rejects(f.request("one", "drafts/propose", { ...body, messageId: message.id }), status(409));
  message.text = JSON.stringify({ draftId: draft.id, expectedRevision: 1, content: "# Changed\n" });
  const proposed = await f.request("one", "drafts/propose", { ...body, messageId: message.id });
  assert.match(proposed.diff.diff, /\+# Changed/);
  assert.equal(f.writes(), 0);
  await assert.rejects(f.request("one", "drafts/apply", { ...body, confirmed: true }), status(409));
  const commit = { ...body, expectedRevision: proposed.draft.revision };
  await assert.rejects(f.request("one", "drafts/apply", commit), status(400));
  const other = await f.connect("two", "first");
  await assert.rejects(f.request("two", "drafts/apply", { ...commit, bindingId: other, confirmed: true }), status(404));
  await assert.rejects(f.request("one", "drafts/apply", { ...commit, path: "/b/sample.md", confirmed: true }), status(400));
  assert.deepEqual(await f.request("one", "drafts/apply", { ...commit, confirmed: true }), { applied: true, path: draft.path, revision: hash("# Changed\n") });
  assert.equal(f.files.get("first:/b/sample.md"), "# Other\n");
  assert.equal(f.files.get("second:/a/sample.md"), "# Second\n");
  assert.equal(f.writes(), 1);
  await assert.rejects(f.request("one", "drafts/apply", { ...commit, confirmed: true }), status(404));
});

test("remote revision conflicts retain a reviewable draft; closing the session clears its data", async () => {
  const f = fixture();
  const bindingId = await f.connect("one", "first");
  const { draft } = await f.open("one", bindingId);
  const base = { bindingId, draftId: draft.id };
  const { draft: updated } = await f.request("one", "drafts/propose", { ...base, expectedRevision: 1, content: "new" });
  f.files.set("first:/a/sample.md", "external");
  await assert.rejects(f.request("one", "drafts/apply", { ...base, expectedRevision: updated.revision, confirmed: true }), status(409));
  assert.equal((await f.request("one", "drafts/read", base)).content, "new");
  assert.equal(f.files.get("first:/a/sample.md"), "external");
  f.chat.closeSession("one");
  assert.deepEqual(await f.request("one"), { binding: null, drafts: [] });
});

test("rebind during download drops stale bytes; private paths never reach the transport", async () => {
  let finish;
  const f = fixture({ readText() { return new Promise(resolve => { finish = resolve; }); } });
  const bindingId = await f.connect("one", "first");
  for (const [path, code] of [["/a/.env", 403], ["/.ssh/id_rsa", 403], ["/a/../b", 400]]) {
    await assert.rejects(f.request("one", "drafts/open", { bindingId, path }), status(code));
  }
  assert.equal(finish, undefined);
  const opening = f.open("one", bindingId);
  await f.connect("one", "second", bindingId);
  finish({ path: "/a/sample.md", content: "stale", revision: hash("stale") });
  await assert.rejects(opening, status(409));
  assert.deepEqual((await f.request("one")).drafts, []);
});

test("concurrent submission, stale edits, rebind and delete cannot race an approved commit", async () => {
  let finish;
  const f = fixture({ replaceText() { return new Promise(resolve => { finish = resolve; }); } });
  const bindingId = await f.connect("one", "first");
  const { draft } = await f.open("one", bindingId);
  const base = { bindingId, draftId: draft.id };
  const { draft: updated } = await f.request("one", "drafts/propose", { ...base, expectedRevision: 1, content: "new" });
  const commit = { ...base, expectedRevision: updated.revision, confirmed: true };
  const applying = f.request("one", "drafts/apply", commit);
  await assert.rejects(f.request("one", "drafts/apply", commit), status(409));
  await assert.rejects(f.connect("one", "second", bindingId), status(409));
  assert.throws(() => f.chat.closeSession("one"), status(409));
  const closing = f.chat.close();
  await assert.rejects(f.request("one"), status(503));
  finish({ path: draft.path, revision: hash("new") });
  assert.equal((await applying).applied, true);
  await closing;
});
