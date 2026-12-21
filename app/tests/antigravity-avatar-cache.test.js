"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const tls = require("node:tls");
const net = require("node:net");
const { Duplex } = require("node:stream");
const { EventEmitter } = require("node:events");
const systemProxy = require("../lib/system-proxy");
const { createMemoryVault } = require("../lib/model-sources");
const { createAntigravityAccounts } = require("../lib/antigravity-accounts");
const { profilePicture } = require("../lib/antigravity-avatar");

const id = "ag_avatar_fixture";
const email = "avatar@example.test";
const picture = "https://lh3.googleusercontent.com/a/fixture-avatar=s72?picture=private-marker";
const second = "https://profiles.googleusercontent.com/a/next";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z88PAAMuAR4H/mxtAAAAAElFTkSuQmCC", "base64");
const gif = Buffer.from("R0lGODlhAQABAIABAAAAAP///ywAAAAAAQABAAACAkQBADs=", "base64");
const response = (data = png, mime = "image/png") => ({ status: 200, data, headers: { "content-type": mime } });

async function fixture(t, useProxy = false) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-avatar-unit-"));
  const dir = path.join(dataDir, "avatars");
  const vault = createMemoryVault();
  const state = { time: Date.now(), calls: [], profile: { email, picture }, respond: () => response() };
  fs.writeFileSync(path.join(dataDir, "accounts.json"), JSON.stringify({
    version: 1, accounts: [{ id, email, picture, hasRefreshToken: true }],
  }));
  await vault.set(id, JSON.stringify({ accessToken: "fixture", tokenExpiryMs: state.time + 86400000 }));
  function open() {
    return createAntigravityAccounts({
      dataDir, vault, now: () => state.time,
      oauthExperimentalEnabled: true,
      httpRequest: useProxy ? undefined : async req => {
        if (req.responseType === "buffer") {
          state.calls.push(req);
          return state.respond(req);
        }
        if (req.url.includes("userinfo")) return { status: 200, data: state.profile };
        return { status: 200, data: {} };
      },
      runAgy: () => { throw new Error("unexpected CLI"); },
    });
  }
  state.manager = open();
  state.names = () => fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  state.file = () => path.join(dir, state.names()[0]);
  state.get = () => state.manager.getAvatar(id);
  state.restart = async () => { await state.manager.close(); state.manager = open(); };
  state.refresh = async profile => {
    state.profile = { email, ...profile };
    return state.manager.refreshAccountQuota(id, { refreshProfile: true });
  };
  t.after(async () => {
    await state.manager.close();
    await vault.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return state;
}

test("default avatar transport establishes the system proxy tunnel and keeps image bytes intact", async t => {
  const tunnel = { destroy() {} };
  let connects = 0, wire = "";
  t.mock.method(systemProxy, "withSystemProxyEnvAsync", async () => ({ HTTPS_PROXY: "http://proxy.invalid:3128" }));
  t.mock.method(net.Socket.prototype, "connect", () => assert.fail("unexpected direct connection"));
  t.mock.method(http, "request", options => {
    assert.equal(options.method, "CONNECT");
    assert.equal(options.hostname, "proxy.invalid");
    assert.equal(options.path, "lh3.googleusercontent.com:443");
    connects++;
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => req.emit("connect", { statusCode: 200 }, tunnel));
    return req;
  });
  t.mock.method(tls, "connect", options => {
    assert.equal(options.socket, tunnel);
    assert.equal(options.servername, "lh3.googleusercontent.com");
    return new Duplex({
      read() {},
      write(chunk, _, done) {
        wire += chunk;
        done();
        if (wire.includes("\r\n\r\n")) {
          this.push("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: image/png\r\nContent-Length: " + png.length + "\r\n\r\n");
          this.push(png);
          this.push(null);
        }
      },
    });
  });
  const f = await fixture(t, true);
  assert.deepEqual((await f.get()).bytes, png);
  assert.equal(connects, 1);
  assert.match(wire, /^GET \/a\/fixture-avatar=s72\?picture=private-marker HTTP\/1\.1/);
  assert.doesNotMatch(wire, /authorization|cookie|referer/i);
});

test("only HTTPS Google profile hosts are eligible and URL credentials are forbidden", () => {
  assert.equal(profilePicture(picture), picture);
  assert.equal(profilePicture(second), second);
  for (const url of [
    "http://lh3.googleusercontent.com/a", "https://user@lh3.googleusercontent.com/a",
    "https://lh3.googleusercontent.com@127.0.0.1/", "https://lh3.googleusercontent.com:8443/a",
    "https://lh3.googleusercontent.com.evil.invalid/", "https://lh3.googleusercontent.com./",
    "https://drive.googleusercontent.com/a", "https://lh3.googleusercontent.com\\@host/a",
    "https://lh3.googleusercontent.com/a\n", picture + "#ref", picture + "a".repeat(1024),
    "https://[::1]/", "data:image/png;base64,YWJj", "", {}, null,
  ]) assert.equal(profilePicture(url), null);
});

test("bytes must match a permitted MIME and byte limit, failed attempts do not populate the cache", async t => {
  const f = await fixture(t);
  for (const bad of [
    response(Buffer.from("<svg onload='alert(1)'></svg>"), "image/svg+xml"),
    response(Buffer.from("<html>rate limit</html>")), response(png, "text/html"),
    response(gif, "image/jpeg"), response(png, "image/png,image/jpeg"), response("utf8"),
    response(Buffer.alloc(0)), response(Buffer.concat([png, Buffer.alloc(1024 * 1024)])),
    { ...response(), status: 206 }, { ...response(), headers: {} },
  ]) {
    f.respond = () => bad;
    await assert.rejects(f.get(), { statusCode: 502, code: "AVATAR_INVALID" });
    assert.deepEqual(f.names(), []);
  }
  f.respond = () => response(gif, "IMAGE/GIF; charset=binary");
  assert.equal((await f.get()).mime, "image/gif");
});

test("JPEG and WebP signatures survive binary transport and disk reload with the same MIME", async t => {
  const f = await fixture(t);
  for (const [mime, bytes] of [
    ["image/jpeg", Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex")],
    ["image/webp", Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64")],
  ]) {
    f.respond = () => response(bytes, mime);
    assert.equal((await f.get()).mime, mime);
    await f.restart();
    const loaded = await f.get();
    assert.equal(loaded.mime, mime);
    assert.deepEqual(loaded.bytes, bytes);
    f.time += 6 * 3600000;
  }
  assert.equal(f.calls.length, 2);
});

test("simultaneous views share a download, restart reuses disk and neither level extends the disk TTL", async t => {
  const f = await fixture(t);
  const views = await Promise.all(Array.from({ length: 12 }, () => f.get()));
  assert.ok(views.every(x => x.bytes.equals(png)));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, picture);
  assert.equal(f.calls[0].timeoutMs, 8000);
  assert.equal(f.names().length, 1);
  assert.match(f.names()[0], /^[a-f0-9]{64}\.bin$/);
  const saved = fs.readFileSync(f.file());
  assert.ok(!saved.includes("private-marker") && !saved.includes(email));
  await f.restart();
  f.time += 6 * 3600000 - 1;
  f.respond = () => response(gif, "image/gif");
  assert.deepEqual((await f.get()).bytes, png);
  assert.equal(f.calls.length, 1);
  f.time++;
  assert.deepEqual((await f.get()).bytes, gif);
  assert.equal(f.calls.length, 2);
  assert.equal(f.names().length, 1);
});

test("an unsafe cache directory disables disk reads and writes without breaking display or account removal", async t => {
  const f = await fixture(t);
  const lstat = fs.promises.lstat;
  let checks = 0;
  t.mock.method(fs.promises, "lstat", async (file, ...args) => {
    if (path.basename(file) !== "avatars") return lstat(file, ...args);
    checks++;
    return { isSymbolicLink: () => true, isDirectory: () => true };
  });
  const warnings = t.mock.method(process, "emitWarning", () => {});
  assert.deepEqual((await f.get()).bytes, png);
  assert.deepEqual((await f.get()).bytes, png);
  assert.equal(f.calls.length, 1);
  await f.manager.removeAccount(id);
  assert.ok(checks >= 3);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[1].code, "AVATAR_CACHE_IO");
  assert.deepEqual(f.names(), []);
});

test("memory expires in ten minutes, corrupted and future disk entries are not trusted", async t => {
  const f = await fixture(t);
  await f.get();
  const raw = fs.readFileSync(f.file());
  raw[raw.length - 1] ^= 1;
  fs.writeFileSync(f.file(), raw);
  f.time += 599999;
  assert.deepEqual((await f.get()).bytes, png);
  assert.equal(f.calls.length, 1);
  f.time++;
  await f.get();
  assert.equal(f.calls.length, 2);
  f.time -= 60000;
  await f.get();
  assert.equal(f.calls.length, 3);
});

test("changing a profile or removing it invalidates both caches, omitted fields keep the current photo", async t => {
  const f = await fixture(t);
  await f.get();
  assert.equal((await f.refresh({})).picture, picture);
  assert.equal(f.names().length, 1);
  assert.equal((await f.refresh({ picture: second })).picture, second);
  assert.deepEqual(f.names(), []);
  f.respond = () => response(gif, "image/gif");
  assert.deepEqual((await f.get()).bytes, gif);
  assert.equal(f.calls[1].url, second);
  assert.equal((await f.refresh({ picture: null })).avatarUrl, null);
  await assert.rejects(f.get(), { code: "AVATAR_NOT_FOUND" });
  assert.deepEqual(f.names(), []);
  await f.refresh({ picture });
  await f.get();
  assert.equal(f.calls.length, 3);
  await f.manager.removeAccount(id);
  assert.deepEqual(f.names(), []);
  await assert.rejects(f.get(), { code: "ACCOUNT_NOT_FOUND" });
});

test("changing the photo during a download discards the old response even if the transport ignores abort", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  f.respond = ({ signal }) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(response()), { once: true });
    started.resolve();
  });
  const rejected = assert.rejects(f.get(), { code: "AVATAR_NOT_FOUND" });
  await started.promise;
  await f.refresh({ picture: second });
  await rejected;
  assert.deepEqual(f.names(), []);
  f.respond = () => response(gif, "image/gif");
  assert.deepEqual((await f.get()).bytes, gif);
  assert.equal(f.calls.length, 2);
});

test("closing the account service cancels pending shared requests", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers();
  f.respond = ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    started.resolve();
  });
  const both = Promise.allSettled([f.get(), f.get()]);
  await started.promise;
  await f.manager.close();
  assert.equal(f.calls.length, 1);
  for (const result of await both) assert.equal(result.reason.code, "AVATAR_NOT_FOUND");
  await assert.rejects(f.get(), { code: "ACCOUNTS_CLOSED" });
  assert.deepEqual(f.names(), []);
});
