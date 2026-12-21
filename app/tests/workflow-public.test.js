"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { publicWorkflow } = require("../lib/backend-services");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { tmpDir, waitUntil } = require("./helpers");

function workflow(extra = {}) {
  return {
    id: "wf_public", sessionId: "parent", name: "Research", goal: "Compare approaches", teamId: "team_research",
    status: "paused", currentStep: 1, error: "", createdAt: "2026-10-14T04:00:00.000Z", updatedAt: "2026-10-14T04:00:01.000Z",
    steps: [{ id: "step_a", engine: "codex", role: "Researcher", title: "First approach", text: "Research", status: "pending" }],
    ...extra,
  };
}

function run(id = "pg_first", extra = {}) {
  return {
    id, group: "research", stepIds: ["step_a", "step_b"], fanoutMessageId: `fanout_${id}`,
    contextText: "PRIVATE_CONTEXT_SNAPSHOT", fileIds: ["PRIVATE_FILE_ID"], privateExtra: "PRIVATE_EXTRA",
    ...extra,
  };
}

function assertRun(pub, expected) {
  assert.deepEqual(Object.keys(pub).sort(), ["id", "group", "stepIds", "fanoutMessageId"].sort());
  assert.deepEqual(pub, {
    id: expected.id, group: expected.group, stepIds: expected.stepIds, fanoutMessageId: expected.fanoutMessageId,
  });
}

test("publicWorkflow provides parallel defaults for a historical workflow without groups", () => {
  const wf = workflow();
  wf.requestFingerprint = "private-idempotency-fingerprint";
  const pub = publicWorkflow(wf);
  assert.deepEqual(pub.parallelRuns, []);
  assert.equal(pub.activeGroupId, null);
  assert.equal(pub.pendingParallelResult, null);
  assert.equal(Object.hasOwn(wf, "parallelRuns"), false, "serialization leaves stored historical data unchanged");
});

test("publicWorkflow exposes the active parallel run without leaking its context or files", () => {
  const rec = run();
  const pub = publicWorkflow(workflow({ status: "running", parallelRuns: [rec], activeGroupId: rec.id }));
  assert.equal(pub.activeGroupId, rec.id);
  assert.equal(pub.pendingParallelResult, null);
  assertRun(pub.parallelRuns[0], rec);
  for (const marker of ["PRIVATE_CONTEXT_SNAPSHOT", "PRIVATE_FILE_ID", "PRIVATE_EXTRA"]) assert.equal(JSON.stringify(pub).includes(marker), false);
});

test("publicWorkflow exposes a completed group awaiting the next step", () => {
  const rec = run();
  const pub = publicWorkflow(workflow({ parallelRuns: [rec], activeGroupId: null, pendingParallelResult: rec.id }));
  assert.equal(pub.activeGroupId, null);
  assert.equal(pub.pendingParallelResult, rec.id);
  assertRun(pub.parallelRuns[0], rec);
});

test("publicWorkflow preserves both runs when the same group is retried", () => {
  const first = run("pg_first");
  const retry = run("pg_retry");
  const pub = publicWorkflow(workflow({ parallelRuns: [first, retry], activeGroupId: retry.id }));
  assert.deepEqual(pub.parallelRuns.map((item) => item.id), [first.id, retry.id]);
  assert.deepEqual(pub.parallelRuns.map((item) => item.group), ["research", "research"]);
  assert.equal(pub.activeGroupId, retry.id);
  assertRun(pub.parallelRuns[0], first);
  assertRun(pub.parallelRuns[1], retry);
});

test("publicWorkflow returns detached parallel records and step id arrays", () => {
  const original = run();
  const wf = workflow({ parallelRuns: [original], activeGroupId: original.id });
  const pub = publicWorkflow(wf);
  pub.parallelRuns[0].id = "client_modified";
  pub.parallelRuns[0].stepIds.push("client_step");
  pub.parallelRuns.push(run("client_run"));
  assert.equal(wf.parallelRuns.length, 1);
  assert.equal(original.id, "pg_first");
  assert.deepEqual(original.stepIds, ["step_a", "step_b"]);
});

test("publicWorkflow retains the existing workflow and step fields", () => {
  const wf = workflow();
  const pub = publicWorkflow(wf);
  const { parallelRuns, activeGroupId, pendingParallelResult, ...existing } = pub;
  assert.deepEqual(existing, {
    id: wf.id, sessionId: wf.sessionId, name: wf.name, goal: wf.goal, teamId: wf.teamId, status: wf.status,
    clientRequestId: null, attachments: [], references: [], skillNames: [], mcpServerNames: [],
    steps: [{ id: "step_a", engine: "codex", role: "Researcher", title: "First approach", group: null, sessionId: null,
      model: null, effort: null, executionMode: null, text: "Research", taskId: null, status: "pending", error: "" }],
    currentStep: 1, error: "", createdAt: wf.createdAt, updatedAt: wf.updatedAt,
  });
  assert.equal(Object.hasOwn(pub, "requestFingerprint"), false);
  assert.equal(publicWorkflow(null), null);
});

function request(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body));
    const headers = { Host: `127.0.0.1:${port}` };
    if (payload) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = payload.length; }
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try { resolve({ status: res.statusCode, json: JSON.parse(text), text }); }
        catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("isolated workflow HTTP request timed out")));
    req.end(payload || undefined);
  });
}

async function setupHttp(t) {
  const dataDir = tmpDir("workflow-public-http");
  const relay = createRelay({
    dataDir, noModelCalls: true, resolveEngines: () => [], artifactTimer: false, schedules: { timer: false },
    createCodex() { throw new Error("workflow HTTP fixture must never construct a CLI adapter"); },
    createGrok() { throw new Error("workflow HTTP fixture must never construct a CLI adapter"); },
    harnessScanner: {
      peek: () => [], status: () => ({ scanning: false, scannedAt: null }),
      scanHarnessesAsync: async () => [], subscribe: () => () => {}, async close() {},
    },
  });
  const parent = relay.createSession({ project: dataDir, engine: "codex" });
  const server = createAppServer({ relay, port: 0, noModelCalls: true, publicDir: path.join(__dirname, "..", "public") });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    const absolute = path.resolve(dataDir);
    const relative = path.relative(path.resolve(os.tmpdir()), absolute);
    assert.ok(relative && !relative.startsWith("..") && !path.isAbsolute(relative));
    assert.match(path.basename(absolute), /^agent-relay-app-workflow-public-http-/);
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  assert.notEqual(port, 8787); assert.notEqual(port, 8797);
  return { dataDir, relay, parent, server, port };
}

test("workflow list, detail, session list and state HTTP endpoints publish the same safe fields", async (t) => {
  const h = await setupHttp(t);
  const first = run("pg_first");
  const retry = run("pg_retry");
  const wf = workflow({ sessionId: h.parent.id, parallelRuns: [first, retry], activeGroupId: retry.id, pendingParallelResult: first.id });
  h.relay.store.state.workflows[wf.id] = wf;
  const historical = workflow({ id: "wf_historical", sessionId: h.parent.id });
  h.relay.store.state.workflows[historical.id] = historical;
  for (const route of ["/api/workflows", `/api/workflows/${wf.id}`, `/api/sessions/${h.parent.id}/workflows`, "/api/state"]) {
    const response = await request(h.port, "GET", route);
    assert.equal(response.status, 200, route);
    const workflows = response.json.workflows && (Array.isArray(response.json.workflows)
      ? response.json.workflows : Object.values(response.json.workflows));
    const pub = workflows ? workflows.find((item) => item.id === wf.id) : response.json;
    assert.equal(pub.activeGroupId, retry.id, route);
    assert.equal(pub.pendingParallelResult, first.id, route);
    assert.equal(pub.parallelRuns.length, 2, route);
    assertRun(pub.parallelRuns[0], first);
    assertRun(pub.parallelRuns[1], retry);
    for (const marker of ["PRIVATE_CONTEXT_SNAPSHOT", "PRIVATE_FILE_ID", "PRIVATE_EXTRA"]) assert.equal(response.text.includes(marker), false, route);
    if (workflows) {
      const old = workflows.find((item) => item.id === historical.id);
      assert.deepEqual(old.parallelRuns, []);
      assert.equal(old.activeGroupId, null);
      assert.equal(old.pendingParallelResult, null);
    }
  }
  assert.equal(h.relay.store.state.workflows[wf.id], wf, "public state leaves the stored workflow object in place");
  assert.equal(wf.parallelRuns[0].contextText, "PRIVATE_CONTEXT_SNAPSHOT", "serialization preserves private context used by later steps");
  assert.deepEqual(wf.parallelRuns[0].fileIds, ["PRIVATE_FILE_ID"]);
  const snapshot = h.relay.snapshot();
  assert.equal(Array.isArray(snapshot.workflows), false, "state keeps its existing workflow map shape");
  snapshot.workflows[wf.id].parallelRuns[0].stepIds.push("client_modified");
  assert.deepEqual(wf.parallelRuns[0].stepIds, ["step_a", "step_b"]);
});

test("workflow HTTP mutations and session SSE use the safe parallel projection", async (t) => {
  const h = await setupHttp(t);
  const rec = run();
  const wf = workflow({ sessionId: h.parent.id, currentStep: 0, parallelRuns: [rec], pendingParallelResult: rec.id });
  h.relay.store.state.workflows[wf.id] = wf;
  const events = [];
  let pending = "";
  const req = http.get({ hostname: "127.0.0.1", port: h.port, path: `/api/sessions/${h.parent.id}/events`, headers: { Host: `127.0.0.1:${h.port}` } }, (res) => {
    assert.equal(res.statusCode, 200);
    res.setEncoding("utf8");
    res.on("data", (chunk) => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        const block = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const data = block.split("\n").find((line) => line.startsWith("data: "));
        if (data) events.push({ event: block.split("\n").find((line) => line.startsWith("event: "))?.slice(7), data: JSON.parse(data.slice(6)) });
      }
    });
  });
  req.on("error", () => {});
  t.after(() => req.destroy());
  await waitUntil(() => events.some((event) => event.event === "session"), 2000);
  const response = await request(h.port, "PATCH", `/api/workflows/${wf.id}/steps/0`, { title: "Edited title" });
  assert.equal(response.status, 200);
  assertRun(response.json.workflow.parallelRuns[0], rec);
  assert.equal(response.json.workflow.pendingParallelResult, rec.id);
  await waitUntil(() => events.some((event) => event.event === "workflow"), 2000);
  const pushed = events.find((event) => event.event === "workflow").data.workflow;
  assert.equal(pushed.steps[0].title, "Edited title");
  assert.equal(pushed.activeGroupId, null);
  assert.equal(pushed.pendingParallelResult, rec.id);
  assertRun(pushed.parallelRuns[0], rec);
  for (const marker of ["PRIVATE_CONTEXT_SNAPSHOT", "PRIVATE_FILE_ID", "PRIVATE_EXTRA"]) assert.equal(JSON.stringify(pushed).includes(marker), false);
  req.destroy();
});
