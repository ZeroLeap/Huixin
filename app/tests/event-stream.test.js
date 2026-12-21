"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const http = require("node:http");
const { createEventStreams, openEventStream } = require("../lib/event-stream");

function connection() {
  const req = new EventEmitter(), res = new EventEmitter();
  res.frames = [];
  res.writeHead = (status, headers) => {
    assert.equal(res.status, undefined);
    Object.assign(res, { status, headers });
  };
  res.write = text => { res.frames.push(text); return !res.writableNeedDrain; };
  res.end = () => { res.writableEnded = true; res.emit("finish"); };
  res.destroy = () => { res.destroyed = true; res.emit("close"); };
  function released() {
    assert.deepEqual(req.eventNames(), []);
    assert.deepEqual(res.eventNames(), []);
  }
  return { req, res, released };
}

test("SSE sends one snapshot, skips busy heartbeats and releases every listener exactly once", t => {
  const timers = new Set();
  t.mock.method(globalThis, "setInterval", (fn, ms) => {
    assert.equal(ms, 15000);
    timers.add(fn);
    return fn;
  });
  t.mock.method(globalThis, "clearInterval", fn => timers.delete(fn));
  for (const event of ["request-close", "request-error", "close", "finish", "error", "ping-failure"]) {
    const { req, res, released } = connection();
    let removed = 0;
    res.writableNeedDrain = true;
    openEventStream(req, res, "session", { id: "s" }, response => {
      assert.equal(response, res);
      assert.deepEqual(res.frames, ['event: session\ndata: {"id":"s"}\n\n']);
      return () => { removed++; };
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.match(res.headers["Content-Type"], /^text\/event-stream/);
    assert.equal(timers.size, 1);
    const [ping] = timers;
    ping();
    res.writableNeedDrain = false;
    res.writableLength = 1;
    ping();
    res.writableLength = 0;
    ping();
    assert.deepEqual(res.frames.slice(1), [": ping\n\n"]);
    if (event === "ping-failure") {
      res.write = () => { throw Error("broken connection"); };
      ping();
      assert.equal(res.destroyed, true);
    } else if (event.startsWith("request-")) req.emit(event.slice(8));
    else res.emit(event);
    req.emit("close");
    res.emit("close");
    assert.equal(removed, 1);
    assert.equal(timers.size, 0);
    released();
  }
});

test("a stalled stream times out only after four entire heartbeats without progress", t => {
  let tick, removed = 0;
  t.mock.method(globalThis, "setInterval", fn => { tick = fn; return fn; });
  t.mock.method(globalThis, "clearInterval", () => {});
  const { req, res, released } = connection();
  res.writableNeedDrain = true;
  res.writableLength = 80000;
  res.socket = { bytesWritten: 0 };
  openEventStream(req, res, "task", {}, () => () => { removed++; });
  for (let i = 0; i < 8; i++) { tick(); res.socket.bytesWritten++; }
  for (let i = 0; i < 4; i++) tick();
  assert.equal(removed, 0);
  tick();
  assert.equal(removed, 1);
  assert.ok(res.destroyed);
  released();
});

test("SSE skips disconnected peers and unwinds a disconnect inside subscription", () => {
  const { req, res, released } = connection();
  let removed = 0;
  req.destroyed = true;
  openEventStream(req, res, "task", {}, () => assert.fail("already closed"));
  assert.equal(res.status, undefined);
  req.destroyed = false;
  openEventStream(req, res, "task", {}, () => {
    res.destroy();
    return () => { removed++; };
  });
  req.emit("close");
  assert.equal(removed, 1);
  released();
});

test("SSE unwinds failed startup without committing an invalid snapshot or retaining streams", () => {
  for (const step of ["json", "head", "write", "subscribe"]) {
    const streams = createEventStreams(), { req, res, released } = connection();
    const fail = () => { throw Error("test failure"); };
    if (step === "head") res.writeHead = fail;
    if (step === "write") res.write = fail;
    const data = step === "json" ? { toJSON: fail } : {};
    let subscribed = false;
    assert.throws(() => streams.open(req, res, "update", data, () => {
      subscribed = true;
      fail();
    }), /test failure/);
    assert.equal(subscribed, step === "subscribe");
    if (step === "json") assert.equal(res.status, undefined);
    streams.close();
    assert.ok(!res.writableEnded);
    released();
  }
});

test("server shutdown ends open streams, detaches stalled sockets, and refuses late subscriptions", () => {
  const streams = createEventStreams();
  const ok = connection(), stalled = connection(), late = connection();
  let active = 0;
  stalled.res.writableNeedDrain = true;
  const subscribe = () => { active++; return () => { active--; }; };
  for (const { req, res } of [ok, stalled]) streams.open(req, res, "task", {}, subscribe);
  assert.equal(active, 2);
  streams.close();
  streams.close();
  assert.equal(ok.res.writableEnded, true);
  assert.equal(stalled.res.destroyed, true);
  streams.open(late.req, late.res, "task", {}, subscribe);
  assert.equal(late.res.status, 503);
  assert.equal(active, 0);
  for (const peer of [ok, stalled, late]) peer.released();
});

test("loopback SSE preserves initial/live frame order and closes without waiting on the client", { timeout: 5000 }, async t => {
  const streams = createEventStreams();
  let removed = 0;
  const server = http.createServer((req, res) => {
    streams.open(req, res, "update", { v: 1 }, response => {
      response.write('event: update\ndata: {"v":2}\n\n');
      return () => { removed++; };
    });
  });
  server.listen(0, "127.0.0.1");
  t.after(() => { streams.close(); server.closeAllConnections(); if (server.listening) server.close(); });
  await once(server, "listening");
  const request = http.get({ host: "127.0.0.1", port: server.address().port, agent: false });
  const [response] = await once(request, "response");
  assert.equal(response.statusCode, 200);
  const frames = [];
  response.setEncoding("utf8");
  response.on("data", data => frames.push(data));
  const done = once(response, "end");
  assert.equal(removed, 0);
  streams.close();
  await done;
  assert.equal(frames.join(""), 'event: update\ndata: {"v":1}\n\nevent: update\ndata: {"v":2}\n\n');
  assert.equal(removed, 1);
});
