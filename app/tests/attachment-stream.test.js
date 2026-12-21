"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { waitUntil } = require("./helpers");

const MiB = 1024 * 1024, size = 25 * MiB + 1;
const name = "素材 01 + 50%.mp4";
const header = Buffer.from("000000186674797069736f6d0000020069736f6d6d703432000000006d646174", "hex");
header.writeUInt32BE(size - 24, 24);
const block = Buffer.alloc(256 * 1024, 0x5a);

// Stream just over the old JSON limit without materializing the whole video in the test.
async function* movie(last = 1, afterHeader) {
  yield header;
  if (afterHeader) await afterHeader();
  for (let left = size - header.length - 1; left > 0; left -= block.length) {
    yield block.subarray(0, Math.min(left, block.length));
  }
  yield Buffer.from([last]);
}

async function digest(chunks) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
}

async function fixture(t, fakeSend = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mh-attachment-stream-"));
  const project = path.join(home, "project"), calls = [];
  fs.mkdirSync(project);
  const scanner = { peek: () => [], commandFor: () => null, subscribe: () => () => {}, status: () => ({}),
    scan: async () => [], scanHarnessesAsync: async () => [], close: async () => {} };
  const relay = createRelay({
    dataDir: path.join(home, "data"), libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {},
    modelSourceVault: createMemoryVault(), engineScanner: scanner, harnessScanner: scanner,
    nativeHistory: { home, roots: { codex: [], claude: [] } }, artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false }, git: { run: async () => ({ ok: false }) },
    noModelCalls: !fakeSend, createCodex: () => ({
      async start() {}, async initialize() {}, async threadStart() { return { thread: { id: "fake" } }; },
      async close() { return { cleanupVerified: true, processExitConfirmed: true }; },
      async runTurn(p) {
        calls.push(p);
        return { status: "completed", completed: { status: "completed" }, text: "done", turnId: "turn" };
      },
    }),
  });
  relay.store.state.settings.autoCollectArtifacts = false;
  const server = createAppServer({ relay, publicDir: project, port: 0, noModelCalls: true });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(path.dirname(path.resolve(home)), path.resolve(os.tmpdir()));
    assert.match(path.basename(home), /^mh-attachment-stream-/);
    fs.rmSync(home, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const session = relay.createSession({ project, engine: "codex" });
  const url = origin + "/api/sessions/" + session.id + "/attachments";
  const headers = { Origin: origin, "Content-Type": "application/octet-stream", "Content-Length": String(size),
    "X-MH-File-Name": encodeURIComponent(name), "X-MH-File-Type": encodeURIComponent("video/mp4"),
    "X-MH-Upload-Id": "stream-upload-1" };
  const upload = async (body = movie(), expectedStatus = 201) => {
    const response = await fetch(url, { method: "POST", headers, body, duplex: "half" });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, data.error);
    return data;
  };
  return { relay, session, calls, url, origin, headers, upload };
}

test("streamed MP4 commits once, verifies the full body on retry and supports bounded downloads", async t => {
  const { relay, session, upload, origin } = await fixture(t);
  relay.files.readBuffer = relay.files.readBufferAsync = () => assert.fail("unexpected whole-file read");
  const [file, retry] = await Promise.all([upload(), upload()]);
  assert.deepEqual(retry, file);
  assert.match(file.id, /^a_[a-f0-9]{16}$/);
  assert.deepEqual(file, { id: file.id, name, kind: "file", mime: "video/mp4", bytes: size, preview: "/api/files/" + file.id });
  const expected = await digest(movie());
  assert.equal(relay.files.get(file.id).sha256, expected);
  assert.equal(path.extname(relay.files.absPath(file.id)), ".mp4");
  await upload(movie(2), 409);
  assert.deepEqual(session.draftAttachments, [file]);
  assert.deepEqual(Object.keys(relay.files.index), [file.id]);
  assert.deepEqual(fs.readdirSync(relay.files.dir), [file.id + ".mp4"]);

  const download = range => fetch(origin + file.preview, { headers: range ? { Range: range } : {} });
  const all = await download();
  assert.equal(all.status, 200);
  assert.equal(all.headers.get("content-length"), String(size));
  assert.equal(all.headers.get("content-type"), "application/octet-stream");
  assert.match(all.headers.get("content-disposition"), /^attachment;/);
  assert.equal(all.headers.get("x-content-type-options"), "nosniff");
  assert.equal(all.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(all.headers.get("accept-ranges"), "bytes");
  assert.equal(await digest(all.body), expected);
  const suffix = await download("bytes=-3");
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), `bytes ${size - 3}-${size - 1}/${size}`);
  assert.equal(suffix.headers.get("content-length"), "3");
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), Buffer.from([0x5a, 0x5a, 1]));
  const invalid = await download(`bytes=${size}-`);
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get("content-range"), "bytes */" + size);
  await invalid.arrayBuffer();
  const preview = await fetch(origin + file.preview + "?video=1", { headers: { Range: "bytes=0-31" } });
  assert.equal(preview.status, 206);
  assert.equal(preview.headers.get("content-type"), "video/mp4");
  assert.match(preview.headers.get("content-disposition"), /^inline\b/);
  assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.equal(preview.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), header);
  const duplicate = await fetch(origin + file.preview + "?video=1&video=1");
  assert.equal(duplicate.status, 400);
  await duplicate.arrayBuffer();
});

test("renaming a document to .mp4 cannot opt into inline video playback", async t => {
  const { relay, session, origin } = await fixture(t);
  const file = relay.addAttachment(session.id, { name, mime: "video/mp4",
    data: Buffer.from("<!doctype html><title>synthetic document</title>").toString("base64") });
  const res = await fetch(origin + file.preview + "?video=1");
  assert.equal(res.status, 415);
  await res.arrayBuffer();
});

test("large attachments are delivered by path and rejected after a same-length edit", async t => {
  const { relay, session, calls, upload, origin } = await fixture(t, true);
  const file = await upload(), target = relay.files.absPath(file.id);
  relay.files.readBuffer = relay.files.readBufferAsync = () => assert.fail("unexpected whole-file read");
  await relay.send(session.id, "inspect movie", { attachments: [file.id] });
  assert.equal(session.messages.at(-1).status, "completed", session.messages.at(-1).error);
  assert.equal(calls.length, 1);
  const input = calls[0].input?.filter(item => item.type === "text").map(item => item.text).join("\n") || calls[0].text;
  assert.ok(input.includes(JSON.stringify(target)));
  assert.ok(input.length < 128 * 1024);
  assert.deepEqual(await upload(), file);
  assert.deepEqual(session.draftAttachments, []);

  const fd = fs.openSync(target, "r+");
  try { fs.writeSync(fd, Buffer.from([2]), 0, 1, size - 1); } finally { fs.closeSync(fd); }
  const changed = await fetch(origin + file.preview, { headers: { Range: "bytes=0-7" } });
  assert.equal(changed.status, 409);
  await changed.arrayBuffer();
  await relay.send(session.id, "inspect again", { attachments: [file.id] });
  assert.equal(calls.length, 1);
  assert.equal(session.messages.at(-1).deliveryState, "not_delivered");
});

test("binary upload rejects bad origins, metadata, image sizes and oversized bodies before reading", async t => {
  const { relay, session, url, headers } = await fixture(t);
  // Send headers only, so a 512 MiB + 1 rejection must occur without waiting for the payload.
  const status = extra => new Promise((resolve, reject) => {
    const fields = { ...headers, ...extra };
    if (fields["Transfer-Encoding"]) delete fields["Content-Length"];
    const req = http.request(url, { method: "POST", headers: fields, agent: false }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode));
    });
    req.once("error", reject);
    req.setTimeout(5000, () => req.destroy(Error("server waited for a disallowed body")));
    req.end();
  });
  assert.equal(await status({ Origin: "http://127.0.0.1:1" }), 403);
  assert.equal(await status({ Origin: "" }), 403);
  assert.equal(await status({ "Transfer-Encoding": "chunked" }), 411);
  assert.equal(await status({ "Content-Encoding": "gzip" }), 415);
  assert.equal(await status({ "X-MH-Upload-Id": "bad id" }), 400);
  assert.equal(await status({ "X-MH-File-Name": "bad%zz" }), 400);
  assert.equal(await status({ "X-MH-File-Name": encodeURIComponent("folder/movie.mp4") }), 400);
  assert.equal(await status({ "Content-Length": String(25 * MiB) }), 400);
  assert.equal(await status({ "Content-Length": String(512 * MiB + 1) }), 413);
  assert.equal(await status({ "X-MH-File-Name": "large.png", "X-MH-File-Type": encodeURIComponent("image/png") }), 400);
  assert.deepEqual(session.draftAttachments, []);
  assert.deepEqual(Object.keys(relay.files.index), []);
  assert.deepEqual(fs.readdirSync(relay.files.dir), []);
});

test("aborted upload cleans its partial file without publishing an index entry or consuming its ID", async t => {
  const { relay, session, url, headers, upload } = await fixture(t);
  const req = http.request(url, { method: "POST", headers, agent: false });
  req.once("error", err => assert.equal(err.code, "ECONNRESET"));
  try {
    req.write(header);
    await waitUntil(() => fs.readdirSync(relay.files.dir).length === 1, 5000);
    assert.deepEqual(Object.keys(relay.files.index), []);
    assert.deepEqual(session.draftAttachments, []);
  } finally { req.destroy(); }
  await waitUntil(() => fs.readdirSync(relay.files.dir).length === 0, 5000);
  assert.equal(relay.files.uploadReceipt(session.id, headers["X-MH-Upload-Id"]), null);
  const file = await upload();
  assert.deepEqual(session.draftAttachments, [file]);
});

test("a previously small upload replaced by a large file is refused before any whole-file read", async t => {
  const { relay, session } = await fixture(t);
  const file = relay.addAttachment(session.id, { name: "tiny.bin", data: "YQ==" });
  fs.truncateSync(relay.files.absPath(file.id), size);
  const original = fs.openSync;
  t.mock.method(fs, "openSync", function (target, ...args) {
    assert.notEqual(target, relay.files.absPath(file.id));
    return original(target, ...args);
  });
  assert.throws(() => relay.files.readBuffer(file.id), { statusCode: 409 });
  t.mock.method(fs.promises, "open", () => assert.fail("should reject during stat"));
  await assert.rejects(relay.files.readBufferAsync(file.id), { statusCode: 409 });
  t.mock.restoreAll();
});

test("removing an upload cancels its in-flight retry and cannot resurrect a draft file", async t => {
  const { relay, session, upload } = await fixture(t);
  const first = await upload();
  await upload(movie(1, async () => {
    await waitUntil(() => fs.readdirSync(relay.files.dir).length === 2, 5000);
    relay.removeAttachment(session.id, first.id);
  }), 409);
  assert.deepEqual(session.draftAttachments, []);
  assert.deepEqual(Object.keys(relay.files.index), []);
  assert.deepEqual(fs.readdirSync(relay.files.dir), []);
});

test("stream commit rechecks the draft when a simultaneous JSON upload takes the last slot", async t => {
  const { relay, session, url, origin, headers, upload } = await fixture(t);
  const small = { name: "note.txt", mime: "text/plain", data: "YWJj" };
  for (let i = 0; i < 11; i++) relay.addAttachment(session.id, small);
  const body = movie(1, async () => {
    await waitUntil(() => fs.readdirSync(relay.files.dir).length === 12, 5000);
    const response = await fetch(url, { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(small) });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).name, small.name);
  });
  const rejected = await upload(body, 400);
  assert.match(rejected.error, /12/);
  assert.equal(session.draftAttachments.length, 12);
  assert.ok(session.draftAttachments.every(file => file.name === small.name));
  assert.equal(Object.keys(relay.files.index).length, 12);
  assert.equal(fs.readdirSync(relay.files.dir).length, 12);
  assert.equal(relay.files.uploadReceipt(session.id, headers["X-MH-Upload-Id"]), null);
});
