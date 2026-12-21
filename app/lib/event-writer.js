"use strict";

// Only snapshots may replace an earlier notification. Invalidation events
// (e.g. revert) stay ordered. Bound both the bookkeeping and buffered text.
const MAX_PENDING = 128;
const MAX_CONTROL_BYTES = 1024 * 1024;

function eventFrame(type, data) {
  return "event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n";
}

function createEventWriter(res) {
  const pending = new Map();
  let controlBytes = 0;
  let closed = false, waiting = false, timer;
  const saturated = () => res.writableNeedDrain || res.writableLength > 256 * 1024;
  function close() {
    if (closed) return;
    closed = true;
    pending.clear();
    clearTimeout(timer);
    res.off?.("drain", drain);
  }
  function disconnect() {
    close();
    // EventSource reconnects with a fresh baseline. Never drop a control
    // notification and then keep writing patches on a broken connection.
    res.destroy?.();
  }
  function pause(expectDrain = res.writableNeedDrain) {
    if (waiting || closed) return;
    waiting = true;
    if (expectDrain && typeof res.once === "function") res.once("drain", drain);
    else timer = setTimeout(drain, 100).unref(); // a high writableLength alone does not guarantee drain
  }
  function write(render) {
    if (res.destroyed || res.writableEnded) return close();
    const value = render();
    if (!value) return;
    try {
      // false means this frame was accepted. Do not resend it on drain.
      const ready = res.write(typeof value === "string" ? value : value.frame);
      value.sent?.();
      if (ready === false) pause(true);
    } catch { disconnect(); }
  }
  function drain() {
    waiting = false;
    clearTimeout(timer);
    timer = undefined;
    for (const [key, entry] of pending) {
      if (waiting || closed) return;
      if (saturated()) return pause();
      pending.delete(key);
      controlBytes -= entry.bytes;
      try { write(entry.render); } catch { disconnect(); return; }
    }
  }
  function send(key, render, latest = render, bytes = 0) {
    if (closed) return;
    if (!waiting && !saturated()) return write(render);
    // Only keep a recipe to read current state. Do not enqueue old patches,
    // or retain a large history and per-revision delta cache until drain.
    pending.delete(key);
    controlBytes += bytes;
    if (pending.size >= MAX_PENDING || controlBytes > MAX_CONTROL_BYTES) return disconnect();
    pending.set(key, { render: latest, bytes });
    if (waiting && timer && !saturated()) drain();
    else pause();
  }
  function control(frame) {
    send(Symbol(), () => frame, undefined, Buffer.byteLength(frame));
  }
  return { send, control, close };
}

function writerOf(listener) {
  return listener.writer ??= createEventWriter(listener.res);
}

function publishEvent(listeners, type, data, accepts) {
  let frame;
  for (const listener of listeners) {
    if (!listener?.res || accepts && !accepts(listener)) continue;
    frame ??= eventFrame(type, data);
    writerOf(listener).control(frame);
  }
}

module.exports = { createEventWriter, writerOf, publishEvent, eventFrame };
