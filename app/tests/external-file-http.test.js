"use strict";
// Only the local HTTP dispatcher is real. Neither relay method touches disk or starts an app.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createAppServer } = require("../lib/http");

const route = "/api/sessions/child_1/open-external-file";
const file = { project: "D:/project", messageId: "m1", path: "C:/synthetic/桌面/核对 01.xlsx", target: "default" };

async function fixture(t) {
  const calls = [];
  const relay = {
    _backendServices: { synthetic: true },
    async openSessionExternalFile(id, body) {
      calls.push(["external", id, body]);
      if (id === "stale") throw Object.assign(new Error("会话项目已变更"), { statusCode: 409 });
      return { ok: true, target: body.target, launchObserved: true };
    },
    async openSessionProjectPath(id, body) { calls.push(["workspace", id, body]); return { ok: true }; },
  };
  const server = createAppServer({ relay, port: 0, noModelCalls: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const origin = "http://127.0.0.1:" + port;
  function request({ method = "POST", path = route, from = origin, headers = {}, body = file } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, method, path, headers: {
        "Content-Type": "application/json; charset=utf-8", ...(from && { Origin: from }), ...headers,
      } }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", part => { text += part; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject);
      req.end(method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body));
    });
  }
  return { calls, request };
}

test("external document opens and reveals preserve the session, path and intent independently of workspace opens", async t => {
  const { calls, request } = await fixture(t);
  const reveal = { ...file, target: "explorer" };
  for (const body of [file, reveal]) {
    const response = await request({ body, headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.text), { ok: true, target: body.target, launchObserved: true });
  }
  const workspace = { target: "explorer", path: "docs/report.xlsx" };
  assert.equal((await request({ path: "/api/sessions/child_1/open", body: workspace })).status, 200);
  assert.deepEqual(calls, [["external", "child_1", file], ["external", "child_1", reveal], ["workspace", "child_1", workspace]]);
});

test("external file route rejects nonlocal, ambiguous and malformed requests before dispatch", async t => {
  const { calls, request } = await fixture(t);
  for (const [input, status] of [
    [{ from: null }, 403],
    [{ from: "http://127.0.0.1:1" }, 403],
    [{ from: "http://127.0.0.1:1", headers: { Host: "127.0.0.1:1" } }, 403],
    [{ headers: { "Sec-Fetch-Site": "cross-site" } }, 403],
    [{ method: "GET" }, 405],
    [{ path: route + "?target=default" }, 400],
    [{ path: route.replace("child_1", "child%2Fparent") }, 400],
    [{ path: route.replace("child_1", "child%ZZ") }, 400],
    [{ headers: { "Content-Type": "text/plain" } }, 415],
    [{ headers: { "Content-Type": "application/jsonp" } }, 415],
    [{ body: "{" }, 400],
    [{ body: { ...file, path: "x".repeat(32 * 1024) } }, 413],
  ]) {
    assert.equal((await request(input)).status, status, JSON.stringify(input).slice(0, 160));
    assert.equal(calls.length, 0);
  }
});

test("external file errors propagate without a retry through the project opener", async t => {
  const { calls, request } = await fixture(t);
  const response = await request({ path: route.replace("child_1", "stale") });
  assert.equal(response.status, 409);
  assert.deepEqual(JSON.parse(response.text), { error: "会话项目已变更" });
  assert.deepEqual(calls, [["external", "stale", file]]);
});
