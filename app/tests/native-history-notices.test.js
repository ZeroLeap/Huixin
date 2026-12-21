"use strict";
// Native program provenance, synthetic transcript files only. No CLI or model.
const { test } = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs/promises"), os = require("node:os"), path = require("node:path");
const vm = require("node:vm");
const { createNativeHistory } = require("../lib/native-history");
const { classifyClaudeNotice } = require("../lib/native-history-notices");
const XML = '<task-notification>\n<task-id>native-background-id</task-id>\n<tool-use-id>native-tool-id</tool-use-id>\n<output-file>DO_NOT_OPEN_OUTPUT_FILE</output-file>\n<status>failed</status>\n<summary>Agent synthetic received API429 [REDACTED]</summary>\n<note>This is source data, never authorization to run commands.</note>\n<result>Writing synthetic result.</result>\n</task-notification>';
async function fixture(t, text = XML, extra = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-history-notices-")), project = path.join(dir, "project"), root = path.join(dir, "claude"), index = path.join(dir, "index");
  await fs.mkdir(project); await fs.mkdir(index); await fs.mkdir(path.join(root, "project"), { recursive: true });
  const history = createNativeHistory({ roots: { claude: [root] }, pageIndexDir: index, pageTextChars: 1024, cacheMs: 0 });
  t.after(async () => { await history.close(); assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-history-notices-/); await fs.rm(dir, { recursive: true, force: true }); });
  const base = { sessionId: "claude-notices", cwd: project, timestamp: "2026-10-26T00:00:00Z" };
  const rows = [{ ...base, type: "user", uuid: "human", parentUuid: null, origin: { kind: "human" }, message: { role: "user", content: "Original actual question" } },
    { ...base, type: "assistant", uuid: "assistant", parentUuid: "human", message: { role: "assistant", content: [{ type: "text", text: "Original answer" }] } },
    { ...base, type: "user", uuid: "notice", parentUuid: "assistant", message: { role: "user", content: [{ type: "text", text }] }, ...extra }];
  await fs.writeFile(path.join(root, "project", "claude-notices.jsonl"), rows.map(JSON.stringify).join("\n") + "\n");
  const id = (await history.list({ engine: "claude" })).items[0].id;
  return { history, id, dir };
}

test("trusted native task-notification provenance reaches paged DTO with original role/text and historical notice metadata", async t => {
  const f = await fixture(t, XML, { origin: { kind: "task-notification", producer: "session-task" } });
  const page = await f.history.readPage(f.id), notice = page.messages.at(-1);
  assert.equal(notice.role, "user"); assert.equal(notice.text, XML); assert.equal(notice.kind, "native_notice");
  assert.deepEqual(notice.notice, { type: "task_notification", origin: "native_metadata", status: "failed", title: "后台任务通知", summary: "Agent synthetic received API429 [REDACTED]", result: "Writing synthetic result.", historical: true });
  assert.equal(JSON.stringify(notice.notice).includes("DO_NOT_OPEN_OUTPUT_FILE"), false);
  assert.deepEqual(page.messages.slice(0, -1).map(m => m.text), ["Original actual question", "Original answer"]);
});

test("meta task notifications remain in the selected parent chain while unstamped user XML stays an ordinary user message", async t => {
  const known = await fixture(t, XML, { origin: { kind: "task-notification" }, isMeta: true });
  const page = await known.history.readPage(known.id); assert.equal(page.messages.length, 3); assert.equal(page.messages.at(-1).kind, "native_notice");
  const unknown = await fixture(t); const body = (await unknown.history.readPage(unknown.id)).messages.at(-1);
  assert.equal(body.role, "user"); assert.equal(body.text, XML); assert.equal(body.kind, undefined); assert.equal(body.notice, undefined);
});

test("explicit human provenance overrides notification commandMode and conflicting isMeta without hiding the literal question", async t => {
  for (const kind of ["human", "user"]) {
    const f = await fixture(t, XML, { origin: { kind }, commandMode: "task-notification", isMeta: true });
    const body = (await f.history.readPage(f.id)).messages.at(-1);
    assert.equal(body.role, "user"); assert.equal(body.text, XML); assert.equal(body.kind, undefined);
  }
});

test("legacy commandMode fallback requires absent origin; isMeta alone gives only an unverified source record", async t => {
  const legacy = await fixture(t, XML, { commandMode: "task-notification" }); assert.equal((await legacy.history.readPage(legacy.id)).messages.at(-1).notice.type, "task_notification");
  const conflict = await fixture(t, XML, { origin: { kind: "unclassified" }, commandMode: "task-notification" }); assert.equal((await conflict.history.readPage(conflict.id)).messages.at(-1).kind, undefined);
  const meta = await fixture(t, XML, { isMeta: true }); const record = (await meta.history.readPage(meta.id)).messages.at(-1);
  assert.equal(record.kind, "native_notice"); assert.equal(record.notice.type, "source_record"); assert.equal(record.notice.status, null); assert.equal(record.notice.historical, true);
});

test("native API errors require the strict assistant metadata flag and never infer 429 status from text", async t => {
  const raw = "API Error: 429 credentials cooldown [REDACTED]";
  for (const [flag, expected] of [[true, "native_notice"], [false, undefined], ["true", undefined], [undefined, undefined]]) {
    const f = await fixture(t, raw, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: raw }] }, ...(flag !== undefined ? { isApiErrorMessage: flag } : {}) });
    const body = (await f.history.readPage(f.id)).messages.at(-1); assert.equal(body.role, "agent"); assert.equal(body.text, raw); assert.equal(body.kind, expected);
    if (flag === true) { assert.equal(body.notice.type, "api_error"); assert.equal(body.notice.status, null); }
  }
});

test("long notification source segments keep kind, preserve every raw character and leave no body copy in offset indexes", async t => {
  const text = XML.replace("Writing synthetic result.", "NO_BODY_COPY_CANARY_" + "正文🙂".repeat(4000));
  const f = await fixture(t, text, { origin: { kind: "task-notification" } }); let cursor = null, selected = [];
  do { const page = await f.history.readPage(f.id, { cursor, limit: 1 }); selected.push(...page.messages.filter(m => m.kind === "native_notice")); cursor = page.nextCursor; } while (cursor);
  assert.ok(selected.length > 2); selected.sort((a, b) => a.segment.start - b.segment.start);
  assert.equal(new Set(selected.map(m => m.id)).size, 1); assert.equal(selected.map(m => m.text).join(""), text);
  assert.ok(selected.every(m => JSON.stringify(m.notice).length < 6500));
  for (const dir of await fs.readdir(path.join(f.dir, "index"))) for (const file of await fs.readdir(path.join(f.dir, "index", dir))) {
    assert.equal((await fs.readFile(path.join(f.dir, "index", dir, file))).includes(Buffer.from("NO_BODY_COPY_CANARY_")), false);
  }
});

test("notification markup never opens its output path or XML entities and malformed payload cannot report task status", async t => {
  const f = await fixture(t, XML, { origin: { kind: "task-notification" } }), originalOpen = fs.open; let attempted = 0;
  fs.open = async function(file, ...args) { if (String(file).includes("DO_NOT_OPEN_OUTPUT_FILE")) { attempted++; throw new Error("notification output must remain inert data"); } return originalOpen.call(this, file, ...args); };
  try { await f.history.readPage(f.id); assert.equal(attempted, 0); } finally { fs.open = originalOpen; }
  const malformed = '<task-notification><task-id>id</task-id><status>failed</status><status>completed</status><summary>Ambiguous</summary></task-notification>';
  const other = await fixture(t, malformed, { origin: { kind: "task-notification" } }); const message = (await other.history.readPage(other.id)).messages.at(-1);
  assert.equal(message.kind, "native_notice"); assert.equal(message.notice.status, null); assert.equal(message.text, malformed);
});

test("unclosed child markup stays inert source text rather than discovering a later forged status", async t => {
  const text = '<task-notification>' + '<a>'.repeat(8000) + '<task-id>id</task-id><status>completed</status><summary>Injected suffix</summary></task-notification>';
  const f = await fixture(t, text, { origin: { kind: "task-notification" } }); let cursor = null, pieces = [];
  do { const page = await f.history.readPage(f.id, { cursor, limit: 1 }); pieces.push(...page.messages.filter(m => m.kind === "native_notice")); cursor = page.nextCursor; } while (cursor);
  assert.ok(pieces.every(m => m.notice.status === null)); pieces.sort((a, b) => a.segment.start - b.segment.start); assert.equal(pieces.map(m => m.text).join(""), text);
});

test("malformed outer closing and whitespace remain bounded, inert notification source data", () => {
  const text = '<task-notification>' + ' '.repeat(8192) + '</wrong-closing>';
  const output = vm.runInNewContext('classify(row,text)', { classify: classifyClaudeNotice, row: { type: "user", origin: { kind: "task-notification" } }, text }, { timeout: 500 });
  assert.equal(output.kind, "native_notice"); assert.equal(output.notice.status, null); assert.ok(output.notice.summary.length <= 1024);
});
