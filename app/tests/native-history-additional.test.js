"use strict";
// Synthetic source rows; tests pure production reducers and offset extraction.
// No SDK, CLI, credentials, real user data or provider requests.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parsePiMetadata, parseKimi2Metadata, createAdditionalReducer, extractAdditional } = require("../lib/native-history-additional");
const path = require("node:path");
const fs = require("node:fs/promises"), os = require("node:os"), crypto = require("node:crypto");

function stack() {
  const rows = [];
  return { rows, get count() { return rows.length; }, async push(row) { rows.push(row); }, async get(i) { return rows[i]; },
    async replaceTail(row) { rows[rows.length - 1] = row; }, async truncate(n) { rows.length = n; } };
}
async function projectRows(rows, context) {
  const source = Buffer.from(rows.map(JSON.stringify).join("\n") + "\n"), messages = stack(), turns = stack(), nodeMap = new Map(), locations = [], partial = [];
  let offset = 0, latest;
  for (const [i, row] of rows.entries()) { const length = Buffer.byteLength(JSON.stringify(row)); locations.push({ start: offset, end: offset + length, line: i + 1 }); offset += length + 1; }
  const readRows = async (range, consume) => {
    for (const location of locations.filter(p => p.start >= range.start && p.end <= range.end)) await consume(JSON.parse(source.subarray(location.start, location.end)), location);
  };
  const nodes = {
    async put(id, parent, value) { if (nodeMap.has(id)) throw Error("duplicate-index-node"); nodeMap.set(id, { ...value, parent }); latest = id; },
    async *chain({ leafId }) { const out = [], seen = new Set(); let id = leafId; while (id) { if (seen.has(id)) throw Error("index-cycle"); seen.add(id); const value = nodeMap.get(id); if (!value) throw Error("missing-index-parent"); out.push(value); id = value.parent; } for (const value of out.reverse()) yield value; },
    async selectLatestBranch(out) { for await (const value of this.chain({ leafId: latest })) if (value.visible) await out.push(value); },
  };
  const reducer = createAdditionalReducer(context, { messages, turns, nodes, readRows, markPartial: reason => partial.push(reason) });
  for (const [i, row] of rows.entries()) await reducer.consume(row, locations[i]);
  await reducer.finish();
  const rendered = [];
  for (const descriptor of messages.rows) {
    let text = "";
    await readRows(descriptor, row => { const extracted = extractAdditional(row, context, descriptor); if (extracted) text += extracted.text; });
    rendered.push({ role: descriptor.role, text });
  }
  return { rendered, partial, descriptors: messages.rows, nodes: [...nodeMap.values()], source };
}
const cwd = path.resolve("synthetic-additional-project"), piHeader = { type: "session", version: 3, id: "pi-one", cwd, timestamp: "2026-10-26T00:00:00.000Z" };
const piMessage = (id, parentId, role, text) => ({ type: "message", id, parentId, timestamp: "2026-10-26T00:00:01.000Z", message: { role, content: [{ type: "text", text }] } });
const kimiMeta = { type: "metadata", protocol_version: "1.5", created_at: 1792972800000 };
const kimiUser = text => ({ type: "context.append_message", time: 1792972801000, message: { role: "user", content: [{ type: "text", text }], origin: { kind: "user" } } });
const loop = event => ({ type: "context.append_loop_event", time: 1792972802000, event });
const step = (uuid, text) => [loop({ type: "step.begin", uuid }), loop({ type: "content.part", stepUuid: uuid, part: { type: "text", text } }), loop({ type: "step.end", uuid })];

test("Pi follows the latest parentId branch and indexes no message text", async () => {
  const out = await projectRows([piHeader, piMessage("q", null, "user", "实际问题"), piMessage("old", "q", "assistant", "ABANDONED-BODY"), piMessage("new", "q", "assistant", "current answer"),
    { type: "session_info", id: "name", parentId: "new", name: "Native title" }], { engine: "pi", format: "pi", nativeId: "pi-one", project: cwd });
  assert.deepEqual(out.rendered, [{ role: "user", text: "实际问题" }, { role: "agent", text: "current answer" }]);
  assert.deepEqual(out.partial, []); assert.equal(JSON.stringify(out.nodes).includes("ABANDONED-BODY"), false); assert.equal(JSON.stringify(out.descriptors).includes("current answer"), false);
});
test("Pi metadata uses header cwd and native name, and identity substitution is rejected", async () => {
  assert.deepEqual(parsePiMetadata([piHeader, { type: "session_info", name: "Stored title" }]), { nativeId: "pi-one", project: cwd, createdAt: piHeader.timestamp, title: "Stored title", titleSource: "native-summary", model: null, format: "pi" });
  await assert.rejects(projectRows([piHeader], { engine: "pi", nativeId: "different", project: cwd }), error => error.statusCode === 409);
});
test("Pi only exposes text messages; non-text tools, custom state and hidden system text stay out", async () => {
  const rows = [piHeader, piMessage("q", null, "user", "Question"), piMessage("s", "q", "system", "SYSTEM-SECRET"),
    { type: "message", id: "a", parentId: "s", message: { role: "assistant", content: [{ type: "thinking", thinking: "PRIVATE-THOUGHT" }, { type: "text", text: "Answer" }] } }];
  const out = await projectRows(rows, { engine: "pi", nativeId: "pi-one", project: cwd }); assert.deepEqual(out.rendered.map(x => x.text), ["Question", "Answer"]);
});
test("Kimi2 metadata reads only explicit stored cwd and real timestamps, never decodes a workspace hash", () => {
  const out = parseKimi2Metadata({ title: "Native name", createdAt: 1792972800000, updatedAt: "2026-10-26T00:00:01.000Z", custom: { cwd } }, "k-one");
  assert.equal(out.project, cwd); assert.equal(out.title, "Native name"); assert.equal(out.createdAt, "2026-10-26T00:00:00.000Z");
  assert.equal(parseKimi2Metadata({ title: "Unknown cwd" }, "k-two").project, null);
  assert.equal(parseKimi2Metadata({ cwd: 123, workDir: cwd }, "k-three").project, cwd);
});
test("Kimi2 reads assistant loop parts directly from indexed source offsets without copying their body", async () => {
  const out = await projectRows([kimiMeta, kimiUser("question"), loop({ type: "step.begin", uuid: "s" }), loop({ type: "content.part", stepUuid: "s", part: { type: "text", text: "Hello " } }),
    loop({ type: "tool.call", stepUuid: "s", toolCallId: "tool", name: "Read", args: { path: "not-opened" } }), loop({ type: "content.part", stepUuid: "s", part: { type: "text", text: "world" } }), loop({ type: "step.end", uuid: "s" })], { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(out.rendered, [{ role: "user", text: "question" }, { role: "agent", text: "Hello world" }]); assert.deepEqual(out.partial, []);
  assert.equal(JSON.stringify(out.descriptors).includes("Hello"), false); assert.equal(JSON.stringify(out.nodes).includes("question"), false);
});
test("Kimi2 undo removes exactly the latest user turns and clear cannot replay removed rows", async () => {
  const out = await projectRows([kimiMeta, kimiUser("keep"), ...step("s1", "answer keep"), kimiUser("remove"), ...step("s2", "answer remove"), { type: "context.undo", count: 1 }, kimiUser("new"), ...step("s3", "new answer")], { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(out.rendered.map(x => x.text), ["keep", "answer keep", "new", "new answer"]); assert.deepEqual(out.partial, []);
  const cleared = await projectRows([kimiMeta, kimiUser("OLD"), ...step("s1", "OLD ANSWER"), { type: "context.clear" }, kimiUser("after clear")], { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(cleared.rendered, [{ role: "user", text: "after clear" }]);
});
test("Kimi2 agent.switched selects its referenced earlier branch and does not leak abandoned turns", async () => {
  const rows = [kimiMeta, kimiUser("keep"), ...step("s1", "keep answer"), kimiUser("obsolete"), ...step("s2", "OBSOLETE ANSWER"),
    { type: "agent.switched", branch: "replacement", base: { branch: "main", line: 5 } }, kimiUser("replacement"), ...step("s3", "replacement answer")];
  const out = await projectRows(rows, { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(out.rendered.map(x => x.text), ["keep", "keep answer", "replacement", "replacement answer"]); assert.deepEqual(out.partial, []);
});
test("Kimi2 parallel step ranges cannot absorb each other's output or a user message", async () => {
  const out = await projectRows([kimiMeta, kimiUser("q"), loop({ type: "step.begin", uuid: "a" }), loop({ type: "step.begin", uuid: "b" }),
    loop({ type: "content.part", stepUuid: "a", part: { type: "text", text: "A1" } }), loop({ type: "content.part", stepUuid: "b", part: { type: "text", text: "B1" } }),
    loop({ type: "content.part", stepUuid: "a", part: { type: "text", text: "A2" } })], { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(out.rendered.map(x => x.text), ["q", "A1", "B1", "A2"]);
});
test("Kimi2 partial context operations are explicit and never fabricate text, timestamps or models", async () => {
  const out = await projectRows([kimiMeta, kimiUser("q"), ...step("s", "answer"), { type: "context.apply_compaction", contextSummary: "not fabricated as an assistant" }], { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.ok(out.partial.includes("kimi2_compaction_context")); assert.deepEqual(out.rendered.map(x => x.text), ["q", "answer"]);
  assert.equal(extractAdditional({ type: "profile.bind", systemPrompt: "HIDDEN" }, { engine: "kimi", format: "kimi2" }), null);
});
test("unrepresentable timestamps remain unknown instead of aborting an otherwise readable history", () => {
  assert.equal(parseKimi2Metadata({ title: "Native", createdAt: 1e100, updatedAt: -1e100 }, "k").createdAt, null);
  assert.equal(parseKimi2Metadata({ title: "Native", createdAt: 1e100, updatedAt: -1e100 }, "k").updatedAt, null);
});
test("Kimi2 can return to a valid earlier branch and paired undo is not applied twice", async () => {
  const rows = [kimiMeta, kimiUser("main question"), ...step("main", "main answer"), kimiUser("removed"), ...step("removed", "removed answer"),
    { type: "context.undo", count: 1 }, { type: "agent.switched", branch: "one", base: { branch: "main", line: 5 }, legacyUndoLine: 10 }, kimiUser("one question"), ...step("one", "one answer"),
    { type: "agent.switched", branch: "two", base: { branch: "main", line: 5 } }, kimiUser("two question"), ...step("two", "two answer")];
  const out = await projectRows(rows, { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(out.rendered.map(x => x.text), ["main question", "main answer", "two question", "two answer"]); assert.deepEqual(out.partial, []);
});

async function pagedSource(t, rows, context) {
  const { createNativeHistoryPager } = require("../lib/native-history-pages");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-additional-pager-")), file = path.join(dir, "native.jsonl"), indexDir = path.join(dir, "indexes");
  const bytes = Buffer.from(rows.map(JSON.stringify).join("\n") + "\n"); await fs.writeFile(file, bytes); await fs.mkdir(indexDir);
  const revision = crypto.createHash("sha256").update(bytes).digest("hex");
  const bound = { ...context, id: "nh_synthetic", size: bytes.length, sourceRevision: revision, public: { id: "nh_synthetic", engine: context.engine, nativeId: context.nativeId } };
  const pager = createNativeHistoryPager({ pageIndexDir: indexDir, pageTextChars: 1024,
    resolve: async () => bound, open: () => fs.open(file, "r"), check: async () => { assert.deepEqual(await fs.readFile(file), bytes); } });
  t.after(async () => { await pager.close(); assert.deepEqual(await fs.readdir(indexDir), []); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-additional-pager-/); await fs.rm(dir, { recursive: true, force: true }); });
  const byMessage = new Map(); let cursor = null, pages = 0, coverage;
  do {
    const page = await pager.readPage(bound.id, { limit: 2, ...(cursor ? { cursor } : {}) }); coverage = page.coverage; pages++;
    for (const message of page.messages) {
      if (!byMessage.has(message.id)) byMessage.set(message.id, { role: message.role, ordinal: message.ordinal, parts: new Map() });
      byMessage.get(message.id).parts.set(message.segment.start, message.text);
    }
    cursor = page.nextCursor; assert.ok(pages < 100, "paging must make progress");
  } while (cursor);
  const indexes = await fs.readdir(indexDir), contents = [];
  for (const name of indexes) for (const child of await fs.readdir(path.join(indexDir, name))) contents.push(await fs.readFile(path.join(indexDir, name, child)));
  return { messages: [...byMessage.values()].sort((a, b) => a.ordinal - b.ordinal).map(message => ({ role: message.role, text: [...message.parts].sort((a, b) => a[0] - b[0]).map(x => x[1]).join("") })), coverage, pages, indexes: Buffer.concat(contents) };
}
test("actual disk offset pager reads all Pi pages and an invisible branch leaf without copying the transcript", async t => {
  const long = "PI-ONLY-NATIVE-BODY-" + "原文🧭".repeat(600);
  const out = await pagedSource(t, [piHeader, piMessage("q", null, "user", "question"), piMessage("old", "q", "assistant", "ABANDONED"), piMessage("new", "q", "assistant", long),
    { type: "session_info", id: "last", parentId: "q", name: "Select question branch" }, piMessage("live", "last", "assistant", "survives")], { engine: "pi", format: "pi", nativeId: "pi-one", project: cwd });
  assert.deepEqual(out.messages, [{ role: "user", text: "question" }, { role: "agent", text: "survives" }]); assert.equal(out.coverage.history, "complete");
  assert.equal(out.indexes.includes(Buffer.from("PI-ONLY-NATIVE-BODY")), false);
  const large = await pagedSource(t, [piHeader, piMessage("q", null, "user", "question"), piMessage("a", "q", "assistant", long)], { engine: "pi", format: "pi", nativeId: "pi-one", project: cwd });
  assert.deepEqual(large.messages, [{ role: "user", text: "question" }, { role: "agent", text: long }]); assert.ok(large.pages > 2); assert.equal(large.coverage.history, "complete");
});
test("actual Kimi2 disk pager selects a physical-line branch and preserves full multi-page Unicode loop output", async t => {
  const long = "KIMI-ONLY-NATIVE-BODY-" + "原文🧭".repeat(800);
  const rows = [kimiMeta, kimiUser("keep"), ...step("keep", "keep answer"), kimiUser("obsolete"), ...step("obsolete", "OBSOLETE"),
    { type: "context.undo", count: 1 }, { type: "agent.switched", branch: "new", base: { branch: "main", line: 5 }, legacyUndoLine: 10 }, kimiUser("new question"), ...step("new", long)];
  const out = await pagedSource(t, rows, { engine: "kimi", format: "kimi2", nativeId: "k" });
  assert.deepEqual(out.messages.map(message => message.text), ["keep", "keep answer", "new question", long]); assert.ok(out.pages > 2); assert.equal(out.coverage.history, "complete");
  assert.equal(out.indexes.includes(Buffer.from("KIMI-ONLY-NATIVE-BODY")), false); assert.equal(out.indexes.includes(Buffer.from("OBSOLETE")), false);
});
