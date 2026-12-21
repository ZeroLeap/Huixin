"use strict";

const { eventFrame } = require("./event-writer");

// A stream owns its heartbeat and its subscription for exactly the same time.
// The producer keeps the real response, including Node's drain notifications.
function openEventStream(req, res, initialEvent, initialData, subscribe, active) {
  const ended = () => req.destroyed || res.destroyed || res.writableEnded || res.writableFinished;
  if (ended()) return;
  // Serialise before committing headers so a bad snapshot can still return JSON.
  const first = eventFrame(initialEvent, initialData);
  let unsubscribe, heartbeat, closed = false;
  let previousBuffer, previousWritten, stalled = 0;

  function cleanup() {
    if (closed) return;
    closed = true;
    active?.delete(shutdown);
    clearInterval(heartbeat);
    req.off("close", cleanup);
    req.off("error", abort);
    res.off("close", cleanup);
    res.off("finish", cleanup);
    res.off("error", abort);
    unsubscribe?.();
  }
  function abort() {
    cleanup();
    if (!res.destroyed) res.destroy();
  }
  function shutdown() {
    cleanup();
    if (ended()) return;
    // A stalled peer must not keep server.close() waiting on an unsent frame.
    if (res.writableNeedDrain) res.destroy();
    else res.end();
  }
  function ping() {
    if (closed || ended()) return cleanup();
    // A peer can stop reading without closing its socket. Give slow readers
    // unlimited time while progressing, release a stuck stream after 4 intervals.
    const written = res.socket?.bytesWritten;
    stalled = res.writableNeedDrain && previousBuffer === res.writableLength && previousWritten === written
      ? stalled + 1 : 0;
    previousBuffer = res.writableLength;
    previousWritten = written;
    if (stalled >= 4) return abort();
    if (res.writable === false || res.writableNeedDrain || res.writableLength > 0) return;
    try { res.write(": ping\n\n"); }
    catch { abort(); }
  }

  active?.add(shutdown);
  req.once("close", cleanup);
  req.once("error", abort);
  res.once("close", cleanup);
  res.once("finish", cleanup);
  res.once("error", abort);
  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    // false means accepted into the buffer. Retrying would duplicate the frame.
    res.write(first);
    if (closed || ended()) return cleanup();
    unsubscribe = subscribe(res);
    // A producer may synchronously close its response during registration.
    if (closed) return unsubscribe();
    if (ended()) return cleanup();
    heartbeat = setInterval(ping, 15000);
    heartbeat.unref?.();
  } catch (err) {
    cleanup();
    throw err;
  }
}

function createEventStreams() {
  const active = new Set();
  let closing = false;
  return {
    open(req, res, event, data, subscribe) {
      if (!closing) return openEventStream(req, res, event, data, subscribe, active);
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(503, { "Cache-Control": "no-store", Connection: "close" });
        res.end();
      }
    },
    close() {
      closing = true;
      for (const shutdown of active) shutdown();
    },
  };
}

module.exports = { openEventStream, createEventStreams };
