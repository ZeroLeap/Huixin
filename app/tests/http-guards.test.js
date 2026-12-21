"use strict";

// Request guards on the local HTTP server. Synthetic data, random port.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer, isSameOriginWrite } = require("../lib/http");

async function fixture(t) {
  const dataDir = tmpDir("http-guards");
  const publicDir = path.join(dataDir, "public");
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>synthetic</title>");
  fs.writeFileSync(path.join(publicDir, "font.woff2"), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
  const relay = createRelay({
    dataDir, noModelCalls: true,
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true }],
    createCodex: () => { throw new Error("NO_ENGINE"); },
    artifactTimer: false, schedules: { timer: false }, skillRoots: [], mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  // Raw http.request so headers such as Origin and Sec-Fetch-Site can be set
  // freely and the path is sent exactly as written.
  const request = (method, route, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const req = http.request({ hostname: "127.0.0.1", port, method, path: route, headers: {
      ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}), ...headers,
    } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
  return { relay, server, port, request, dataDir, own: `http://127.0.0.1:${port}` };
}

test("file picker and application launch require the local page and valid bounded JSON before side effects", async t => {
  const f = await fixture(t);
  let calls = 0;
  f.relay.browseFile = async () => { calls++; return { path: null }; };
  f.relay.launchCustomApp = async () => { calls++; return { launched: true }; };
  for (const route of ["/api/system/browse-file", "/api/custom-apps/app_" + "a".repeat(24) + "/launch"]) {
    const headers = { Origin: f.own };
    const before = calls;
    for (const bad of [{}, { Origin: "http://localhost:9999" }, { ...headers, "Sec-Fetch-Site": "cross-site" }]) {
      assert.equal((await f.request("POST", route, { headers: bad, body: {} })).status, 403);
    }
    for (const [body, status] of [["{", 400], [[], 400], [{ title: "x".repeat(17000) }, 413]]) {
      assert.equal((await f.request("POST", route, { headers, body })).status, status);
    }
    assert.equal((await f.request("POST", route, { headers: { ...headers, "Content-Type": "text/plain" }, body: {} })).status, 415);
    assert.equal((await f.request("POST", route + "?path=x", { headers, body: {} })).status, 400);
    assert.equal(calls, before);
    assert.equal((await f.request("POST", route, { headers, body: {} })).status, 200);
    assert.equal(calls, before + 1);
  }
  for (const route of ["/api/custom-plugins", "/api/custom-apps", "/api/commands?engine=group"]) {
    assert.equal((await f.request("GET", route, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  }
});

test("isSameOriginWrite accepts the page's own origin and clients without an Origin", () => {
  const host = "127.0.0.1:4321";
  assert.equal(isSameOriginWrite({ headers: { host } }), true);
  assert.equal(isSameOriginWrite({ headers: { host, origin: "http://127.0.0.1:4321" } }), true);
  assert.equal(isSameOriginWrite({ headers: { host, origin: "http://127.0.0.1:4321", "sec-fetch-site": "same-origin" } }), true);
  assert.equal(isSameOriginWrite({ headers: { host, "sec-fetch-site": "none" } }), true);
  assert.equal(isSameOriginWrite({ headers: { host, origin: "http://127.0.0.1:5173" } }), false);
  assert.equal(isSameOriginWrite({ headers: { host, origin: "http://localhost:4321" } }), false);
  assert.equal(isSameOriginWrite({ headers: { host, origin: "https://127.0.0.1:4321" } }), false);
  assert.equal(isSameOriginWrite({ headers: { host, origin: "null" } }), false);
  assert.equal(isSameOriginWrite({ headers: { host, "sec-fetch-site": "cross-site" } }), false);
  assert.equal(isSameOriginWrite({ headers: { host, "sec-fetch-site": "same-site" } }), false);
});

test("a page on another local port cannot change anything, while reads and own-origin writes still work", async (t) => {
  const f = await fixture(t);
  const project = path.join(f.dataDir, "proj");
  const before = Object.keys(f.relay.store.state.sessions).length;

  for (const headers of [
    { Origin: "http://127.0.0.1:5173" },
    { Origin: `http://localhost:${f.port}` },
    { Origin: "null" },
    { "Sec-Fetch-Site": "cross-site" },
    { Origin: f.own, "Sec-Fetch-Site": "same-site" },
  ]) {
    for (const [method, route, body] of [
      ["POST", "/api/sessions", { project, engine: "codex" }],
      ["PATCH", "/api/settings", { theme: "dark" }],
      ["DELETE", "/api/sessions/s_missing", undefined],
      ["PUT", "/api/anything", {}],
    ]) {
      const result = await f.request(method, route, { headers, body });
      assert.equal(result.status, 403, `${method} ${route} ${JSON.stringify(headers)}`);
      // An Origin that is not even a local URL is turned away one step
      // earlier, by the host check, with its own plain-text body.
      if (headers.Origin === "null") assert.equal(result.text, "forbidden host");
      else assert.deepEqual(result.json, { error: "same_origin_required", code: "SAME_ORIGIN_REQUIRED" });
    }
  }
  assert.equal(Object.keys(f.relay.store.state.sessions).length, before, "a refused request must not create anything");

  // The app's own page, and a client that sends no Origin at all.
  const own = await f.request("POST", "/api/sessions", { headers: { Origin: f.own, "Sec-Fetch-Site": "same-origin" }, body: { project, engine: "codex" } });
  assert.equal(own.status, 201, own.text);
  const plain = await f.request("POST", "/api/sessions", { body: { project, engine: "codex" } });
  assert.equal(plain.status, 201, plain.text);
  assert.equal(Object.keys(f.relay.store.state.sessions).length, before + 2);

  // Reads are not subject to this check: the browser already keeps another
  // origin from seeing the response, and no CORS header is ever sent.
  const read = await f.request("GET", "/api/health", { headers: { Origin: "http://127.0.0.1:5173" } });
  assert.equal(read.status, 200);
  assert.equal(read.headers["access-control-allow-origin"], undefined);
});

test("malformed percent-encoding is a 400, static assets get real content types, and 413 names the right limit", async (t) => {
  const f = await fixture(t);

  const badStatic = await f.request("GET", "/%E0%A4%A");
  assert.equal(badStatic.status, 404);
  const badApi = await f.request("GET", "/api/sessions/%E0%A4%A");
  assert.equal(badApi.status, 400);
  assert.deepEqual(badApi.json, { error: "请求地址无效" });

  const font = await f.request("GET", "/font.woff2");
  assert.equal(font.status, 200);
  assert.equal(font.headers["content-type"], "font/woff2");

  // A 1 MB-limited JSON route must not talk about attachments.
  const session = f.relay.createSession({ project: path.join(f.dataDir, "proj"), engine: "codex" });
  const big = await f.request("PATCH", `/api/sessions/${session.id}`, { body: JSON.stringify({ title: "x".repeat(1_200_000) }) });
  assert.equal(big.status, 413);
  assert.equal(big.json.error.includes("附件"), false);
  assert.match(big.json.error, /最多接收 1MB/);
  const healthy = await f.request("GET", "/api/health");
  assert.equal(healthy.status, 200);
});

test("the UI revalidates unchanged files and immediately serves same-size replacements", async (t) => {
  const f = await fixture(t);
  const publicDir = path.join(f.dataDir, "public");
  const index = await f.request("GET", "/");
  assert.equal(index.status, 200);
  assert.equal(index.headers["cache-control"], "private, no-cache");
  const tag = index.headers.etag;
  assert.match(tag, /^W\/"[^"]+"$/);
  const unchanged = await f.request("GET", "/", { headers: { "If-None-Match": '"older", ' + tag.slice(2) } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.text, "");
  assert.equal(unchanged.headers.etag, tag);

  const original = path.join(publicDir, "index.html");
  const stamp = fs.statSync(original).mtime;
  const replacement = index.text.replace("synthetic", "different");
  const next = path.join(publicDir, "next.html");
  fs.writeFileSync(next, replacement);
  fs.utimesSync(next, stamp, stamp);
  fs.renameSync(next, original);
  const updated = await f.request("GET", "/", { headers: { "If-None-Match": tag } });
  assert.equal(updated.status, 200);
  assert.equal(updated.text, replacement);
  assert.notEqual(updated.headers.etag, tag);
  const conditional = { headers: { "If-None-Match": "*" } };
  assert.equal((await f.request("GET", "/missing.js", conditional)).status, 404);
  fs.mkdirSync(path.join(publicDir, "folder"));
  assert.equal((await f.request("GET", "/folder", conditional)).status, 404);
  fs.writeFileSync(path.join(publicDir, "empty.js"), "");
  assert.equal((await f.request("GET", "/empty.js")).headers["content-length"], "0");
  assert.equal((await f.request("GET", "/api/health", conditional)).headers["cache-control"], "no-store");
});

test("large UI text negotiates gzip and keeps each encoding revalidatable", async (t) => {
  const f = await fixture(t);
  const script = "window.synthetic = '文字';\n".repeat(2500);
  fs.writeFileSync(path.join(f.dataDir, "public", "large.js"), script);
  const plain = await f.request("GET", "/large.js", { headers: { "accept-encoding": "br, gzip;q=0" } });
  assert.equal(plain.text, script);
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(plain.headers.vary, "Accept-Encoding");
  const encoded = await fetch(f.own + "/large.js", { headers: {
    "accept-encoding": "br, gzip;q=0.5", "if-none-match": plain.headers.etag,
  } });
  assert.equal(encoded.status, 200);
  assert.equal(encoded.headers.get("content-encoding"), "gzip");
  assert.equal(await encoded.text(), script);
  const warm = await f.request("GET", "/large.js", { headers: {
    "accept-encoding": "gzip", "if-none-match": encoded.headers.get("etag"),
  } });
  assert.equal(warm.status, 304);
  assert.equal(warm.headers.vary, "Accept-Encoding");
  assert.equal(warm.text, "");
});

test("a truncated asset aborts the response and the server can serve the next revision", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.dataDir, "public", "changing.js");
  for (const encoding of ["identity", "gzip"]) {
    fs.writeFileSync(file, Buffer.alloc(100000, 65));
    f.server.prependOnceListener("request", (_req, res) => {
      const writeHead = res.writeHead;
      res.writeHead = function (...args) {
        fs.truncateSync(file, 777);
        return writeHead.apply(this, args);
      };
    });
    await assert.rejects(f.request("GET", "/changing.js", { headers: { "accept-encoding": encoding } }),
      error => error.code === "ECONNRESET");
    const next = await f.request("GET", "/changing.js");
    assert.equal(next.status, 200);
    assert.equal(next.text.length, 777);
  }
});

test("static asset cache serves warm hits and pre-compressed gzip from RAM while invalidating immediately on disk edits", async (t) => {
  const f = await fixture(t);
  const publicDir = path.join(f.dataDir, "public");
  const scriptV1 = "window.cachedBundle = '版本一';\n".repeat(1200);
  const scriptV2 = "window.cachedBundle = '版本二';\n".repeat(1200);
  const target = path.join(publicDir, "bundle.js");
  fs.writeFileSync(target, scriptV1);

  // First gzip request populates both raw and pre-compressed gzip cache entries
  const first = await fetch(f.own + "/bundle.js", { headers: { "accept-encoding": "gzip" } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("content-encoding"), "gzip");
  assert.equal(await first.text(), scriptV1);
  const statsAfterMiss = f.server._staticCache.stats();
  assert.equal(statsAfterMiss.misses, 1);
  assert.equal(statsAfterMiss.hits, 0);
  assert.ok(statsAfterMiss.entries >= 1 && statsAfterMiss.bytes > 0);

  // Second gzip request hits RAM cache directly (and knows exact compressed Content-Length)
  const second = await fetch(f.own + "/bundle.js", { headers: { "accept-encoding": "gzip" } });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("content-encoding"), "gzip");
  assert.ok(Number(second.headers.get("content-length")) > 0);
  assert.equal(await second.text(), scriptV1);
  assert.equal(f.server._staticCache.stats().hits, 1);

  // Identity request also hits the cached raw buffer without re-reading disk
  const identity = await f.request("GET", "/bundle.js", { headers: { "accept-encoding": "identity" } });
  assert.equal(identity.status, 200);
  assert.equal(identity.text, scriptV1);
  assert.equal(f.server._staticCache.stats().hits, 2);

  // Overwriting the file on disk (even same length!) immediately invalidates the cache
  const nextPath = path.join(publicDir, "bundle.next.js");
  const origStamp = fs.statSync(target).mtime;
  fs.writeFileSync(nextPath, scriptV2);
  fs.utimesSync(nextPath, origStamp, origStamp);
  fs.renameSync(nextPath, target);

  const reloaded = await fetch(f.own + "/bundle.js", { headers: { "accept-encoding": "gzip" } });
  assert.equal(reloaded.status, 200);
  assert.equal(await reloaded.text(), scriptV2);
  assert.equal(f.server._staticCache.stats().misses, 2);
});

test("GET /api/environment/proxy returns redacted proxy diagnostics while /api/environment stays strictly runtime metadata", async (t) => {
  const f = await fixture(t);
  const env = await f.request("GET", "/api/environment");
  assert.equal(env.status, 200);
  assert.deepEqual(Object.keys(env.json).sort(), ["arch", "nodeVersion", "platform"]);

  const proxy = await f.request("GET", "/api/environment/proxy");
  assert.equal(proxy.status, 200);
  assert.deepEqual(Object.keys(proxy.json).sort(), [
    "allProxy", "disabledByEnv", "enabled", "httpProxy", "httpsProxy", "noProxyCount", "source",
  ]);
  assert.equal(typeof proxy.json.enabled, "boolean");
  assert.equal(typeof proxy.json.noProxyCount, "number");
  assert.ok(["direct", "windows", "env", "disabled"].includes(proxy.json.source));
});

test("smaller compressible UI assets (>= 1KB) negotiate gzip across JS/CSS/JSON/SVG while tiny assets stay uncompressed", async (t) => {
  const f = await fixture(t);
  const publicDir = path.join(f.dataDir, "public");
  const samples = [
    ["small.js", "export const msg = 'huixin-small-js';\n".repeat(70), "text/javascript; charset=utf-8"],
    ["small.css", ".card { color: #123456; padding: 12px 16px; }\n".repeat(60), "text/css; charset=utf-8"],
    ["icon.svg", `<svg xmlns="http://www.w3.org/2000/svg">${"<path d='M0 0 L10 10 Z'/>".repeat(80)}</svg>`, "image/svg+xml"],
    ["manifest.json", JSON.stringify({ name: "Huixin", items: Array.from({ length: 160 }, (_, i) => `item-entry-${i}`) }), "application/json; charset=utf-8"],
  ];
  for (const [name, content, expectedMime] of samples) {
    const rawBytes = Buffer.byteLength(content, "utf8");
    assert.ok(rawBytes >= 1024 && rawBytes < 16384, `${name} should be between 1KB and 16KB (got ${rawBytes})`);
    fs.writeFileSync(path.join(publicDir, name), content);

    const gz = await fetch(`${f.own}/${name}`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(gz.status, 200, name);
    assert.equal(gz.headers.get("content-encoding"), "gzip", `${name} must be gzipped`);
    assert.equal(gz.headers.get("vary"), "Accept-Encoding", name);
    assert.equal(gz.headers.get("content-type"), expectedMime, name);
    const wireLen = Number(gz.headers.get("content-length"));
    assert.ok(wireLen > 0 && wireLen < rawBytes, `${name} gzipped Content-Length (${wireLen}) must be < raw (${rawBytes})`);
    assert.equal(await gz.text(), content, name);

    const reval = await f.request("GET", `/${name}`, {
      headers: { "accept-encoding": "gzip", "if-none-match": gz.headers.get("etag") },
    });
    assert.equal(reval.status, 304, name);
    assert.equal(reval.text, "");
  }

  // Tiny asset (< 1KB) skips gzip overhead.
  const tiny = "window.tiny = 1;\n";
  fs.writeFileSync(path.join(publicDir, "tiny.js"), tiny);
  const tinyRes = await f.request("GET", "/tiny.js", { headers: { "accept-encoding": "gzip" } });
  assert.equal(tinyRes.status, 200);
  assert.equal(tinyRes.headers["content-encoding"], undefined);
  assert.equal(tinyRes.text, tiny);
});

test("static asset cache invalidates immediately on mtime update and /api/files serves attachments asynchronously", async (t) => {
  const f = await fixture(t);
  const publicDir = path.join(f.dataDir, "public");
  const target = path.join(publicDir, "mtime-check.js");
  const v1 = "window.rev = 'one-1111';\n".repeat(120);
  const v2 = "window.rev = 'two-2222';\n".repeat(120);
  fs.writeFileSync(target, v1);

  const first = await fetch(`${f.own}/mtime-check.js`, { headers: { "accept-encoding": "gzip" } });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), v1);
  const etag1 = first.headers.get("etag");
  assert.equal(f.server._staticCache.stats().misses, 1);
  assert.equal(f.server._staticCache.stats().hits, 0);

  const warm = await fetch(`${f.own}/mtime-check.js`, { headers: { "accept-encoding": "gzip" } });
  assert.equal(warm.status, 200);
  assert.equal(await warm.text(), v1);
  assert.equal(f.server._staticCache.stats().hits, 1);

  // In-place edit with bumped mtime must invalidate the cached raw & gzip buffers immediately.
  const prevStat = fs.statSync(target);
  const future = new Date(prevStat.mtimeMs + 5000);
  fs.writeFileSync(target, v2);
  fs.utimesSync(target, future, future);

  const updated = await fetch(`${f.own}/mtime-check.js`, {
    headers: { "accept-encoding": "gzip", "if-none-match": etag1 },
  });
  assert.equal(updated.status, 200);
  assert.equal(await updated.text(), v2);
  assert.notEqual(updated.headers.get("etag"), etag1);
  assert.equal(f.server._staticCache.stats().misses, 2);

  // Verify async /api/files/:id attachment serving path.
  const session = f.relay.createSession({ project: path.join(f.dataDir, "proj"), engine: "codex" });
  const uploadBody = {
    name: "note.txt",
    mime: "text/plain",
    data: Buffer.from("async attachment payload", "utf8").toString("base64"),
  };
  const uploaded = await f.request("POST", `/api/sessions/${session.id}/attachments`, { body: uploadBody });
  assert.equal(uploaded.status, 201);
  const fetched = await f.request("GET", `/api/files/${uploaded.json.id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.text, "async attachment payload");
});

test("POST /api/runtimes/cleanup-temporary enforces same-origin/body validation and returns structured 200/409 cleanup results", async (t) => {
  const f = await fixture(t);
  const ownHeaders = { Origin: f.own, "Sec-Fetch-Site": "same-origin" };

  // Missing Origin rejected (same-origin local write required).
  const noOrigin = await f.request("POST", "/api/runtimes/cleanup-temporary", { body: {} });
  assert.equal(noOrigin.status, 403);

  // Invalid body rejected with 400.
  const badBody = await f.request("POST", "/api/runtimes/cleanup-temporary", { headers: ownHeaders, body: { extra: 1 } });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.json.error, "invalid_cleanup_body");

  // 200 success returns cleaned: true + metadataDiscovery.
  const ok = await f.request("POST", "/api/runtimes/cleanup-temporary", { headers: ownHeaders, body: { engine: "codex" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.cleaned, true);
  assert.equal(ok.json.engineId, "codex");
  assert.equal(ok.json.metadataDiscovery.remaining, 0);

  // 409 failure propagates structured definite-rejection metadata (never swallowed into credential catch).
  const origRetry = f.relay.registry.retryTemporaryAdapterCleanup;
  f.relay.registry.retryTemporaryAdapterCleanup = async (engineId) => {
    const err = new Error("临时运行环境尚未释放，已保留句柄");
    err.statusCode = 409;
    err.code = "MODEL_DISCOVERY_CLEANUP_FAILED";
    err.engineId = engineId || "antigravity";
    throw err;
  };
  t.after(() => { f.relay.registry.retryTemporaryAdapterCleanup = origRetry; });

  const failRes = await f.request("POST", "/api/runtimes/cleanup-temporary", { headers: ownHeaders, body: { engine: "antigravity" } });
  assert.equal(failRes.status, 409);
  assert.equal(failRes.json.code, "MODEL_DISCOVERY_CLEANUP_FAILED");
  assert.equal(failRes.json.cleaned, false);
  assert.equal(failRes.json.accepted, false);
  assert.equal(failRes.json.taskCreated, false);
  assert.equal(failRes.json.receiptUnknown, false);
  assert.equal(failRes.json.engineId, "antigravity");
  assert.equal(failRes.json.cleanupEndpoint, "/api/runtimes/cleanup-temporary");
});
