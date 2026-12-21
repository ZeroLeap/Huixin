"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-native-folders-http-"));
  const sourceRoot = path.join(dir, "codex-home", "sessions"), index = path.join(dir, "codex-home", "session_index.jsonl");
  fs.mkdirSync(sourceRoot, { recursive: true });
  const project = path.join(dir, "left", "same-name"), other = path.join(dir, "right", "same-name");
  fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(other, { recursive: true });
  const source = (id, cwd, question = "Synthetic question") => {
    const file = path.join(sourceRoot, "rollout-" + id + ".jsonl");
    fs.writeFileSync(file, [{ type: "session_meta", payload: { id, cwd, timestamp: "2026-10-26T00:00:00Z" } },
      { type: "event_msg", payload: { type: "user_message", message: question } },
      { type: "event_msg", payload: { type: "agent_message", message: "Synthetic answer", phase: "final_answer" } }].map(JSON.stringify).join("\n") + "\n");
    return file;
  };
  let factories = 0, vaultReads = 0;
  const vault = createMemoryVault(); vault.get = async () => { vaultReads++; throw Error("NO_CREDENTIAL_READ"); };
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {}, close: async () => {}, scan: async () => [] };
  const relay = createRelay({ dataDir: path.join(dir, "mh"), nativeHistory: { roots: { codex: [sourceRoot] }, cacheMs: 0, home: dir },
    engineScanner: scanner, harnessScanner: scanner, modelSourceVault: vault, skillRoots: [], mcpSources: [], artifactTimer: false, schedules: { timer: false },
    createCodex: () => { factories++; throw Error("NO_ENGINE_FACTORY"); } });
  const server = createAppServer({ relay, publicDir: dir, port: 0 }); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body) => { const response = await fetch(base + route, { method, headers: { Origin: base, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: response.status, body: await response.json() }; };
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(factories, 0); assert.equal(vaultReads, 0); assert.equal(relay.jobs.size, 0); assert.equal(relay.runtimes.size, 0);
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-native-folders-http-/); fs.rmSync(dir, { recursive: true }); });
  return { relay, dir, sourceRoot, index, project, other, source, request };
}

test("HTTP returns every folder independently of the first global thirty conversations and pages only the chosen full cwd", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 38; i++) f.source("busy-" + String(i).padStart(2, "0"), f.project);
  f.source("quiet", f.other);
  const listed = await f.request("GET", "/api/native-sessions?limit=30"); assert.equal(listed.status, 200);
  assert.equal(listed.body.groups.length, 2); assert.equal(listed.body.items.length, 30);
  const a = listed.body.groups.find(group => group.project === f.project), b = listed.body.groups.find(group => group.project === f.other);
  assert.ok(a && b); assert.notEqual(a.key, b.key); assert.equal(a.count, 38); assert.equal(b.count, 1);
  const first = await f.request("GET", "/api/native-sessions?projectKey=" + encodeURIComponent(a.key) + "&limit=6"); assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 6); assert.ok(first.body.items.every(item => item.project === f.project)); assert.ok(first.body.nextCursor);
  const second = await f.request("GET", "/api/native-sessions?projectKey=" + encodeURIComponent(a.key) + "&limit=6&cursor=" + encodeURIComponent(first.body.nextCursor)); assert.equal(second.status, 200);
  assert.ok(second.body.items.every(item => item.project === f.project)); assert.ok(second.body.items.every(item => !first.body.items.some(old => old.id === item.id)));
  const crossed = await f.request("GET", "/api/native-sessions?projectKey=" + encodeURIComponent(b.key) + "&cursor=" + encodeURIComponent(first.body.nextCursor)); assert.ok([400, 409].includes(crossed.status));
  assert.equal(Object.keys(f.relay.store.state.projects).length, 0); assert.equal(Object.keys(f.relay.store.state.sessions).length, 0);
});

test("native index gives real conversation titles and a changed title cannot replace a user's custom MH name", async t => {
  const f = await fixture(t); f.source("renamed", f.project);
  fs.writeFileSync(f.index, JSON.stringify({ id: "renamed", thread_name: "First native title", updated_at: "2026-10-26T00:00:00Z" }) + "\n");
  const item = (await f.request("GET", "/api/native-sessions")).body.items[0]; assert.equal(item.title, "First native title");
  const session = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  assert.equal(session.title, "First native title");
  fs.appendFileSync(f.index, JSON.stringify({ id: "renamed", thread_name: "Native renamed title", updated_at: "2026-10-25T00:00:00Z" }) + "\n");
  const synced = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  assert.equal(synced.title, "Native renamed title");
  f.relay.patchSession(session.id, { title: "User's MH title" });
  fs.appendFileSync(f.index, JSON.stringify({ id: "renamed", thread_name: "New native title", updated_at: "2026-10-26T01:00:00Z" }) + "\n");
  const custom = (await f.request("POST", `/api/native-sessions/${item.id}/import`, {})).body.session;
  assert.equal(custom.title, "User's MH title"); assert.equal(custom.nativeId, "renamed"); assert.equal(custom.project, f.project);
});

test("opaque project keys do not grant arbitrary path reads and engine filtering does not fabricate folders", async t => {
  const f = await fixture(t); f.source("one", f.project); f.source("no-cwd", null);
  const all = await f.request("GET", "/api/native-sessions"); assert.equal(all.body.groups.length, 2);
  assert.equal(all.body.groups.filter(group => group.project === null).length, 1);
  const invalid = await f.request("GET", "/api/native-sessions?projectKey=" + encodeURIComponent(f.project)); assert.ok([400, 404].includes(invalid.status));
  const none = await f.request("GET", "/api/native-sessions?engine=grok"); assert.equal(none.status, 200); assert.equal(none.body.items.length, 0); assert.equal(none.body.groups.length, 0);
  const unsupported = await f.request("GET", "/api/native-sessions?engine=__mh_no_scan_healthcheck__"); assert.equal(unsupported.status, 200); assert.deepEqual(unsupported.body.groups, []);
});
