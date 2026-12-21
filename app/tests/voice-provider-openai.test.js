"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { once } = require("node:events");
const { createOpenAIProvider, normalizeBaseUrl } = require("../lib/voice-provider-openai");

function wav() {
  const bytes = Buffer.alloc(44 + 3200);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(3200, 40);
  bytes.writeInt16LE(-1234, 44);
  return bytes;
}

const custom = { baseUrl: "https://voice.example.test/v1", model: "asr/small", apiKey: "synthetic-provider-secret" };

async function site(t, handle) {
  const server = http.createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  });
  return "http://127.0.0.1:" + server.address().port + "/v1";
}

test("OpenAI voice sends a real multipart WAV, language and prompt, and probes without audio", async t => {
  const calls = [];
  const baseUrl = await site(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, method: req.method, headers: req.headers, bytes: Buffer.concat(chunks) });
    res.end(JSON.stringify(req.method === "GET" ? { data: [] } : { text: " 语音测试 ", metadata: custom.apiKey }));
  });
  const provider = createOpenAIProvider();
  const params = { ...custom, baseUrl: baseUrl + "/" };
  assert.equal((await provider.test(params)).ok, true);
  const result = await provider.transcribe({ ...params, language: "zh", prompt: "彗心 AI", wav: wav() });
  assert.deepEqual(result, { ok: true, provider: "openai-compat", model: params.model, durationMs: 100, text: "语音测试" });
  assert.deepEqual(calls.map(c => [c.method, c.path]), [["GET", "/v1/models"], ["POST", "/v1/audio/transcriptions"]]);
  assert.equal(calls[0].bytes.length, 0);
  const { headers, bytes } = calls[1];
  assert.equal(headers.authorization, "Bearer " + custom.apiKey);
  assert.equal(bytes.includes(custom.apiKey), false);
  const form = await new Response(bytes, { headers }).formData();
  assert.equal(form.get("language"), "zh");
  assert.equal(form.get("prompt"), "彗心 AI");
  assert.equal(form.get("model"), params.model);
  assert.equal(form.get("file").type, "audio/wav");
  assert.equal(form.get("file").name, "voice.wav");
  assert.deepEqual(Buffer.from(await form.get("file").arrayBuffer()), wav());
});

test("whisper.cpp loopback preset uses its native health and inference routes without credentials", async () => {
  const calls = [];
  const provider = createOpenAIProvider({ fetchImpl: async (url, init) => {
    calls.push({ url, init });
    return Response.json(init.method === "GET" ? { status: "ok" } : { text: "hello" });
  } });
  const params = { baseUrl: "http://127.0.0.1:8080/v1", preset: "whisper-local", model: "whisper-1" };
  assert.equal((await provider.test(params)).ok, true);
  assert.equal((await provider.transcribe({ ...params, wav: wav() })).text, "hello");
  assert.deepEqual(calls.map(c => c.url), ["http://127.0.0.1:8080/health", "http://127.0.0.1:8080/inference"]);
  assert.ok(calls.every(c => !c.init.headers.Authorization));
  assert.equal(calls[1].init.body.get("language"), "auto");
  await provider.transcribe({ ...custom, language: "auto", wav: wav() });
  assert.equal(calls[2].init.body.has("language"), false);
  assert.equal(calls[2].init.body.has("prompt"), false);
  await assert.rejects(provider.transcribe({ ...custom, preset: "whisper-local", wav: wav() }), { code: "voice_invalid_endpoint" });
  assert.equal(calls.length, 3);
});

test("voice endpoint validation rejects plaintext remote, credentials and private DNS answers", async () => {
  assert.equal(normalizeBaseUrl(" HTTPS://VOICE.example.test/v1// "), custom.baseUrl);
  assert.equal(normalizeBaseUrl("http://[::1]:8050/"), "http://[::1]:8050");
  assert.equal(normalizeBaseUrl("http://localhost:8080/v1", "whisper-local"), "http://localhost:8080/v1");
  assert.throws(() => normalizeBaseUrl(custom.baseUrl, "whisper-local"), { code: "voice_invalid_endpoint" });
  for (const url of ["https://example.test/" + "中".repeat(240), "file:///voice", "http://example.test", "https://user:password@example.test/v1",
    "https://example.test/?token=secret", "https://example.test/#secret", "https://127.0.0.2",
    "https://10.1.2.3/v1", "https://[::ffff:192.168.0.1]", "https://169.254.169.254", "https://host.local/"]) {
    assert.throws(() => normalizeBaseUrl(url), { code: "voice_invalid_endpoint" });
  }
  const provider = createOpenAIProvider({ lookup: async () => [{ address: "8.8.8.8", family: 4 }, { address: "::1", family: 6 }] });
  await assert.rejects(provider.test(custom), { code: "voice_invalid_endpoint" });
});

test("voice rejects malformed or truncated recordings and invalid language before any transfer", async () => {
  let calls = 0;
  const provider = createOpenAIProvider({ fetchImpl: async () => { calls++; } });
  const badRate = wav(), badLength = wav(), badFormat = wav();
  badRate.writeUInt32LE(48000, 24);
  badLength.writeUInt32LE(4500, 40);
  badFormat.writeUInt16LE(3, 20);
  for (const data of [Buffer.alloc(0), Buffer.alloc(48), wav().subarray(0, 50), badRate, badLength, badFormat]) {
    await assert.rejects(provider.transcribe({ ...custom, wav: data }), { code: "voice_invalid_wav" });
  }
  await assert.rejects(provider.transcribe({ ...custom, language: "xx", wav: wav() }), { code: "voice_invalid_parameters" });
  assert.equal(calls, 0);
});

test("voice never follows a redirect with the key or WAV", async t => {
  let count = 0;
  const baseUrl = await site(t, (req, res) => {
    count++;
    req.resume();
    res.writeHead(307, { Location: "/elsewhere" });
    res.end();
  });
  await assert.rejects(createOpenAIProvider().transcribe({ ...custom, baseUrl, wav: wav() }), { code: "voice_redirect" });
  assert.equal(count, 1);
});

test("voice limits upstream JSON and removes sensitive error details and echoed credentials", async () => {
  for (const [response, code] of [
    [() => Response.json({ error: custom.apiKey }, { status: 401 }), "voice_auth_failed"],
    [() => new Response(custom.apiKey, { status: 429 }), "voice_rate_limited"],
    [() => Response.json({ text: "Bearer " + custom.apiKey }), "voice_invalid_response"],
    [() => new Response("invalid " + custom.apiKey), "voice_invalid_response"],
    [() => Response.json({ text: "x".repeat(1024 * 1024) }), "voice_invalid_response"],
    [() => { throw new Error(custom.apiKey); }, "voice_unreachable"]
  ]) {
    const provider = createOpenAIProvider({ fetchImpl: response });
    await assert.rejects(provider.transcribe({ ...custom, wav: wav() }), error => {
      assert.equal(error.code, code);
      assert.equal((String(error) + JSON.stringify(error)).includes(custom.apiKey), false);
      return true;
    });
  }
});

test("voice aborts stalled response bodies on timeout and caller cancellation", async t => {
  const control = new AbortController();
  const baseUrl = await site(t, (req, res) => {
    req.resume();
    res.writeHead(200);
    res.write('{"text":"');
    if (req.method === "GET") control.abort();
  });
  const provider = createOpenAIProvider({ timeoutMs: 150 });
  await assert.rejects(provider.transcribe({ ...custom, baseUrl, wav: wav() }), { code: "voice_timeout" });
  await assert.rejects(createOpenAIProvider().test({ ...custom, baseUrl, signal: control.signal }), { code: "voice_cancelled" });
});
