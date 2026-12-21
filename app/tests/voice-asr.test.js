"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const { createAppServer } = require("../lib/http");
const { voiceError } = require("../lib/voice-errors");
const { MODEL_FILES } = require("../lib/voice-install");
const { createLocalSherpa } = require("../lib/voice-local-sherpa");

// Real loopback HTTP and WebSocket connections. Every external effect (including
// the Windows credential store) is replaced before the first request.
async function fixture(t, noModelCalls = false) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "huixin-voice-"));
  const vault = new Map();
  const keyring = {
    async writeGenericCredential({ targetName, blobBase64 }) {
      vault.set(targetName, blobBase64);
      return { ok: true };
    },
    async readGenericCredential(target) {
      return { ok: true, found: vault.has(target), blobBase64: vault.get(target) };
    },
    async deleteGenericCredential(target) {
      return { ok: true, deleted: vault.delete(target) };
    },
  };
  const calls = [];
  const provider = {
    async test(params) {
      calls.push(params);
      return { ok: true, latencyMs: 12 };
    },
    async transcribe(params) {
      calls.push(params);
      return { ok: true, provider: "openai-compat", model: params.model, text: "测试", durationMs: 30 };
    },
  };
  const state = { installed: false, running: false, installJob: null };
  const streams = new EventEmitter();
  const local = {
    status: () => ({ ...state }),
    install(mirror) {
      calls.push(mirror);
      state.installJob = { state: "downloading", percent: 17 };
    },
    async cancel() { state.installJob = null; },
    async start(config) {
      calls.push(config);
      state.running = true;
    },
    async stop() { state.running = false; },
    async uninstall() { state.installed = false; },
    active: 0,
    openStream({ onMessage, onClose }) {
      local.active++;
      const stream = {
        send(data) { streams.emit("send", data); },
        close() { local.active--; streams.emit("closed"); },
      };
      streams.emit("opened", { onMessage, onClose });
      return stream;
    },
    closed: 0,
    async close() { local.closed++; },
  };

  const f = { dataDir, vault, keyring, provider, calls, local, state, streams };
  const connections = new Set();
  t.after(async () => {
    for (const socket of connections) socket.destroy();
    if (f.server?.listening) await f.server[Symbol.asyncDispose]();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  f.start = async () => {
    const relay = { _backendServices: {}, store: { dataDir } };
    f.server = createAppServer({
      relay, port: 0, noModelCalls, publicDir: path.join(dataDir, "public"), voiceOptions: { local, keyring, provider },
    });
    f.server.on("connection", socket => {
      connections.add(socket);
      socket.on("close", () => connections.delete(socket));
    });
    f.server.listen(0, "127.0.0.1");
    await once(f.server, "listening");
    f.port = f.server.address().port;
    f.origin = "http://127.0.0.1:" + f.port;
  };
  await f.start();
  f.request = (method, route, body, headers = {}, expected = 200) => new Promise((resolve, reject) => {
    const data = body === undefined || Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1", port: f.port, method, path: "/api/voice/" + route, agent: false,
      headers: {
        ...(method === "GET" || headers.Origin === null ? {} : { Origin: f.origin }),
        ...(data ? { "Content-Type": Buffer.isBuffer(body) ? "audio/wav" : "application/json" } : {}),
        ...Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== null)),
      },
      signal: AbortSignal.timeout(5000),
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        try {
          const text = Buffer.concat(chunks).toString("utf8");
          assert.equal(res.statusCode, expected, method + " " + route + " " + text);
          resolve(res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : text);
        } catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.on("upgrade", (_, socket) => {
      socket.destroy();
      reject(new Error("Unexpected upgrade for " + route));
    });
    req.end(data);
  });
  return f;
}

test("voice requests require the actual loopback host and same-origin page before any side effects", async t => {
  const f = await fixture(t);
  const other = "127.0.0.1:" + (f.port === 5149 ? 5150 : 5149);
  const upgrade = {
    Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
  };
  for (const headers of [
    { Origin: null },
    { Origin: "null" },
    { Origin: "http://" + other },
    { Host: other, Origin: "http://" + other },
    { Origin: f.origin, "Sec-Fetch-Site": "cross-site" },
    { Host: "example.invalid", Origin: "http://example.invalid" },
  ]) {
    await f.request("POST", "local/install", {}, headers, 403);
    await f.request("GET", "stream", undefined, { ...upgrade, ...headers }, 403);
  }
  await f.request("GET", "config", undefined, { Origin: "http://" + other }, 403);
  await f.request("POST", "local/install", {}, { "Content-Type": "text/plain" }, 415);
  assert.deepEqual(f.calls, []);
  assert.equal(f.local.active, 0);
});

test("offline defaults, settings validation and local plugin lifecycle match the settings panel", async t => {
  const f = await fixture(t);
  const { config, presets, localStatus } = await f.request("GET", "config");
  assert.equal(config.provider, "sherpa-paraformer");
  assert.equal(config.enabled, true);
  assert.equal(config.local.runtimeVersion, "v2.0.4");
  assert.equal(config.local.modelId, "streaming-paraformer-bilingual-zh-en-int8");
  assert.equal(config.openai.hasApiKey, false);
  const roundTrip = await f.request("PUT", "config", { ...config,
    openai: { ...config.openai, destinationId: "untrusted", hasApiKey: true } });
  assert.deepEqual(roundTrip.config, config);
  assert.equal(localStatus.installed, false);
  assert.ok(presets.some(p => p.id === "whisper-local"));
  for (const local of [{ numThreads: 0 }, { numThreads: 9 }, { idleShutdownMinutes: -1 },
    { idleShutdownMinutes: 1441 }, { mirror: "https://example.invalid" }]) {
    await f.request("PUT", "config", { local }, {}, 400);
  }
  const saved = await f.request("PUT", "config", { local: { numThreads: 4, idleShutdownMinutes: 0 } });
  assert.equal(saved.config.local.idleShutdownMinutes, 0);
  assert.equal(saved.config.local.numThreads, 4);
  const action = async (name, data = {}) => (await f.request("POST", "local/" + name, data)).localStatus;
  assert.equal((await action("install", { mirror: "hf-mirror" })).installJob.state, "downloading");
  assert.deepEqual(f.calls, ["hf-mirror"]);
  assert.equal((await f.request("GET", "local/status")).localStatus.installJob.percent, 17);
  assert.equal((await action("cancel")).installJob, null);
  f.state.installed = true;
  assert.equal((await action("start")).running, true);
  assert.equal(f.calls.at(-1).numThreads, 4);
  assert.equal((await f.request("POST", "test", {})).ok, true);
  assert.equal((await action("stop")).running, false);
  assert.equal((await action("uninstall")).installed, false);
});

const openai = { preset: "custom", baseUrl: "https://asr.example.test/v1", model: "test-asr" };

test("UI-only mode blocks local inference and remote recordings before any key lookup", async t => {
  const f = await fixture(t, true);
  await f.request("POST", "local/start", {}, {}, 403);
  await f.request("GET", "stream", undefined, { Origin: f.origin, Connection: "Upgrade", Upgrade: "websocket",
    "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64") }, 403);
  await f.request("PUT", "config", { provider: "openai-compat", openai: { ...openai, apiKey: "synthetic-voice-key" } });
  f.keyring.readGenericCredential = () => { f.calls.push("keyring"); };
  await f.request("POST", "test", {}, {}, 403);
  await f.request("POST", "transcribe", wav(1644), {}, 403);
  assert.deepEqual(f.calls, []);
});

test("rejected WebSocket upgrades cannot hold server shutdown open", async t => {
  const f = await fixture(t);
  const socket = require("node:net").connect({ host: "127.0.0.1", port: f.port, allowHalfOpen: true });
  t.after(() => socket.destroy());
  const signal = AbortSignal.timeout(2500);
  const response = once(socket, "data", { signal });
  socket.write("GET /api/voice/stream HTTP/1.1\r\nHost: 127.0.0.1:" + f.port +
    "\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
  assert.match(String((await response)[0]), /^HTTP\/1\.1 403/);
  const closed = once(f.server, "close", { signal });
  f.server.close();
  await closed;
});

test("concurrent partial updates preserve unrelated fields after reopening the server", async t => {
  const f = await fixture(t);
  await Promise.all([
    f.request("PUT", "config", { triggerMode: "hold", local: { numThreads: 3 } }),
    f.request("PUT", "config", { language: "zh", local: { mirror: "huggingface" } }),
  ]);
  await f.server[Symbol.asyncDispose]();
  await f.start();
  const { config } = await f.request("GET", "config");
  assert.equal(config.triggerMode, "hold");
  assert.equal(config.language, "zh");
  assert.equal(config.local.numThreads, 3);
  assert.equal(config.local.mirror, "huggingface");
});

test("a corrupt voice configuration is preserved rather than replaced with defaults", async t => {
  const f = await fixture(t);
  const file = path.join(f.dataDir, "voice-config.json");
  fs.writeFileSync(file, '{"config":');
  const failed = await f.request("GET", "config", undefined, {}, 500);
  assert.equal(failed.code, "VOICE_CONFIG_UNREADABLE");
  await f.request("PUT", "config", { enabled: false }, {}, 500);
  assert.equal(fs.readFileSync(file, "utf8"), '{"config":');
});

test("voice keys survive a restart in protected storage only and never follow an endpoint change", async t => {
  const f = await fixture(t);
  const apiKey = "synthetic-voice-" + randomBytes(12).toString("hex");
  const result = await f.request("PUT", "config", {
    provider: "openai-compat", triggerMode: "hold", openai: { ...openai, apiKey },
  });
  assert.equal(result.config.openai.hasApiKey, true);
  assert.equal(f.vault.size, 1);
  await f.server[Symbol.asyncDispose]();
  await f.start();
  const afterRestart = await f.request("GET", "config");
  assert.equal(afterRestart.config.triggerMode, "hold");
  assert.equal(afterRestart.config.openai.hasApiKey, true);
  const probe = await f.request("POST", "test", {});
  assert.equal(probe.ok, true);
  assert.equal(f.calls.at(-1).apiKey, apiKey);
  const files = fs.readdirSync(f.dataDir, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile()).map(file => fs.readFileSync(path.join(file.parentPath, file.name), "utf8"));
  assert.ok(files.length > 0);
  for (const text of [JSON.stringify([result, afterRestart, probe]), ...files]) {
    assert.equal(text.includes(apiKey), false);
    assert.equal(text.includes(Buffer.from(apiKey).toString("base64")), false);
  }
  const changed = await f.request("PUT", "config", { openai: { baseUrl: "https://other.example.test/v1" } });
  assert.equal(changed.config.openai.hasApiKey, false);
  assert.equal(f.vault.size, 0);
  assert.notEqual(changed.config.openai.destinationId, afterRestart.config.openai.destinationId);
  await f.request("POST", "transcribe", wav(3244), {
    "X-Voice-Destination": afterRestart.config.openai.destinationId,
  }, 409);
  assert.equal(f.calls.length, 1, "a retry cannot send captured audio to a different endpoint");
  await f.request("POST", "test", {});
  assert.ok(!f.calls.at(-1).apiKey);
  await f.request("PUT", "config", { openai: { apiKey } });
  const cleared = await f.request("PUT", "config", { openai: { clearApiKey: true } });
  assert.equal(cleared.config.openai.hasApiKey, false);
  assert.equal(f.vault.size, 0);
});

test("switching to offline mode during a credential read cancels the pending cloud probe", async t => {
  const f = await fixture(t);
  await f.request("PUT", "config", {
    provider: "openai-compat", openai: { ...openai, apiKey: "synthetic-voice-key" },
  });
  const loading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const read = f.keyring.readGenericCredential;
  f.keyring.readGenericCredential = async target => {
    loading.resolve();
    await resume.promise;
    return read(target);
  };
  const probe = f.request("POST", "test", {}, {}, 409);
  await Promise.race([loading.promise, probe]);
  try { await f.request("PUT", "config", { provider: "sherpa-paraformer" }); }
  finally { resume.resolve(); }
  await probe;
  assert.deepEqual(f.calls, []);
});

test("protected store failures do not commit a partial provider change or disclose key material", async t => {
  const f = await fixture(t);
  const before = await f.request("GET", "config");
  f.keyring.writeGenericCredential = async () => ({ ok: false, code: "CRED_WRITE_FAILED" });
  const response = await f.request("PUT", "config", {
    provider: "openai-compat", openai: { ...openai, apiKey: "synthetic-unwritable-voice" },
  }, {}, 503);
  assert.equal(JSON.stringify(response).includes("synthetic-unwritable-voice"), false);
  assert.deepEqual((await f.request("GET", "config")).config, before.config);
  assert.equal(f.vault.size, 0);
});

function wav(bytes) {
  const audio = Buffer.alloc(bytes);
  audio.write("RIFF", 0);
  audio.writeUInt32LE(bytes - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(16000, 24);
  audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(bytes - 44, 40);
  return audio;
}

test("WAV route enforces opt-in, MIME, 8 MiB limit and decodes the UI prompt and language", async t => {
  const f = await fixture(t);
  const limit = 8 * 1024 * 1024;
  const small = wav(3244);
  await f.request("POST", "transcribe", small, {}, 409);
  const saved = await f.request("PUT", "config", { provider: "openai-compat", openai });
  await f.request("POST", "transcribe", small, { "Content-Type": "audio/webm" }, 415);
  await f.request("POST", "transcribe", small, { "X-Voice-Prompt": "%E4" }, 400);
  await f.request("POST", "transcribe", small, { "Content-Length": limit + 1 }, 413);
  await f.request("POST", "transcribe", wav(limit + 2), { "Transfer-Encoding": "chunked" }, 413);
  assert.deepEqual(f.calls, []);
  const prompt = "彗心 / API + 100%";
  const atLimit = wav(limit);
  const result = await f.request("POST", "transcribe?language=zh", atLimit,
    { "X-Voice-Prompt": encodeURIComponent(prompt), "X-Voice-Destination": saved.config.openai.destinationId });
  assert.equal(result.text, "测试");
  assert.equal(result.provider, "openai-compat");
  assert.equal(result.model, openai.model);
  const [call] = f.calls;
  assert.equal(call.language, "zh");
  assert.equal(call.prompt, prompt);
  assert.ok(Buffer.from(call.wav).equals(atLimit));
  assert.ok(call.signal instanceof AbortSignal);
});

test("cancelling an in-flight WAV upload aborts the provider request", async t => {
  const f = await fixture(t);
  await f.request("PUT", "config", { provider: "openai-compat", openai });
  const timeout = AbortSignal.timeout(5000);
  const client = new AbortController();
  const observed = Promise.withResolvers();
  f.provider.transcribe = async ({ signal }) => {
    const aborted = once(signal, "abort", { signal: timeout });
    observed.resolve(aborted);
    client.abort();
    await aborted;
  };
  const response = fetch(f.origin + "/api/voice/transcribe", {
    method: "POST", headers: { Origin: f.origin, "Content-Type": "audio/wav" },
    body: wav(3244), signal: AbortSignal.any([client.signal, timeout]),
  });
  await Promise.all([assert.rejects(response, { name: "AbortError" }), observed.promise]);
});

function clientSocket(f) {
  return new WebSocket("ws://127.0.0.1:" + f.port + "/api/voice/stream", {
    headers: { Origin: f.origin },
  });
}

test("a missing local plugin reaches the UI as a structured WebSocket message before closing", async t => {
  const f = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  f.local.start = async () => { throw voiceError(409, "VOICE_LOCAL_NOT_INSTALLED", "尚未安装"); };
  const ws = clientSocket(f);
  const [[message]] = await Promise.all([once(ws, "message", { signal }), once(ws, "close", { signal })]);
  assert.deepEqual(JSON.parse(message.data), { code: "VOICE_LOCAL_NOT_INSTALLED", error: "尚未安装" });
  assert.equal(f.local.active, 0);
});

async function connect(f, signal) {
  f.state.installed = true;
  const ready = once(f.streams, "opened", { signal });
  const ws = clientSocket(f);
  const [[engine]] = await Promise.all([ready, once(ws, "open", { signal })]);
  return { ws, engine };
}

test("same-origin WebSocket starts on demand and exchanges Float32, partial results and Done!", async t => {
  const f = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const { ws, engine } = await connect(f, signal);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].numThreads, 2);
  assert.equal(f.local.active, 1);

  const reply = async text => {
    const received = once(ws, "message", { signal });
    engine.onMessage(text);
    assert.equal((await received)[0].data, text);
  };
  const pcm = new Float32Array(1600).fill(0.15);
  const audio = once(f.streams, "send", { signal });
  ws.send(pcm.buffer);
  assert.deepEqual((await audio)[0], Buffer.from(pcm.buffer));
  await reply(JSON.stringify({ segment: 0, text: "语音" }));
  const done = once(f.streams, "send", { signal });
  ws.send("Done");
  assert.equal((await done)[0], "Done");
  await reply("Done!");
  const closed = once(f.streams, "closed", { signal });
  ws.close();
  await closed;
  assert.equal(f.local.active, 0);
});

test("shutting down the HTTP host releases the live recognition session and browser socket", async t => {
  const f = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const { ws } = await connect(f, signal);
  const closed = Promise.all([once(f.streams, "closed", { signal }), once(ws, "close", { signal })]);
  await Promise.all([f.server[Symbol.asyncDispose](), closed]);
  assert.equal(f.local.active, 0);
  assert.equal(f.local.closed, 1);
});

test("misaligned PCM is rejected before reaching a live recognition session", async t => {
  const f = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const { ws } = await connect(f, signal);
  const received = [];
  f.streams.on("send", data => received.push(data));
  const closed = Promise.all([once(f.streams, "closed", { signal }), once(ws, "close", { signal })]);
  ws.send(new Uint8Array([1, 2, 3]));
  await closed;
  assert.deepEqual(received, []);
  assert.equal(f.local.active, 0);
});

// Exercise the production process manager without creating large sparse model
// files, spawning PowerShell or opening a microphone.
function fakeRuntime(t) {
  const dataDir = path.join(os.tmpdir(), "huixin-virtual-" + randomBytes(12).toString("hex"));
  const stat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (!String(file).startsWith(dataDir + path.sep)) return stat(file, ...args);
    return { isFile: () => true, size: MODEL_FILES[path.basename(file)]?.bytes || 1 };
  });
  const children = [];
  function spawn() {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, killed: false,
      kill() { this.killed = true; queueMicrotask(() => this.emit("close")); },
    });
    children.push(child);
    queueMicrotask(() => child.stdout.write('{"ready":true}\n'));
    return child;
  }
  const local = createLocalSherpa({ dataDir, supported: true, spawn, verify: async () => {} });
  t.after(() => local.close());
  return { local, children, config: { numThreads: 2, idleShutdownMinutes: 1 } };
}

test("concurrent sessions share one local worker, route results by stream ID and defer idle shutdown", async t => {
  const { local, children, config } = fakeRuntime(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await Promise.all([local.start(config), local.start(config)]);
  assert.equal(children.length, 1);
  const [child] = children;
  const results = [];
  const first = local.openStream({ onMessage: () => assert.fail("cancelled stream"), onClose() {} });
  const second = local.openStream({ onMessage: msg => results.push(msg), onClose() {} });
  const pcm = Buffer.from(new Float32Array([0.25]).buffer);
  first.send(pcm);
  second.send(pcm);
  const one = child.stdin.read(12);
  const two = child.stdin.read(12);
  assert.notEqual(one.readUInt32LE(), two.readUInt32LE());
  assert.equal(two.readInt32LE(4), pcm.length);
  assert.deepEqual(two.subarray(8), pcm);
  first.close();
  assert.equal(child.stdin.read(8).readInt32LE(4), -1);
  t.mock.timers.tick(61000);
  assert.equal(child.killed, false);
  second.send("Done");
  assert.equal(child.stdin.read(8).readInt32LE(4), 0);
  child.stdout.write(JSON.stringify({ id: one.readUInt32LE(), text: "忽略", segment: 0 }) + "\n");
  child.stdout.write(JSON.stringify({ id: two.readUInt32LE(), text: "保留", segment: 1, is_final: true }) + "\n");
  child.stdout.write(JSON.stringify({ id: two.readUInt32LE(), done: true }) + "\n");
  assert.deepEqual(JSON.parse(results[0]), { text: "保留", segment: 1, is_final: true });
  assert.equal(results[1], "Done!");
  second.close();
  const exited = once(child, "close");
  t.mock.timers.tick(61000);
  await exited;
  assert.equal(local.status(config).running, false);
});

test("local worker failure disconnects sessions without leaking diagnostics and allows a fresh start", async t => {
  const { local, children, config } = fakeRuntime(t);
  await local.start(config);
  let disconnected = 0;
  local.openStream({ onMessage() {}, onClose() { disconnected++; } });
  const [child] = children;
  const exited = once(child, "close");
  child.stdout.write("sensitive diagnostic\n");
  await exited;
  assert.equal(disconnected, 1);
  const status = local.status(config);
  assert.equal(status.running, false);
  assert.ok(status.lastError && !status.lastError.includes("sensitive diagnostic"));
  await local.start(config);
  assert.equal(children.length, 2);
  assert.equal(local.status(config).running, true);
  await local.stop();
  assert.equal(children[1].killed, true);
});
