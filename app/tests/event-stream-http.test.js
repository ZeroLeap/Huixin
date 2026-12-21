"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createAppServer } = require("../lib/http");
const { createSessionPush } = require("../lib/session-push");

async function open(base, route) {
  const response = await fetch(base + route, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200, route);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return async function next(event) {
    while (!buffer.includes("\n\n")) {
      const { done, value } = await reader.read();
      assert.ok(!done, "premature end of " + route);
      buffer += value;
    }
    const end = buffer.indexOf("\n\n");
    const [name, data] = buffer.slice(0, end).split("\n");
    buffer = buffer.slice(end + 2);
    assert.equal(name, "event: " + event);
    return JSON.parse(data.slice("data: ".length));
  };
}

test("HTTP negotiates indexed and legacy frames independently and closes all three stream types", async t => {
  const msg = { id: "m", status: "streaming", role: "agent", text: "start" };
  const session = { id: "s", rev: 1, messages: [msg] };
  const getSession = id => { assert.equal(id, session.id); return session; };
  const updates = new Set(), tasks = new Set();
  const relay = {
    _backendServices: true, getSession, ...createSessionPush({ lookup: getSession, mirror() {} }),
    getTaskEvent: id => ({ type: "task", task: { id } }),
    subscribeTask(id, sink) { tasks.add(sink); return () => tasks.delete(sink); },
  };
  const appUpdater = {
    checkNow() {
      const snapshot = { version: 1 };
      for (const cb of updates) cb(snapshot);
      return snapshot;
    },
    subscribe(cb) { updates.add(cb); return () => updates.delete(cb); },
  };
  const server = createAppServer({ relay, appUpdater, port: 0, noModelCalls: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  t.after(async () => { if (server.listening) await close(); });
  const base = "http://127.0.0.1:" + server.address().port;
  const route = "/api/sessions/s/events?patch=1&delta=1";
  const indexed = await open(base, route + "&indexed=1&knownRev=1");
  assert.equal((await indexed("session-unchanged")).rev, 1);
  const legacy = await open(base, route + "&knownRev=0");
  assert.deepEqual((await legacy("session")).session, session);
  const plain = await open(base, "/api/sessions/s/events?indexed=1");
  assert.deepEqual((await plain("session")).session, session);
  msg.text += " 一";
  session.rev++;
  relay.emitSessionSoon(session, msg.id, { now: true, textOnly: true });
  const compact = await indexed("session-patch"), normal = await legacy("session-patch");
  assert.equal(compact.messageIndex, 0);
  assert.equal(compact.messageCount, 1);
  assert.ok(!("messageIds" in compact));
  assert.deepEqual(compact.deltas, [{ id: "m", textAppend: " 一" }]);
  assert.deepEqual(normal.messageIds, ["m"]);
  assert.ok(!("messageIndex" in normal));
  assert.deepEqual(normal.deltas, compact.deltas);
  assert.deepEqual((await plain("session")).session, session);

  const update = await open(base, "/api/app/update-events");
  assert.deepEqual(await update("update"), { version: 1 });
  for (const cb of updates) cb({ version: 2 });
  assert.deepEqual(await update("update"), { version: 2 });
  const task = await open(base, "/api/tasks/t/events");
  assert.deepEqual(await task("task"), relay.getTaskEvent("t"));
  assert.deepEqual([relay.listeners.size, updates.size, tasks.size], [3, 1, 1]);
  await close();
  assert.deepEqual([relay.listeners.size, updates.size, tasks.size], [0, 0, 0]);
});
