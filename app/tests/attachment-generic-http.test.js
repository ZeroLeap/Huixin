"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mh-file-http-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project);
  const scanner = { peek: () => [], status: () => ({ scanning: false }), subscribe: () => () => {},
    scan: async () => [], scanHarnessesAsync: async () => [], close: async () => {} };
  const relay = createRelay({
    dataDir: path.join(root, "data"), noModelCalls: true, engineScanner: scanner, harnessScanner: scanner,
    skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: createMemoryVault(),
    nativeHistory: { home: root }, libraryHome: root, artifactTimer: false,
    schedules: { timer: false }, projectMenu: { timer: false },
  });
  const server = createAppServer({ relay, publicDir: project, port: 0, noModelCalls: true });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await relay.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^mh-file-http-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const session = relay.createSession({ project, engine: "codex" });
  const upload = (name, mime, bytes, headers) => fetch(origin + "/api/sessions/" + session.id + "/attachments", {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ name, mime, data: bytes.toString("base64") }),
  });
  const download = (id, headers) => fetch(origin + "/api/files/" + id, { headers });
  return { relay, session, upload, download };
}

test("HTTP accepts a 25 MiB PDF as base64 and returns a named download without interpreting its content", async t => {
  const { upload, download } = await fixture(t);
  const bytes = Buffer.alloc(25 * 1024 * 1024);
  bytes.write("%PDF-1.7\n");
  bytes.write("\n%%EOF", bytes.length - 6);
  const name = "发票🚀.pdf";
  const response = await upload(name, "application/pdf", bytes);
  const file = await response.json();
  assert.equal(response.status, 201, file.error);
  assert.equal(file.kind, "file");
  assert.equal(file.bytes, bytes.length);
  assert.equal(file.absPath, undefined);
  const result = await download(file.id);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-type"), "application/octet-stream");
  assert.equal(result.headers.get("content-length"), String(bytes.length));
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.equal(result.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("content-disposition"), `attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent(name)}`);
  assert.ok(bytes.equals(Buffer.from(await result.arrayBuffer())));
});

test("HTTP independently enforces decoded file and image sizes below the JSON body limit", async t => {
  const { upload, session, relay } = await fixture(t);
  for (const [name, mime, limit] of [["oversized.pdf", "application/pdf", 25], ["oversized.png", "image/png", 4]]) {
    const bytes = Buffer.alloc(limit * 1024 * 1024 + 1);
    if (mime === "image/png") png.copy(bytes);
    const result = await upload(name, mime, bytes);
    assert.equal(result.status, 400);
    assert.match((await result.json()).error, new RegExp(limit + "MB"));
    assert.equal(session.draftAttachments.length, 0);
    assert.deepEqual(Object.keys(relay.files.index), []);
    assert.deepEqual(fs.readdirSync(relay.files.dir), []);
  }
});

test("HTTP preserves private image previews and limits inline code to plain text", async t => {
  const { upload, download } = await fixture(t);
  const image = await (await upload("pixel.png", "image/png", png)).json();
  const preview = await download(image.id);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "image/png");
  assert.equal(preview.headers.get("content-disposition"), "inline");
  assert.equal(preview.headers.get("cache-control"), "private, max-age=3600, immutable");
  assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
  const etag = preview.headers.get("etag");
  assert.ok(etag);
  const cached = await download(image.id, { "If-None-Match": etag });
  assert.equal(cached.status, 304);
  assert.equal(cached.headers.get("x-content-type-options"), "nosniff");
  const code = Buffer.from("<script>/* synthetic */</script>");
  const text = await (await upload("index.html", "text/html", code)).json();
  const result = await download(text.id);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(result.headers.get("content-disposition"), "inline");
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), code);
});

test("HTTP attachment requests preserve origin checks and reject non-attachment identifiers", async t => {
  const { session, upload, download } = await fixture(t);
  const blocked = await upload("image.png", "image/png", png, { Origin: "http://127.0.0.1:1" });
  assert.equal(blocked.status, 403);
  await blocked.arrayBuffer();
  assert.equal(session.draftAttachments.length, 0);
  for (const id of ["__proto__", "constructor", "..%2Fstate.json", "a_0000000000000000"]) {
    const missing = await download(id);
    assert.equal(missing.status, 404, id);
    await missing.arrayBuffer();
  }
});

test("HTTP never renders an untrusted binary MIME or forwards unsafe filename characters", async t => {
  const { relay, upload, download } = await fixture(t);
  const file = await (await upload("note.txt", "text/plain", Buffer.from("<html>synthetic</html>"))).json();
  // Simulate legacy metadata instead of relying on a current upload to accept a bad name.
  Object.assign(relay.files.get(file.id), {
    kind: "file", mime: "text/html", name: '..\\foo/bad"\r\n\u0000\u202e\ud800.pdf',
  });
  const result = await download(file.id);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-type"), "application/octet-stream");
  const header = result.headers.get("content-disposition");
  assert.match(header, /^attachment; filename="[^"\\/]*"; filename\*=UTF-8''/);
  const filename = decodeURIComponent(header.split("UTF-8''")[1]);
  assert.doesNotMatch(filename, /[\x00-\x1f"\\/\u202e]/);
  assert.match(filename, /\.pdf$/);
  await result.arrayBuffer();
});

test("HTTP attachment reads reject changed content and extra hard links", async t => {
  const { relay, upload, download } = await fixture(t);
  const file = await (await upload("sample.pdf", "application/pdf", Buffer.from("%PDF-1.7\n%%EOF"))).json();
  assert.equal(file.kind, "file");
  const target = relay.files.absPath(file.id);
  fs.writeFileSync(target, "%PDF-1.6\n%%EOF");
  const changed = await download(file.id);
  assert.equal(changed.status, 409);
  await changed.arrayBuffer();
  const image = await (await upload("pixel.png", "image/png", png)).json();
  const original = relay.files.absPath(image.id);
  fs.linkSync(original, path.join(path.dirname(original), "synthetic-link"));
  const linked = await download(image.id);
  assert.equal(linked.status, 400);
  await linked.arrayBuffer();
});
