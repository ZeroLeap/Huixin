"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("path");
const childProcess = require("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = () => { throw Error("ATTACHMENT_FIXTURE_NO_REAL_PROCESS:" + name); };
}
globalThis.fetch = () => { throw Error("ATTACHMENT_FIXTURE_NO_EXTERNAL_FETCH"); };
const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { classify, buildCodexInput, buildGrokPrompt, createAttachmentStore, assertAttachmentLimits } = require("../lib/attachments");

function removeOwned(dir, prefix) {
  const absolute = path.resolve(dir);
  assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
  assert.ok(path.basename(absolute).startsWith("agent-relay-app-" + prefix + "-"));
  fs.rmSync(absolute, { recursive: true, force: true });
}

test("classification separates native vision from common documents, media, archives and source files", () => {
  for (const ext of "txt csv tsv sql vue svelte php swift lua graphql proto srt vtt diff patch".split(" ")) {
    assert.equal(classify("a." + ext, "").kind, "text", ext);
  }
  for (const ext of ["jpeg", "JPG", "png", "webp"]) assert.equal(classify("a." + ext, "").kind, "image", ext);
  for (const ext of ("pdf doc docx xls xlsx ppt pptx rtf odt ods odp epub gif bmp ico tif tiff avif heic heif " +
    "mp3 wav m4a ogg flac aac mp4 mov mkv webm avi zip tar gz tgz 7z rar").split(" ")) {
    const info = classify("a." + ext.toUpperCase(), "text/plain");
    assert.equal(info.kind, "file", ext);
    assert.notEqual(info.mime, "text/plain", ext);
  }
  assert.deepEqual(classify("x.bin", ""), { kind: "file", mime: "application/octet-stream" });
});

test("non-UTF8 and NUL text stays byte-exact, safe storage suffixes and receipts survive a restart", async t => {
  const dir = tmpDir("file-meta"), store = createAttachmentStore(dir);
  t.after(() => removeOwned(dir, "file-meta"));
  const data = Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0xd6, 0xd0, 0xce, 0xc4])]);
  const body = { sessionId: "s", name: "../test\\表格.CSV", data, clientRequestId: "table" };
  const uploaded = store.add(body);
  assert.equal(uploaded.name, "表格.CSV");
  assert.equal(uploaded.kind, "file");
  assert.ok(!("storageExt" in uploaded || "absPath" in uploaded));
  const loaded = createAttachmentStore(dir);
  assert.deepEqual(loaded.add(body), uploaded);
  assert.equal(loaded.readText(uploaded.id), "");
  assert.deepEqual(await loaded.readBufferAsync(uploaded.id), data);
  assert.equal(loaded.absPath(uploaded.id), path.join(loaded.dir, uploaded.id + ".csv"));
  for (const [name, ext] of [["a.pdf", ".pdf"], ["a.XLSX", ".xlsx"], ["a.txt", ".txt"], ["x.pdf.exe", ".bin"], ["x.lnk", ".bin"]]) {
    const item = loaded.add({ sessionId: "s", name, data: Buffer.from([0, 65]) });
    assert.equal(item.kind, "file");
    assert.equal(loaded.absPath(item.id), path.join(loaded.dir, item.id + ext));
    loaded.remove(item.id, "s");
  }
  assert.deepEqual(fs.readdirSync(loaded.dir), [uploaded.id + ".csv"]);
  loaded.index[uploaded.id].storageExt = "/../../unsafe.pdf";
  assert.throws(() => loaded.absPath(uploaded.id), { statusCode: 409 });
  assert.throws(() => loaded.remove(uploaded.id, "s"), { statusCode: 409 });
});

test("general file and native vision quotas are enforced independently before attachment IO", t => {
  const MiB = 1024 * 1024;
  const file = bytes => ({ kind: "file", bytes }), img = bytes => ({ kind: "image", bytes });
  const files = [file(512 * MiB), file(500 * MiB), ...Array(3).fill(img(4 * MiB))];
  assert.doesNotThrow(() => assertAttachmentLimits(files));
  assert.throws(() => assertAttachmentLimits([...files, file(1)]), /1GB/);
  assert.throws(() => assertAttachmentLimits([file(512 * MiB + 1)]), /512MB/);
  assert.throws(() => assertAttachmentLimits([img(4 * MiB + 1)]), /4MB/);
  assert.throws(() => assertAttachmentLimits([...files.slice(2), img(1)]), /12MB/);
  const dir = tmpDir("native-cap"), store = createAttachmentStore(dir);
  t.after(() => removeOwned(dir, "native-cap"));
  const batch = [], add = name => store.add({ sessionId: "s", name, data: "YQ==", currentIds: batch });
  for (let i = 0; i < 8; i++) batch.push(add("img.png").id);
  assert.throws(() => add("ninth.jpg"), /8 个图片/);
  assert.equal(add("doc.pdf").kind, "file");
  assert.throws(() => store.add({ sessionId: "s", name: "bad.pdf", data: "YWJj@@==" }), /编码/);
  assert.equal(fs.readdirSync(store.dir).length, 9);
});

test("codex input stays text-only by default and can add localImage", () => {
  const plain = buildCodexInput("hi", []);
  assert.deepEqual(plain, [{ type: "text", text: "hi" }]);
  const withImg = buildCodexInput("hi", [{ kind: "image", absPath: "D:\\\\data\\\\files\\\\a1", name: "a.png" }]);
  assert.equal(withImg[0].type, "text");
  assert.equal(withImg[1].type, "localImage");
  assert.equal(withImg[1].path, "D:\\\\data\\\\files\\\\a1");
  assert.equal(Object.prototype.hasOwnProperty.call(withImg[1], "summary"), false);
});

test("grok prompt uses resource for text attachments", () => {
  const prompt = buildGrokPrompt("ask", [{
    kind: "text",
    name: "note.txt",
    mime: "text/plain",
    absPath: "D:\\\\data\\\\files\\\\t1",
    text: "hello file",
  }]);
  assert.equal(prompt[0].type, "text");
  assert.equal(prompt[1].type, "text");
  assert.match(prompt[1].text, /note\.txt/);
  assert.equal(prompt[2].type, "resource");
  assert.match(prompt[2].resource.uri, /^file:/);
  assert.equal(prompt[2].resource.text, "hello file");
});

test("quota counts current draft not historical uploads", t => {
  const dataDir = tmpDir("quota"), store = createAttachmentStore(dataDir);
  t.after(() => removeOwned(dataDir, "quota"));
  for (let i = 0; i < 12; i += 1) {
    store.add({ sessionId: "s", name: "a.txt", mime: "text/plain", data: Buffer.from("x").toString("base64"), currentIds: [] });
  }
  const next = store.add({ sessionId: "s", name: "b.txt", mime: "text/plain", data: Buffer.from("y").toString("base64"), currentIds: [] });
  assert.ok(next.id);
  const draft = [];
  for (let i = 0; i < 12; i += 1) {
    draft.push(store.add({ sessionId: "s2", name: "c.txt", mime: "text/plain", data: Buffer.from("z").toString("base64"), currentIds: draft }).id);
  }
  assert.throws(
    () => store.add({ sessionId: "s2", name: "d.txt", mime: "text/plain", data: Buffer.from("w").toString("base64"), currentIds: draft }),
    /一次最多 12/
  );
});

test("relay send uses native input/prompt and grok image rejection preserves staged bytes and draft", async t => {
  const dataDir = tmpDir("att");
  const home = path.join(dataDir, "empty-home"), vault = createMemoryVault(), grokAdapters = [];
  vault.get = async () => { throw Error("ATTACHMENT_FIXTURE_NO_CREDENTIAL_READ"); };
  const files = createAttachmentStore(dataDir);
  const adapter = {
    turns: [],
    prompts: [],
    async start() {},
    async initialize() {},
    async close() { return { cleanupVerified: true, processExitConfirmed: true }; },
    async threadStart() { return { thread: { id: "thr_1" } }; },
    async runTurn(p) { this.turns.push(p); return { status: "completed", completed: { status: "completed" }, text: "ok", turnId: "u1" }; },
    async sessionNew() { return { sessionId: "sess_1" }; },
    pickAuthMethod() { return null; },
    async sessionPrompt(p) { this.prompts.push(p); return { stopReason: "end_turn", text: "ok" }; },
  };
  const relay = createRelay({
    dataDir,
    artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
    libraryHome: home, skillRoots: [], mcpSources: [], integrationEnv: {}, modelSourceVault: vault,
    resolveEngines: () => [],
    harnessScanner: { peek: () => [], scanHarnessesAsync: async () => [], subscribe: () => () => {},
      status: () => ({ scanning: false }), readLocalAuthAsync: async () => ({ status: "unknown" }), async close() {} },
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    managedBrowserOptions: { profileRoot: path.join(dataDir, "browser-profile") },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    attachments: files,
    createCodex: (opts) => {
      adapter.onEvent = opts.onEvent;
      adapter.onApproval = opts.onApproval;
      return adapter;
    },
    createGrok: (opts) => {
      const grok = { ...adapter, turns: [], prompts: [], onEvent: opts.onEvent, onPermission: opts.onPermission,
        initializeResult: { agentCapabilities: { promptCapabilities: { image: false, embeddedContext: true } } } };
      grokAdapters.push(grok); return grok;
    },
  });
  t.after(async () => { await relay.close(); removeOwned(dataDir, "att"); });
  relay.patchSettings({ autoCollectArtifacts: false });
  fs.mkdirSync(path.join(dataDir, "proj"));
  const s = relay.createSession({ project: path.join(dataDir, "proj"), engine: "codex" });
  const txt = relay.addAttachment(s.id, { name: "a.txt", mime: "text/plain", data: Buffer.from("abc").toString("base64") });
  await relay.send(s.id, "see file", { attachments: [txt.id] });
  const captured = adapter.turns[0];
  assert.equal(captured.text, "see file");
  assert.equal(captured.summary, "auto");
  assert.equal(captured.input[0].type, "text");
  assert.equal(captured.input[1].type, "text");
  assert.match(captured.input[1].text, /abc/);
  assert.equal(Object.prototype.hasOwnProperty.call(captured.input.find((p) => p.type === "localImage") || {}, "summary"), false);

  const g = relay.createSession({ project: path.join(dataDir, "proj"), engine: "grok" });
  relay.patchSession(g.id, { draft: "SYNTHETIC_IMAGE_DRAFT" });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  const staged = relay.addAttachment(g.id, { name: "x.png", mime: "image/png", data: png.toString("base64") });
  assert.equal(grokAdapters.length, 0, "staging does not start an ACP handshake");
  await assert.rejects(relay.send(g.id, "look", { attachments: [staged.id] }), error => error.statusCode === 400 && /图片/.test(error.message));
  assert.equal(grokAdapters.length, 1); assert.equal(grokAdapters[0].prompts.length, 0);
  assert.equal(g.draft, "SYNTHETIC_IMAGE_DRAFT");
  assert.deepEqual(g.draftAttachments.map(file => file.id), [staged.id]);
  assert.deepEqual(files.readBuffer(staged.id), png);
  await relay.send(g.id, "plain", { attachments: [] });
  assert.equal(grokAdapters.at(-1).prompts[0].text, "plain");
  assert.equal(grokAdapters.at(-1).prompts[0].prompt[0].type, "text");
});
