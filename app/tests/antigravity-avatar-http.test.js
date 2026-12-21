"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { createAntigravityAccounts } = require("../lib/antigravity-accounts");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

const route = "/api/antigravity/accounts";
const alice = { id: "ag_1111111111111111", picture: "https://lh3.googleusercontent.com/a/test-alice" };
const bob = { id: "ag_2222222222222222", picture: "https://lh4.googleusercontent.com/a/test-bob" };
const noPicture = { id: "ag_3333333333333333", picture: null };
const invalid = { id: "ag_4444444444444444", picture: "https://lh3.googleusercontent.com.example.test/a/test" };
const avatar = account => route + "/" + account.id + "/avatar";
// Two distinct 1x1 RGB PNGs make cross-account cache hits observable.
const red = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z88PAAMuAR4H/mxtAAAAAElFTkSuQmCC", "base64");
const blue = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg5/8PAAFOAR5wyFMeAAAAAElFTkSuQmCC", "base64");

async function fixture(t, respond) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-avatar-http-"));
  fs.writeFileSync(path.join(dataDir, "accounts.json"), JSON.stringify({
    version: 1, activeAccountId: alice.id, accounts: [alice, bob, noPicture, invalid],
  }));
  const calls = [];
  const manager = createAntigravityAccounts({
    dataDir, vault: createMemoryVault(),
    async httpRequest(request) {
      calls.push(request);
      if (respond) return respond(request);
      return {
        status: 200,
        headers: { "content-type": "image/png", "set-cookie": "remote=fixture", "x-private": "internal" },
        data: request.url === alice.picture ? red : blue,
      };
    },
  });
  const server = createAppServer({
    relay: { _backendServices: true, antigravityAccounts: manager }, port: 0, noModelCalls: true,
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await manager.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  // Send exact Fetch Metadata headers, including the no-Origin image request.
  function get(pathname, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.get(base + pathname, { headers, agent: false }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.once("error", reject);
        res.once("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.once("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("avatar request timed out")));
    });
  }
  return { base, calls, get };
}

test("account list advertises only local avatar paths for valid saved pictures", async t => {
  const { calls, get } = await fixture(t);
  const result = await get(route);
  assert.equal(result.status, 200);
  const { accounts } = JSON.parse(result.body);
  assert.deepEqual(accounts.map(a => a.avatarUrl), [avatar(alice), avatar(bob), null, null]);
  assert.equal(accounts[0].picture, alice.picture);
  assert.equal(accounts[3].picture, null);
  const MH = { esc: String };
  const ui = fs.readFileSync(path.join(__dirname, "../../v05/js/antigravity-accounts-ui.js"), "utf8");
  vm.runInNewContext(ui, { window: { MH } });
  const html = MH.agyAccounts.renderAvatar(accounts[0]);
  assert.ok(html.includes('src="' + avatar(alice) + '"'));
  assert.doesNotMatch(html, /googleusercontent/);
  assert.doesNotMatch(MH.agyAccounts.renderAvatar(accounts[2]), /<img/);
  for (const account of [noPicture, invalid, { id: "ag_5555555555555555" }]) {
    assert.equal((await get(avatar(account))).status, 404);
  }
  assert.equal(calls.length, 0);
});

test("same-origin avatar GET preserves image bytes, isolates accounts and does not relay caller or upstream headers", async t => {
  const { base, calls, get } = await fixture(t);
  const result = await get(avatar(alice), {
    "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "image",
    Authorization: "Bearer fixture-secret", Cookie: "sample=fixture-secret", Referer: base + "/fixture-secret",
  });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, red);
  assert.equal(result.headers["content-type"], "image/png");
  assert.equal(result.headers["x-content-type-options"], "nosniff");
  assert.equal(result.headers["cross-origin-resource-policy"], "same-origin");
  assert.match(result.headers["cache-control"], /\bprivate\b/i);
  assert.equal(result.headers["set-cookie"], undefined);
  assert.equal(result.headers["x-private"], undefined);
  assert.deepEqual((await get(avatar(bob), { Origin: base })).body, blue);
  assert.deepEqual((await get(avatar(alice))).body, red);
  assert.equal((await get(avatar(alice), { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.deepEqual(calls.map(req => req.url), [alice.picture, bob.picture]);
  for (const req of calls) {
    assert.equal(req.method || "GET", "GET");
    assert.equal(req.body ?? null, null);
    assert.equal(req.responseType, "buffer");
    assert.ok(req.maxBytes > 0 && req.maxBytes <= 1024 * 1024);
    assert.doesNotMatch(JSON.stringify(req.headers).toLowerCase(), /authorization|cookie|referer|fixture-secret/);
  }
});

test("avatar GET rejects caller-supplied targets and cross-origin requests before any download", async t => {
  const { calls, get } = await fixture(t);
  const local = avatar(alice);
  assert.equal((await get(local + "?url=" + encodeURIComponent(bob.picture))).status, 400);
  for (const headers of [
    { Origin: "https://example.test" }, { Origin: "http://127.0.0.1:1" },
    { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" },
  ]) {
    assert.equal((await get(local, headers)).status, 403);
  }
  assert.equal(calls.length, 0);
});

test("avatar GET reports unavailable and timed-out upstreams without leaking diagnostics or redirecting", async t => {
  const { calls, get } = await fixture(t, ({ url }) => {
    if (url === alice.picture) return {
      status: 302, headers: { location: "https://example.test/private-marker" }, data: Buffer.from("private-marker"),
    };
    throw Object.assign(new Error("private-marker " + url), { code: "TIMEOUT" });
  });
  for (const [account, status] of [[alice, 502], [bob, 504]]) {
    const result = await get(avatar(account));
    assert.equal(result.status, status);
    assert.equal(result.headers.location, undefined);
    assert.doesNotMatch(result.body.toString(), /private-marker|googleusercontent|example\.test/);
  }
  assert.deepEqual(calls.map(req => req.url), [alice.picture, bob.picture]);
});
