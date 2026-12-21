"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createAppServer } = require("../lib/http");

async function fixture(t) {
  const seen = [], state = { status: "ready", enabled: true, generation: "generation-a" };
  const manager = {
    state: () => state,
    async action(id, body) { seen.push({ id, body }); return { accepted: true }; },
    async frame(id, generation) {
      seen.push({ id, generation });
      return { mimeType: "image/png", data: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64") };
    },
  };
  // No relay, scanner, filesystem, credentials, native engine or browser is created.
  const relay = { _backendServices: { synthetic: true }, managedBrowser: manager,
    assertSessionContentAvailable(id) { if (id !== "session-a") throw Object.assign(Error("missing"), { statusCode: 404 }); } };
  const server = createAppServer({ relay, port: 0 });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`, route = "/api/sessions/session-a/browser";
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  async function request(suffix = "", init = {}) {
    const res = await fetch(origin + route + suffix, { ...init, headers: { Origin: origin, "Content-Type": "application/json", ...init.headers } });
    const bytes = Buffer.from(await res.arrayBuffer());
    return { status: res.status, headers: res.headers, bytes };
  }
  const action = body => ({ method: "POST", body: JSON.stringify(body) });
  return { seen, state, manager, request, action };
}

test("browser HTTP refuses foreign origins and cross-site reads before calling the manager", async t => {
  const f = await fixture(t);
  for (const suffix of ["", "/frame?generation=generation-a"]) {
    assert.equal((await f.request(suffix, { headers: { Origin: "http://foreign.invalid" } })).status, 403);
    assert.equal((await f.request(suffix, { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  }
  assert.equal((await f.request("/action", { ...f.action({ op: "close" }), headers: { Origin: "" } })).status, 403);
  assert.deepEqual(f.seen, []);
});

test("browser HTTP requires rendered generation and document identity before element actions", async t => {
  const f = await fixture(t);
  for (const body of [{ op: "snapshot" }, { op: "navigate", args: { url: "http://127.0.0.1/" } },
    { op: "click", expectedGeneration: "generation-a" },
    { op: "type", expectedGeneration: "generation-a", expectedDocument: "" }]) {
    assert.equal((await f.request("/action", f.action(body))).status, 400);
  }
  assert.deepEqual(f.seen, []);
  const body = { op: "type", args: { selector: "#input", text: "synthetic" }, expectedGeneration: "generation-a", expectedDocument: "document-a" };
  assert.equal((await f.request("/action", f.action(body))).status, 200);
  assert.deepEqual(f.seen, [{ id: "session-a", body }]);
});

test("browser frame HTTP binds generation and rejects ambiguous queries or non-PNG data", async t => {
  const f = await fixture(t);
  for (const suffix of ["/frame", "/frame?generation=a&generation=b", "/frame?generation=a&rev=1-0", "/frame?generation=a&token=synthetic"]) {
    assert.equal((await f.request(suffix)).status, 400);
  }
  assert.deepEqual(f.seen, []);
  const res = await f.request("/frame?generation=generation-a&rev=123");
  assert.equal(res.status, 200); assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy"), /sandbox/);
  assert.deepEqual(f.seen, [{ id: "session-a", generation: "generation-a" }]);
  f.manager.frame = async () => ({ mimeType: "image/png", data: Buffer.from("not a PNG").toString("base64") });
  assert.equal((await f.request("/frame?generation=generation-a")).status, 502);
});
