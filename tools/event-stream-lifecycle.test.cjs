"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const api = fs.readFileSync(path.join(__dirname, "../v05/js/api.js"), "utf8");

function fixture() {
  const sources = [], events = [], timers = new Set();
  class EventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor() { sources.push(this); this.readyState = EventSource.CONNECTING; }
    addEventListener(name, fn) { assert.equal(name, "session"); this.session = fn; }
    close() { this.readyState = EventSource.CLOSED; }
    fail() { this.readyState = EventSource.CLOSED; this.onerror(); }
    open() { this.readyState = EventSource.OPEN; this.onopen(); }
  }
  const window = {};
  vm.runInNewContext(api, {
    window, EventSource,
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  const close = window.MH.api.stream("/synthetic", {
    onOpen() { events.push("open"); },
    onError() { events.push("error"); },
    session(data) { events.push(data.rev); },
  });
  function retry(ms) {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.equal(timer.ms, ms);
    timers.delete(timer);
    timer.fn();
  }
  return { sources, events, timers, close, retry };
}

test("duplicate CLOSED notifications schedule one retry and stale callbacks cannot affect its successor", () => {
  const { sources, events, retry, timers, close } = fixture();
  const first = sources[0];
  first.fail();
  first.onerror();
  retry(1000);
  first.onopen();
  first.session({ data: '{"rev":1}' });
  first.onerror();
  sources[1].open();
  sources[1].session({ data: '{"rev":2}' });
  assert.deepEqual(events, ["error", "open", 2]);
  assert.equal(timers.size, 0);
  close();
  assert.ok(sources.every(s => s.readyState === s.constructor.CLOSED));
});

test("CONNECTING uses native reconnect, CLOSED backs off until a successful open", () => {
  const { sources, events, retry, timers, close } = fixture();
  sources[0].onerror();
  assert.equal(timers.size, 0);
  sources[0].open();
  assert.deepEqual(events, ["error", "open"]);
  for (const ms of [1000, 2000, 4000, 8000, 16000, 32000, 32000]) {
    sources.at(-1).fail();
    retry(ms);
  }
  sources.at(-1).open();
  sources.at(-1).fail();
  retry(1000);
  close();
});

test("closing an active or retrying stream invalidates queued callbacks", () => {
  for (const retrying of [false, true]) {
    const { sources, events, timers, close } = fixture();
    const source = sources[0];
    if (retrying) source.fail();
    const [queued] = timers;
    close();
    close();
    queued?.fn();
    source.onopen();
    source.session({ data: '{"rev":3}' });
    source.onerror();
    assert.deepEqual(events, retrying ? ["error"] : []);
    assert.equal(timers.size, 0);
    assert.equal(sources.length, 1);
  }
});
