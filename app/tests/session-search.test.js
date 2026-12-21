"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createAppServer } = require("../lib/http");
const { searchSessions } = require("../lib/session-search");

const row = (id, text, props) => ({ id, text, role: "user", ...props });
const session = (id, messages, props) => ({
  id, messages, project: "/demo", projectId: "p1", engine: "codex", rev: 1,
  title: "演示 " + id, updatedAt: "2026-12-01T00:00:00Z", ...props,
});
function fixture(...sessions) {
  const state = {
    sessions: Object.fromEntries(sessions.map(s => [s.id, s])),
    order: sessions.map(s => s.id),
  };
  return { _backendServices: true, store: { state } };
}
const search = (relay, q, options) => searchSessions(relay, new URLSearchParams({ q, ...options }));

async function serve(t, relay) {
  const server = createAppServer({ relay, port: 0, publicDir: __dirname, noModelCalls: true });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = "http://127.0.0.1:" + server.address().port + "/api/sessions/";
  return (query, opts) => fetch(base + "search?" + new URLSearchParams(query), opts);
}

test("HTTP search takes precedence over /:id and returns matching archived and recent messages in order", async t => {
  const older = session("archived", [row("m0", "旧的答案")], { archived: true, engine: "claude", project: "/prev", projectId: null });
  const newer = session("live", [row("m1", "答案一"), row("m2", "答案二", { nativeHistoryId: "import" }),
    row("m3", "答案三", { role: "agent" })], { updatedAt: "2026-12-02T00:00:00Z" });
  const relay = fixture(older, newer);
  relay.store.state.projects = { p0: { id: "p0", path: "/prev" } };
  const get = await serve(t, relay);
  const response = await get({ q: " 答案 ", limit: 3 });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.equal(result.query, "答案");
  assert.equal(result.total, 4);
  assert.deepEqual(result.hits.map(hit => hit.messageId), ["m3", "m2", "m1"]);
  assert.deepEqual(result.hits[0], { sessionId: "live", title: "演示 live", engine: "codex", project: "/demo",
    updatedAt: newer.updatedAt, messageId: "m3", role: "agent", snippet: "答案三", matchRanges: [[0, 2]] });
  for (const project of ["/prev", "p0"]) {
    const filtered = await (await get({ q: "答案", project, engine: "Claude" })).json();
    assert.equal(filtered.total, 1);
    assert.equal(filtered.hits[0].sessionId, "archived");
  }
  assert.equal((await search(relay, "答案", { project: "/prev", engine: "codex" })).total, 0);
});

test("literal case-insensitive matching uses normalized UTF-16 offsets, not lowercased string indices or regex syntax", async () => {
  const q = "查 [a-z]+.*?";
  const text = "赵".repeat(45) + "😀".repeat(35) + "İ查 \n\t [A-Z]+.*?。查   [a-z]+.*?" + "🎈".repeat(90);
  const result = await search(fixture(session("s", [row("u", text)])), q);
  const { snippet, matchRanges } = result.hits[0];
  assert.ok(snippet.startsWith("…") && snippet.endsWith("…") && snippet.isWellFormed());
  assert.equal(snippet, snippet.replace(/\s+/g, " ").trim());
  assert.deepEqual(matchRanges.map(([a, b]) => snippet.slice(a, b)), ["查 [A-Z]+.*?", q]);
  assert.equal((await search(fixture(session("s", [row("u", "普通文本")])), ".*")).total, 0);
});

test("search restricts projection to visible dialog text and checked imported history", async () => {
  const blocked = () => { throw Object.assign(new Error("unavailable"), { statusCode: 409 }); };
  const text = "example";
  const parent = session("parent", [
    { ...row("user", "example password=FAKE_VALUE"), get tools() { throw Error("private tool read"); } },
    row("agent", "ok", { execution: { items: [{ output: text }] }, attachments: [{ name: text }] }),
    row("hidden", text, { hidden: true }), row("system", text, { role: "system" }),
    row("native", text, { nativeHistoryId: "locked-source" }),
  ], { draft: text, nativeId: "PRIVATE_NATIVE", title: "example token=FAKE_VALUE" });
  const relay = fixture(parent, ...[
    { parentSessionId: "parent" }, { hidden: true }, { trashedAt: "then" }, { purgedAt: "then" },
    { deletedAt: "then" }, { id: "locked" },
  ].map((props, i) => session("s" + i, [row("private", text)], props)));
  relay.assertSessionContentAvailable = id => { if (id === "locked") blocked(); };
  relay.assertNativeSourceAvailable = id => { if (id === "locked-source") blocked(); };
  const result = await search(relay, text);
  assert.equal(result.total, 1);
  assert.equal(result.hits[0].messageId, "user");
  assert.doesNotMatch(JSON.stringify(result), /FAKE_VALUE|PRIVATE_NATIVE|locked-source/);
  assert.equal((await search(relay, "FAKE_VALUE")).total, 0);
});

test("an explicit final reply takes precedence, including an intentionally empty reply", async () => {
  const relay = fixture(session("s", [
    row("a", "commentary", { role: "agent", finalText: "Final answer" }),
    row("b", "commentary", { role: "agent", finalText: "" }),
    row("c", "old answer", { role: "agent" }),
  ]));
  assert.deepEqual((await search(relay, "answer")).hits.map(h => h.messageId), ["c", "a"]);
  assert.equal((await search(relay, "commentary")).total, 0);
});

test("search bounds both default result size and pathological URL redaction while preserving IPv6 text", async () => {
  const messages = Array.from({ length: 28 }, (_, i) => row("m" + i, "sample"));
  messages.push(row("special", "https://host" + ":".repeat(1000) + "MASKED sample http://[::1]:8080"));
  const result = await search(fixture(session("s", messages)), "sample");
  assert.equal(result.total, 29);
  assert.equal(result.hits.length, 20);
  assert.match(result.hits[0].snippet, /REDACTED.*sample http:\/\/\[::1\]:8080/);
  assert.doesNotMatch(result.hits[0].snippet, /MASKED/);
});

test("HTTP search rejects cross-site and malformed requests before reading a body", async t => {
  const relay = fixture(session("s", []));
  let reads = 0;
  relay.store.readSessionMessages = async () => { reads++; return []; };
  const get = await serve(t, relay);
  for (const params of ["", "q=+", "q=a&q=b", "q=a&limit=0", "q=a&limit=101", "q=a&limit=1.5",
    "q=a&includeChildren=1", "q=a&engine=*", "q=a%00b", "q=" + "a".repeat(129)]) {
    assert.equal((await get(params)).status, 400, params);
  }
  assert.equal((await get({ q: "demo" }, { headers: { origin: "http://localhost:9999" } })).status, 403);
  assert.equal(reads, 0);
});

test("oversized cold files and messages never prevent later small matches, or hydrate the session getter", async () => {
  const big = session("large", []), small = session("small", []);
  const relay = fixture(big, small);
  for (const s of [big, small]) Object.defineProperty(s, "messages", { get() { throw Error("hydrated"); } });
  const reads = [];
  relay.store.sessionBodySize = s => s === big ? 64 * 1024 * 1024 : 123;
  relay.store.readSessionMessages = async s => {
    reads.push(s.id);
    return [row("ok", "matched"), row("too-long", "matched" + "x".repeat(2 * 1024 * 1024))];
  };
  const result = await search(relay, "matched");
  assert.equal(result.truncated, true);
  assert.equal(result.total, 1);
  assert.equal(result.hits[0].messageId, "ok");
  assert.deepEqual(reads, ["small"]);
});

test("unreadable bodies are explicit partial results or a safe 503, never exposed path strings", async t => {
  const relay = fixture(session("missing", []), session("ok", [row("ok", "test")]));
  relay.store.readSessionMessages = async s => {
    if (s.id === "missing") throw Error("PRIVATE_FS_PATH");
    return s.messages;
  };
  const get = await serve(t, relay);
  const result = await (await get({ q: "test" })).json();
  assert.equal(result.truncated, true);
  assert.equal(result.unavailableCount, 1);
  assert.equal(result.total, 1);
  relay.store.state.order = ["missing"];
  const failed = await get({ q: "test" });
  assert.equal(failed.status, 503);
  assert.doesNotMatch(await failed.text(), /PRIVATE_FS_PATH/);
});

test("a concurrent delete or native lock removes already matched snippets and counts before returning", async () => {
  const relay = fixture(session("first", [row("u", "needle")]),
    session("second", [row("n", "needle", { nativeHistoryId: "source" })]), session("last", []));
  relay.store.readSessionMessages = async s => {
    if (s.id === "last") {
      delete relay.store.state.sessions.first;
      relay.assertNativeSourceAvailable = () => { throw Object.assign(Error("locked"), { statusCode: 409 }); };
    }
    return s.messages;
  };
  const result = await search(relay, "needle");
  assert.deepEqual(result.hits, []);
  assert.equal(result.total, 0);
  assert.equal(result.truncated, true);
});

test("disconnect aborts the cold read and stops the scan", { timeout: 5000 }, async t => {
  const relay = fixture(session("first", []), session("last", []));
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  const reads = [];
  relay.store.readSessionMessages = (s, { signal }) => new Promise((resolve, reject) => {
    reads.push(s.id);
    signal.addEventListener("abort", () => { stopped.resolve(); reject(signal.reason); }, { once: true });
    started.resolve();
  });
  const get = await serve(t, relay);
  const controller = new AbortController();
  const pending = get({ q: "test" }, { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await stopped.promise;
  assert.deepEqual(reads, ["first"]);
});
