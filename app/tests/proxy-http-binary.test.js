"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const https = require("node:https");
const zlib = require("node:zlib");
const { requestViaSystemProxy } = require("../lib/proxy-http");

const options = {
  url: "https://lh3.googleusercontent.com/a/synthetic",
  env: { HUIXIN_DISABLE_SYSTEM_PROXY: "1" },
  headers: { Accept: "image/png", "Accept-Encoding": "identity" },
  responseType: "buffer",
  maxBytes: 64,
  timeoutMs: 500,
};

// Deliver bytes without opening sockets or consulting any system proxy settings.
function transport(t, respond) {
  const requests = [];
  t.mock.method(https, "request", (args, handleResponse) => {
    const req = new EventEmitter();
    req.args = args;
    req.destroy = () => { req.destroyed = true; };
    req.end = () => queueMicrotask(() => {
      const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
      respond(res, () => handleResponse(res));
    });
    requests.push(req);
    return req;
  });
  return requests;
}

test("HTTPS preserves non-UTF8 bytes including a body exactly at the limit", async t => {
  const body = Buffer.alloc(options.maxBytes, 0xff);
  const calls = transport(t, (res, send) => {
    res.headers = { "content-type": "image/png", "content-length": String(body.length) };
    send();
    res.emit("data", body.subarray(0, 7));
    res.emit("data", body.subarray(7));
    res.emit("end");
  });
  const result = await requestViaSystemProxy(options);
  assert.deepEqual(result, { status: 200, headers: { "content-type": "image/png", "content-length": "64" }, data: body });
  assert.equal(calls[0].args.headers["Accept-Encoding"], "identity");
  assert.equal(calls[0].args.headers.Accept, "image/png");
});

test("binary transport rejects oversized Content-Length before any bytes arrive", async t => {
  const calls = transport(t, (res, send) => {
    res.headers["content-length"] = "65";
    send();
    res.emit("error", new Error("late response error"));
  });
  await assert.rejects(requestViaSystemProxy(options), { code: "RESPONSE_TOO_LARGE" });
  assert.equal(calls[0].destroyed, true);
});

test("chunked overflow destroys the request without waiting for end", async t => {
  const calls = transport(t, (res, send) => {
    send();
    res.emit("data", Buffer.alloc(64));
    res.emit("data", Buffer.of(1));
  });
  await assert.rejects(requestViaSystemProxy(options), { code: "RESPONSE_TOO_LARGE" });
  assert.equal(calls[0].destroyed, true);
});

test("compressed bytes preserve binary data and respect the decoded length limit", async t => {
  let body = Buffer.alloc(64, 0xfc);
  const calls = transport(t, (res, send) => {
    const encoded = zlib.gzipSync(body);
    res.headers = { "content-length": String(encoded.length), "content-encoding": "gzip" };
    send();
    res.emit("data", encoded);
    res.emit("end");
  });
  assert.deepEqual((await requestViaSystemProxy(options)).data, body);
  body = Buffer.alloc(8192);
  await assert.rejects(requestViaSystemProxy(options), { code: "RESPONSE_TOO_LARGE" });
  assert.equal(calls[1].destroyed, true);
});

test("binary transport exposes redirect status without following it", async t => {
  const calls = transport(t, (res, send) => {
    res.statusCode = 302;
    res.headers.location = "https://elsewhere.invalid/";
    send();
    res.emit("end");
  });
  assert.equal((await requestViaSystemProxy(options)).status, 302);
  assert.equal(calls.length, 1);
});

test("invalid limits cannot disable the shared size ceiling", async t => {
  const calls = transport(t, (_res, send) => send());
  for (const maxBytes of [NaN, -1, 0, 0.5, 4 * 1024 * 1024 + 1]) {
    await assert.rejects(requestViaSystemProxy({ ...options, maxBytes }), RangeError);
  }
  assert.equal(calls.length, 0);
});
