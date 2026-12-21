"use strict";
// Real local HTTP and synthetic files only. No player, engines or user history.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const { readProjectFile, TREE_LIMITS, mp4Header } = require("../lib/workspace-files");

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-video-test-"));
  const project = path.join(dir, "project"), nativeRoot = path.join(dir, "native");
  fs.mkdirSync(project); fs.mkdirSync(nativeRoot);
  fs.writeFileSync(path.join(nativeRoot, "rollout-video.jsonl"), [
    { type: "session_meta", payload: { id: "video-fixture", cwd: project, timestamp: "2026-12-10T00:00:00Z" } },
    { type: "event_msg", payload: { type: "agent_message", message: "片段 1.mp4" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const name = "片段 1.mp4", file = path.join(project, name);
  const bytes = Buffer.alloc(TREE_LIMITS.maxTextBytes + 37, 127);
  bytes.writeUInt32BE(20); bytes.write("ftypisom", 4); bytes.writeUInt32BE(0, 12); bytes.write("mp42", 16);
  bytes.writeUInt32BE(bytes.length - 20, 20); bytes.write("mdat", 24); bytes.write("tail", bytes.length - 4);
  fs.writeFileSync(file, bytes);
  const scanner = { peek: () => [], status: () => ({}), subscribe: () => () => {}, close: async () => {}, scan: async () => { throw Error("NO_SCAN"); } };
  const relay = createRelay({ dataDir: path.join(dir, "data"), noModelCalls: true, engineScanner: scanner, harnessScanner: scanner,
    skillRoots: [], mcpSources: [], libraryHome: path.join(dir, "home"), modelSourceVault: createMemoryVault(), integrationEnv: {},
    nativeHistory: { home: path.join(dir, "home"), roots: { codex: [nativeRoot], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] }, cacheMs: 0 },
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, createCodex: () => { throw Error("NO_ENGINE"); } });
  const server = createAppServer({ relay, port: 0, noModelCalls: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await relay.close();
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.match(path.basename(dir), /^mh-video-test-/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  const list = await (await fetch(origin + "/api/native-sessions")).json();
  const source = origin + "/api/native-sessions/" + list.items[0].id;
  const owner = (await (await fetch(source + "/reference", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" })).json()).session.id;
  const revision = (await (await fetch(source + "/messages")).json()).sourceRevision;
  const regular = origin + "/api/sessions/" + owner + "/file?path=" + encodeURIComponent(name);
  const native = source + "/file?" + new URLSearchParams({ path: name, ownerSessionId: owner, sourceRevision: revision });
  return { file, name, bytes, project, regular, native, revision };
}

test("large MP4 metadata and seekable bytes work for regular and bound native sessions", async t => {
  const { regular, native, bytes, name } = await fixture(t);
  for (const url of [regular, native]) {
    const info = await (await fetch(url)).json();
    assert.equal(info.kind, "video"); assert.equal(info.mime, "video/mp4"); assert.equal(info.path, name);
    assert.equal(info.size, bytes.length); assert.match(info.revision, /^[a-f0-9]{64}$/);
    assert.equal(info.body, undefined); assert.equal(info.text, undefined);
    const raw = url + "&raw=1&videoRevision=" + info.revision;
    for (const [range, start, end] of [["bytes=0-31", 0, 31], ["bytes=-4", bytes.length - 4, bytes.length - 1],
      ["bytes=2097152-", 2097152, bytes.length - 1], ["bytes=2097152-9999999", 2097152, bytes.length - 1]]) {
      const res = await fetch(raw, { headers: { range } });
      assert.equal(res.status, 206); assert.equal(res.headers.get("accept-ranges"), "bytes");
      assert.equal(res.headers.get("content-range"), "bytes " + start + "-" + end + "/" + bytes.length);
      assert.equal(res.headers.get("content-length"), String(end + 1 - start));
      assert.equal(res.headers.get("content-type"), "video/mp4"); assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(start, end + 1));
    }
    const whole = await fetch(raw);
    assert.equal(whole.status, 200); assert.deepEqual(Buffer.from(await whole.arrayBuffer()), bytes);
    for (const range of ["bytes=-0", "bytes=-", "bytes=9-1", "bytes=0-1,4-5", "bytes=99999999-"]) {
      const res = await fetch(raw, { headers: { range } });
      assert.equal(res.status, 416); assert.equal(res.headers.get("content-range"), "bytes */" + bytes.length);
    }
  }
});

test("video playback requires the current revision, origin and native binding on every request", async t => {
  const { regular, native, revision, file, bytes } = await fixture(t);
  const info = await (await fetch(regular)).json(), suffix = "&raw=1&videoRevision=" + info.revision;
  for (const url of [regular, native]) {
    assert.equal((await fetch(url + "&raw=1")).status, 409);
    assert.equal((await fetch(url + "&videoRevision=" + info.revision)).status, 400);
    assert.equal((await fetch(url + suffix + "&videoRevision=" + info.revision)).status, 400);
    assert.equal((await fetch(url + suffix, { headers: { origin: "https://foreign.invalid" } })).status, 403);
  }
  assert.equal((await fetch(native.replace(revision, "0".repeat(64)) + suffix)).status, 409);
  fs.writeFileSync(file, bytes.subarray(0, -5));
  assert.equal((await fetch(regular + suffix)).status, 409);
  assert.equal((await fetch(native + suffix)).status, 409);
});

test("MP4 extension alone cannot evade file limits, location checks or in-flight change checks", async t => {
  const { project, file, name, bytes } = await fixture(t);
  fs.writeFileSync(path.join(project, "fake.mp4"), Buffer.alloc(bytes.length, 65));
  fs.writeFileSync(path.join(project, "large.txt"), bytes);
  for (const other of ["large.txt", "fake.mp4"]) {
    assert.throws(() => readProjectFile(project, other), { statusCode: 413 });
    assert.throws(() => readProjectFile(project, other, { raw: true }), { statusCode: 415 });
  }
  assert.throws(() => readProjectFile(project, "../movie.mp4"), { statusCode: 400 });
  assert.throws(() => readProjectFile(project, ".git/movie.mp4"), { statusCode: 403 });
  const source = readProjectFile(project, name, { raw: true });
  const stream = source.videoBytes(0, bytes.length - 1);
  assert.ok((await stream.next()).value.length < bytes.length);
  fs.truncateSync(file, 100);
  await assert.rejects(stream.next(), { statusCode: 409 });
  fs.linkSync(file, path.join(project, "alias.mp4"));
  assert.throws(() => readProjectFile(project, name), { statusCode: 403 });
});

test("MP4 recognition checks compatible brands, fragmented media, box lengths and unrelated image containers", () => {
  const header = (major, compatible, atom) => {
    const head = Buffer.alloc(32);
    head.writeUInt32BE(20); head.write("ftyp" + major, 4); head.write(compatible, 16);
    head.writeUInt32BE(12, 20); head.write(atom, 24);
    return head;
  };
  const accepts = head => mp4Header("clip.MP4", head, head.length);
  assert.equal(accepts(header("MSNV", "mp42", "pdin")), true);
  assert.equal(accepts(header("iso6", "dash", "moof")), true);
  assert.equal(accepts(header("MSNV", "isom", "mdat")), true);
  for (const major of ["avif", "avis", "heic", "mif1", "M4A "]) assert.equal(accepts(header(major, "isom", "mdat")), false);
  assert.equal(accepts(header("xxxx", "yyyy", "mdat")), false);
  assert.equal(accepts(header("isom", "mp42", "xxxx")), false);
  const invalid = header("isom", "mp42", "mdat");
  invalid.writeUInt32BE(99, 20);
  assert.equal(accepts(invalid), false);
  invalid.writeUInt32BE(1, 20);
  assert.equal(accepts(invalid), false);
  invalid.writeUInt32BE(0, 20);
  assert.equal(accepts(invalid), true);
  assert.equal(mp4Header("clip.txt", invalid, invalid.length), false);
});

test("large text preview pages are versioned for both regular and bound native projects", async t => {
  const { regular, native, project, revision } = await fixture(t);
  const text = "中文\n".repeat(320000);
  fs.writeFileSync(path.join(project, "preview.md"), text);
  for (const endpoint of [regular, native]) {
    const url = new URL(endpoint);
    url.searchParams.set("path", "preview.md");
    assert.equal((await fetch(url)).status, 413);
    const preview = url + "&preview=1";
    const first = await fetch(preview);
    assert.equal(first.status, 200);
    const info = await first.json();
    assert.equal(info.kind, "text"); assert.equal(info.page.offset, 0); assert.equal(info.revision, undefined);
    assert.equal(info.size, Buffer.byteLength(text)); assert.match(info.previewRevision, /^[a-f0-9]{64}$/);
    const next = "&offset=" + info.page.nextOffset + "&previewRevision=" + info.previewRevision;
    const second = await fetch(preview + next);
    assert.equal(second.status, 200);
    const page = await second.json();
    assert.equal(page.page.offset, info.page.end); assert.equal(page.previewRevision, info.previewRevision);
    assert.equal(info.text + page.text, Buffer.from(text).subarray(0, page.page.end).toString("utf8"));
    for (const query of [next, "&preview=0", "&preview=1&raw=1", "&preview=1&preview=1",
      "&preview=1&offset=2", "&preview=1" + next + "&offset=0", "&preview=1&previewRevision=oops"]) {
      assert.equal((await fetch(url + query)).status, 400, query);
    }
    assert.equal((await fetch(preview + next.replace(info.previewRevision, "0".repeat(64)))).status, 409);
    assert.equal((await fetch(preview + next, { headers: { origin: "https://foreign.invalid" } })).status, 403);
    if (endpoint === native) assert.equal((await fetch(preview.replace(revision, "0".repeat(64)) + next)).status, 409);
    assert.equal((await (await fetch(endpoint + "&preview=1")).json()).kind, "video");
  }
});
