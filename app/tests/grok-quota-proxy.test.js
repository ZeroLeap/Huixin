"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Duplex } = require("node:stream");
const net = require("node:net");
const http = require("node:http");
const https = require("node:https");
const tls = require("node:tls");
const zlib = require("node:zlib");
const systemProxy = require("../lib/system-proxy");
const { requestViaSystemProxy } = require("../lib/proxy-http");
const { fetchGrokAccountQuota } = require("../lib/account-quota");

const env = { HTTPS_PROXY: "http://127.0.0.1:7890" };
const readAuth = () => ({ key: "test-grok-key" });
const host = "cli-chat-proxy.grok.com";

// No real registry, credentials, endpoint or sockets. Exercise both HTTPS agent selection
// and the exact socket passed to TLS after receiving a successful proxy CONNECT.
function transport(t, { status = 200, connectStatus = 200, stall, profileError = false } = {}) {
  const calls = { connect: [], target: [], tls: [] };
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected native fetch"));
  t.mock.method(tls, "connect", (options) => { calls.tls.push(options); return {}; });
  const mockRequest = (protocol) => (options, callback) => {
    const req = new EventEmitter();
    const entry = { protocol, options, req, destroyed: false };
    req.destroy = () => { entry.destroyed = true; };
    if (options.method === "CONNECT") {
      calls.connect.push(entry);
      entry.socket = { destroy() { this.destroyed = true; } };
      req.end = () => {
        if (stall !== "connect") queueMicrotask(() => req.emit("connect", { statusCode: connectStatus }, entry.socket));
      };
    } else {
      calls.target.push(entry);
      if (options.agent) options.agent.createConnection();
      req.end = (body) => {
        entry.body = body;
        if (stall === "target") return;
        queueMicrotask(() => {
          const billing = options.path.startsWith("/v1/billing");
          if (!billing && profileError) return req.emit("error", new Error("synthetic"));
          const res = new EventEmitter();
          res.statusCode = status;
          res.headers = { "content-encoding": "gzip" };
          callback(res);
          res.emit("data", zlib.gzipSync(JSON.stringify(billing
            ? { config: { creditUsagePercent: 31 } } : { subscriptionTier: "SuperGrok" })));
          res.emit("end");
        });
      };
    }
    return req;
  };
  t.mock.method(http, "request", mockRequest("http:"));
  t.mock.method(https, "request", mockRequest("https:"));
  return calls;
}

test("Grok billing and profile use Windows HTTP CONNECT sockets and preserve HTTPS SNI", async (t) => {
  const calls = transport(t);
  systemProxy.resetWindowsSystemProxyCache();
  t.after(systemProxy.resetWindowsSystemProxyCache);
  let queries = 0;
  const resolveEnv = systemProxy.withSystemProxyEnvAsync;
  t.mock.method(systemProxy, "withSystemProxyEnvAsync", (source) => resolveEnv(source, {
    platform: "win32",
    execFile(_file, _args, _opts, done) {
      queries++;
      done(null, "ProxyEnable REG_DWORD 0x1\nProxyServer REG_SZ https=127.0.0.1:7890");
    },
  }));
  const quota = await fetchGrokAccountQuota({ env: {}, readAuth });
  assert.equal(queries, 1);
  assert.equal(quota.windows[0].usedPercent, 31);
  assert.equal(quota.plan, "SuperGrok");
  assert.equal(calls.connect.length, 2);
  assert.equal(calls.tls.length, 2);
  assert.deepEqual(calls.target.map((call) => call.options.path), ["/v1/billing?format=credits", "/v1/user?include=subscription"]);
  for (const [i, call] of calls.connect.entries()) {
    assert.equal(call.protocol, "http:");
    assert.equal(call.options.hostname, "127.0.0.1");
    assert.equal(String(call.options.port), "7890");
    assert.equal(call.options.path, host + ":443");
    assert.deepEqual(call.options.headers, { Host: host + ":443" });
    assert.equal(calls.tls[i].socket, call.socket);
    assert.equal(calls.tls[i].servername, host);
    const target = calls.target[i];
    assert.equal(target.protocol, "https:");
    assert.equal(target.options.hostname, host);
    assert.equal(target.options.headers.Authorization, "Bearer test-grok-key");
    assert.equal(target.options.headers["Proxy-Authorization"], undefined);
  }
  assert.doesNotMatch(JSON.stringify(quota), /test-grok-key/);
});

test("shared HTTPS proxy keeps Basic credentials out of the OAuth form request and preserves text/data", async (t) => {
  const calls = transport(t);
  const body = "form=synthetic";
  const result = await requestViaSystemProxy({
    url: "https://oauth.example.invalid/token", method: "POST", body,
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    env: { https_proxy: "https://test:pass%21@proxy.invalid:8080" },
  });
  const proxy = calls.connect[0];
  assert.equal(proxy.protocol, "https:");
  assert.equal(proxy.options.headers["Proxy-Authorization"], "Basic " + Buffer.from("test:pass!").toString("base64"));
  const target = calls.target[0];
  assert.equal(target.options.headers["Proxy-Authorization"], undefined);
  assert.equal(target.options.method, "POST");
  assert.equal(target.body.toString(), body);
  assert.equal(target.options.headers["Content-Length"], String(body.length));
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, JSON.parse(result.text));
});

test("Node HTTPS uses the CONNECT socket even without a mocked https.request", async (t) => {
  const tunnel = { destroy() {} };
  t.mock.method(net.Socket.prototype, "connect", () => assert.fail("unexpected direct TCP connection"));
  t.mock.method(http, "request", (options) => {
    assert.equal(options.method, "CONNECT");
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => req.emit("connect", { statusCode: 200 }, tunnel));
    return req;
  });
  let request = "";
  t.mock.method(tls, "connect", (options) => {
    assert.equal(options.socket, tunnel);
    return new Duplex({
      read() {},
      write(chunk, _encoding, done) {
        request += chunk;
        done();
        if (request.includes("\r\n\r\n")) {
          this.push("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}");
          this.push(null);
        }
      },
    });
  });
  const result = await requestViaSystemProxy({ env, url: "https://quota.invalid/check", timeoutMs: 1000 });
  assert.deepEqual(result.data, {});
  assert.match(request, /^GET \/check HTTP\/1\.1/);
});

test("Grok respects NO_PROXY and direct mode, and a failed profile leaves billing available", async (t) => {
  const calls = transport(t, { profileError: true });
  for (const direct of [
    { HUIXIN_DISABLE_SYSTEM_PROXY: "1" },
    { ...env, no_proxy: ".grok.com" },
    { ...env, No_Proxy: host + ":443" },
  ]) {
    const quota = await fetchGrokAccountQuota({ env: direct, readAuth });
    assert.equal(quota.available, true);
    assert.equal(quota.plan, null);
  }
  assert.equal(calls.connect.length, 0);
  assert.equal(calls.target.length, 6);
  assert.ok(calls.target.every((call) => call.protocol === "https:" && !call.options.agent));
});

test("Grok rejects CONNECT failures without retrying directly or disclosing transport errors", async (t) => {
  const calls = transport(t, { connectStatus: 407 });
  const failed = await fetchGrokAccountQuota({ env, readAuth });
  assert.equal(failed.error.code, "GROK_QUOTA_FAILED");
  assert.ok(calls.connect.every((entry) => entry.socket.destroyed));
  assert.equal(calls.target.length, 0);
  const privateError = async () => { throw new Error("test-grok-key http://proxy:secret@proxy.invalid"); };
  const result = await fetchGrokAccountQuota({ readAuth, httpGet: privateError });
  assert.doesNotMatch(JSON.stringify(result), /test-grok-key|secret/);
});

test("Grok closes both timed-out CONNECT requests and discards any late socket", async (t) => {
  const calls = transport(t, { stall: "connect" });
  const failed = await fetchGrokAccountQuota({ env, readAuth, timeoutMs: 20 });
  assert.match(failed.error.message, /超时/);
  assert.equal(calls.connect.length, 2);
  for (const call of calls.connect) {
    assert.equal(call.destroyed, true);
    call.req.emit("connect", { statusCode: 200 }, call.socket);
    assert.equal(call.socket.destroyed, true);
  }
  assert.equal(calls.target.length, 0);
});

test("Grok cancellation tears down open tunnels and HTTPS requests", async (t) => {
  const calls = transport(t, { stall: "target" });
  const controller = new AbortController();
  const pending = fetchGrokAccountQuota({ env, readAuth, signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.target.length, 2);
  controller.abort();
  const failed = await pending;
  assert.match(failed.error.message, /已取消/);
  assert.ok(calls.connect.every((entry) => entry.socket.destroyed));
  assert.ok(calls.target.every((entry) => entry.destroyed));
});

test("Grok never follows redirects or treats their bodies as billing data", async (t) => {
  const calls = transport(t, { status: 302 });
  const failed = await fetchGrokAccountQuota({ env, readAuth });
  assert.equal(failed.available, false);
  assert.match(failed.error.message, /302/);
  assert.equal(calls.target.length, 2);
});

test("Grok explicitly configured unsupported proxies never fall back to direct HTTPS", async (t) => {
  const calls = transport(t);
  const result = await fetchGrokAccountQuota({
    env: { ALL_PROXY: "socks5://proxy:user-secret@proxy.invalid" }, readAuth,
  });
  assert.equal(result.error.code, "GROK_QUOTA_FAILED");
  assert.doesNotMatch(JSON.stringify(result), /user-secret/);
  assert.equal(calls.connect.length, 0);
  assert.equal(calls.target.length, 0);
});
