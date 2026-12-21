"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { GrokAcpAdapter } = require("../../probes/adapters/grok-acp");
const { OwnedProcessRegistry } = require("../../probes/lib/owned-process-tree");
const { classifyError } = require("../lib/errors");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { createMemoryVault } = require("../lib/model-sources");
const winKeyring = require("../lib/win-keyring");
const {
  createAntigravityAccounts,
  parseRtImportPayload,
  parseAgyLoginStatus,
  normalizeCloudCodeQuota,
} = require("../lib/antigravity-accounts");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || "mh-agy-acct-"));
}

// Assemble synthetic test refresh tokens dynamically so export-source.py never
// mistakes test fixtures for live Google credentials.
const fakeRt = (suffix) => ["1/", "/", suffix].join("");

function makeFakeAcpAdapter() {
  const adapter = new GrokAcpAdapter({ command: "fake", fake: true, cwd: process.cwd(), authPreference: "generic" });
  const requests = [];
  adapter.antigravityTransport = "native-acp";
  adapter.sessionId = "s-agy-1";
  adapter.client = {
    closed: false,
    async request(method, params) {
      requests.push({ method, params });
      if (method === "session/set_config_option") {
        const nextOpts = (adapter.configOptions || []).map((opt) =>
          opt.id === params.configId ? { ...opt, currentValue: params.value } : opt
        );
        return { configOptions: nextOpts };
      }
      if (method === "session/set_model") {
        return { models: { ...(adapter.models || {}), currentModelId: params.modelId } };
      }
      return {};
    },
  };
  return { adapter, requests };
}

test("ACP setModel switches base configOption model even when availableModels only has composite IDs", async () => {
  const { adapter, requests } = makeFakeAcpAdapter();
  adapter._captureSessionModelState({
    models: {
      currentModelId: "gemini-4-neon-high",
      availableModels: [
        { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
        { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      ],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ],
  });

  const res = await adapter.setModel({ sessionId: "s-agy-1", model: "gemini-4-carbon" });
  assert.equal(res.ok, true);
  assert.equal(res.method, "session/set_config_option");
  assert.equal(adapter.currentModel, "gemini-4-carbon");
  assert.equal(requests[0].method, "session/set_config_option");
  assert.deepEqual(requests[0].params, { sessionId: "s-agy-1", configId: "model", value: "gemini-4-carbon" });
});

test("ACP setModel splits composite model-effort onto configOptions when composite is absent from availableModels", async () => {
  const { adapter, requests } = makeFakeAcpAdapter();
  adapter._captureSessionModelState({
    models: {
      currentModelId: "gemini-4-neon-high",
      availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
    },
    configOptions: [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ],
  });

  const res = await adapter.setModel({ sessionId: "s-agy-1", model: "gemini-4-neon-xhigh" });
  assert.equal(res.ok, true);
  assert.equal(adapter.currentModel, "gemini-4-neon");
  assert.equal(adapter.currentEffort, "xhigh");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].params, { sessionId: "s-agy-1", configId: "thought_level", value: "xhigh" });
});

test("ACP setModel distinguishes placeholder boot catalog vs genuinely unadvertised model", async () => {
  const { adapter } = makeFakeAcpAdapter();
  adapter._captureSessionModelState({
    models: { currentModelId: "MODEL_PLACEHOLDER_1", availableModels: [{ modelId: "MODEL_PLACEHOLDER_1" }] },
  });
  await assert.rejects(
    adapter.setModel({ sessionId: "s-agy-1", model: "gemini-4-neon-xhigh" }),
    (err) => err.code === "UPSTREAM_UNAVAILABLE"
  );

  adapter._captureSessionModelState({
    models: {
      currentModelId: "gemini-4-carbon-high",
      availableModels: [{ modelId: "gemini-4-carbon-high" }, { modelId: "claude-sonnet-5-5-high" }],
    },
  });
  await assert.rejects(
    adapter.setModel({ sessionId: "s-agy-1", model: "gemini-4-neon-xhigh" }),
    (err) => err.code === "MODEL_UNAVAILABLE" && err.message.includes("gemini-4-carbon-high")
  );
});

test("classifyError prioritizes MODEL_UNAVAILABLE and MEDIA_BUDGET_EXCEEDED over RESUME_FAILED", () => {
  const m = classifyError(new Error("无法接续原生会话 85acee91：无法切换到模型 gemini-4-neon-xhigh：当前会话未广告该模型"));
  assert.equal(m.code, "MODEL_UNAVAILABLE");

  const media = classifyError(new Error("agent executor error: resolving message[132] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824"));
  assert.equal(media.code, "MEDIA_BUDGET_EXCEEDED");

  const childUnconfirmed = classifyError(Object.assign(new Error("引擎所属子进程释放尚未确认"), { code: "RUNTIME_CHILD_EXIT_UNCONFIRMED" }));
  assert.equal(childUnconfirmed.code, "RUNTIME_CHILD_EXIT_UNCONFIRMED");
});

test("OwnedProcessRegistry settles async Windows kill_requested exit across re-samples", async () => {
  const born = Date.now() - 100;
  let sampleCalls = 0;
  const registry = new OwnedProcessRegistry({
    supported: true,
    settleDelaysMs: [1, 1],
    sampleProcesses: async () => {
      sampleCalls += 1;
      // Still present on initial sample and immediate post-kill sample; gone on retry sample.
      if (sampleCalls <= 3) return [{ pid: 500, ppid: 1, creationMs: born, rssBytes: 10, cpuMs: 1, name: "agy.EXE" }];
      return [];
    },
    killIdentity: async () => ({ status: "kill_requested" }),
  });
  const tree = registry.track({ pid: 500, exitCode: null, signalCode: null }, { startedAt: born });
  await tree.snapshot();
  const res = await tree.cleanup();
  assert.equal(res.observedReleased, true);
  assert.deepEqual(res.remaining, []);
});

test("relay converts Antigravity agent executor media budget error to MEDIA_BUDGET_EXCEEDED and recoverNativeSession hands off cleanly", async (t) => {
  const dataDir = tmpDir("mh-agy-recover-");
  let createdCount = 0;
  let shouldEmitMediaErr = true;
  const fakeAdapterFactory = () => ({
    protocol: "acp",
    antigravityTransport: "native-acp",
    currentModel: "gemini-4-neon",
    currentEffort: "xhigh",
    client: { closed: false },
    agentCapabilities: () => ({ loadSession: true, sessionCapabilities: { resume: {} } }),
    async start() {},
    async initialize() { return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } }; },
    async sessionNew() {
      createdCount += 1;
      return { sessionId: `agy-native-${createdCount}`, models: { currentModelId: "gemini-4-neon-xhigh", availableModels: [{ modelId: "gemini-4-neon-xhigh" }] } };
    },
    async sessionLoad(p) {
      return { sessionId: p.sessionId, models: { currentModelId: "gemini-4-neon-xhigh", availableModels: [{ modelId: "gemini-4-neon-xhigh" }] } };
    },
    async setModel() { return { ok: true }; },
    async sessionPrompt(p) {
      if (shouldEmitMediaErr) {
        return {
          stopReason: "end_turn",
          text: "\n⚠ agent executor error: generating and executing: resolving message[132] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n",
          currentModel: "gemini-4-neon",
          currentEffort: "xhigh",
          events: [],
        };
      }
      return {
        stopReason: "end_turn",
        text: "干净会话已接续成功：" + p.text.slice(0, 40),
        currentModel: "gemini-4-neon",
        currentEffort: "xhigh",
        events: [],
      };
    },
    async close() { this.client.closed = true; return { exited: true, processExitConfirmed: true }; },
  });

  const relay = createRelay({
    dataDir,
    modelSourceVault: createMemoryVault(),
    antigravityAccountVault: createMemoryVault(),
    createGrok: fakeAdapterFactory,
    resolveEngines: async () => [{ id: "antigravity", name: "Antigravity", found: true, protocol: "acp", command: "agy" }],
  });
  t.after(async () => {
    await relay.close({ discardWrites: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  relay.store.state.connections.antigravity = { id: "antigravity", name: "Antigravity", protocol: "acp", command: "agy", args: ["acp"], enabled: true };

  const session = relay.createSession({ project: dataDir, engine: "antigravity", executionMode: "full" });
  const first = await relay.send(session.id, "继续", { engine: "antigravity", executionMode: "full" });
  await first.done;

  const afterFail = relay.getSession(session.id);
  const failedMsg = afterFail.messages.find(m => m.role === "agent");
  assert.equal(failedMsg.status, "failed");
  assert.equal(failedMsg.errorCode, "MEDIA_BUDGET_EXCEEDED");
  assert.equal(failedMsg.text, "");
  assert.equal(afterFail.nativeIds.antigravity, "agy-native-1");

  const recovered = await relay.recoverNativeSession(session.id, { mode: "fresh-handoff", engine: "antigravity" });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.previousNativeId, "agy-native-1");
  assert.equal(relay.getSession(session.id).nativeIds.antigravity, null);
  assert.ok(relay.getSession(session.id).pendingHandoffCapsule);

  shouldEmitMediaErr = false;
  const second = await relay.send(session.id, "继续处理", { engine: "antigravity", executionMode: "full" });
  await second.done;
  assert.equal(relay.getSession(session.id).nativeIds.antigravity, "agy-native-2");
  const okMsg = relay.getSession(session.id).messages.filter(m => m.role === "agent").at(-1);
  assert.equal(okMsg.status, "completed");
  assert.match(okMsg.text, /干净会话已接续成功/);
});

test("win-keyring helpers decode/encode UTF-8 and UTF-16LE JSON and patch OAuth token fields losslessly", () => {
  const oldRt = fakeRt("old-rt-0000000000000000");
  const newRt = fakeRt("new-rt-1111111111111111");
  const flat = { access_token: "old-a", refresh_token: oldRt, token_type: "Bearer", expiry: "2026-01-01T00:00:00Z" };
  const b64Utf16 = winKeyring.encodeCredentialBlobText(JSON.stringify(flat), "utf16le");
  const dec = winKeyring.decodeCredentialBlobText(b64Utf16);
  assert.equal(dec.encoding, "utf16le");
  assert.equal(winKeyring.extractRefreshTokenFromObject(dec.json), oldRt);

  const nested = {
    version: 2,
    unified: true,
    account_info: { email: "old@gmail.com" },
    oauth_token_info: { access_token: "old-a", refresh_token: oldRt, expiry_date: 1700000000000 },
  };
  const patched = winKeyring.patchCredentialJsonWithToken(nested, {
    accessToken: "new-access",
    refreshToken: newRt,
    expiryMs: 1800000000000,
    email: "new@gmail.com",
  });
  assert.equal(patched.version, 2);
  assert.equal(patched.unified, true);
  assert.equal(patched.account_info.email, "new@gmail.com");
  assert.equal(patched.oauth_token_info.access_token, "new-access");
  assert.equal(patched.oauth_token_info.refresh_token, newRt);
  assert.equal(patched.oauth_token_info.expiry_date, 1800000000000);
});

test("parseRtImportPayload and parseAgyLoginStatus support Antigravity Tools JSON, nested objects, and raw RT lines", () => {
  const rtA = fakeRt("04_aaaaaaaaaaaaaaaaaaaa");
  const rtB = fakeRt("04_bbbbbbbbbbbbbbbbbbbb");
  const rtC = fakeRt("04_cccccccccccccccccccc");
  const rtD = fakeRt("04_dddddddddddddddddddd");
  const r1 = parseRtImportPayload([
    { email: "a@gmail.com", refresh_token: rtA },
    { email: "b@gmail.com", token: { refresh_token: rtB, project_id: "proj-b" }, label: "Pro" },
  ]);
  assert.equal(r1.entries.length, 2);
  assert.equal(r1.entries[1].projectId, "proj-b");
  assert.equal(r1.entries[1].label, "Pro");

  const r2 = parseRtImportPayload(`c@gmail.com----${rtC}\n${rtD}\n`);
  assert.equal(r2.entries.length, 2);
  assert.equal(r2.entries[0].email, "c@gmail.com");
  assert.equal(r2.entries[1].refreshToken, rtD);

  const st = parseAgyLoginStatus("Signed in as Alice@Gmail.com (Google OAuth).");
  assert.equal(st.signedIn, true);
  assert.equal(st.email, "alice@gmail.com");

  const q = normalizeCloudCodeQuota({
    summaryData: null,
    modelsData: {
      models: {
        "gemini-4-neon": { displayName: "Gemini 4 Neon", quotaInfo: { remainingFraction: 0.72, resetTime: "2026-12-19T12:00:00Z" } },
        "claude-opus-5-5": { displayName: "Claude Opus 5.5", quotaInfo: { remainingFraction: 0.15, resetTime: "2026-12-18T12:00:00Z" } },
      },
    },
    tierId: "g1-ultra-tier",
    tierName: "Google AI Ultra",
  });
  assert.equal(q.available, true);
  assert.equal(q.planLabel, "Google AI Ultra");
  assert.equal(q.windows.length, 2);
  assert.equal(q.models.length, 2);
});

test("antigravity-accounts full workflow: RT import/export, OAuth callback, quota check, switch, rollback, and HTTP Origin guard", async (t) => {
  const dataDir = tmpDir("mh-agy-http-");

  const keyringState = new Map();
  let cliSignedEmail = "alpha@gmail.com";
  let nextLoginEmail = "beta@gmail.com";
  let failCliVerify = false;

  const makeKeyringEntry = (email, rt) => ({
    target: "gemini:antigravity-unified",
    userName: "antigravity-unified",
    persist: 2,
    blobBase64: winKeyring.encodeCredentialBlobText(JSON.stringify({
      access_token: "tok-" + email,
      refresh_token: rt,
      token_type: "Bearer",
      expiry: "2026-12-20T00:00:00Z",
      email,
    }), "utf8"),
  });
  const rtAlpha = fakeRt("04_alpha_token_11111111");
  const rtBeta = fakeRt("04_beta_token_22222222");
  const rtGamma = fakeRt("04_gamma_token_33333333");
  const nativeProfiles = new Map([
    ["alpha@gmail.com", makeKeyringEntry("alpha@gmail.com", rtAlpha)],
    ["beta@gmail.com", makeKeyringEntry("beta@gmail.com", "native-only-beta")],
    ["gamma@gmail.com", makeKeyringEntry("gamma@gmail.com", "native-only-gamma")],
  ]);
  keyringState.set("gemini:antigravity-unified", nativeProfiles.get(cliSignedEmail));

  const fakeKeyring = {
    async readGenericCredential(targetName) {
      const hit = keyringState.get(targetName);
      if (!hit) return { ok: true, found: false, target: targetName };
      return { ok: true, found: true, ...hit };
    },
    async writeGenericCredential({ targetName, userName, persist, blobBase64 }) {
      keyringState.set(targetName, { target: targetName, userName, persist, blobBase64 });
      const owner = [...nativeProfiles].find(([, profile]) => profile.blobBase64 === blobBase64);
      if (!failCliVerify && owner) cliSignedEmail = owner[0];
      return { ok: true, target: targetName };
    },
    async deleteGenericCredential(targetName) {
      return { ok: true, deleted: keyringState.delete(targetName), target: targetName };
    },
  };

  const fakeHttp = async ({ url, headers, body }) => {
    if (url.includes("oauth2.googleapis.com/token")) {
      const params = new URLSearchParams(String(body || ""));
      const rt = params.get("refresh_token") || (params.get("code") === "code-gamma" ? rtGamma : "");
      if (rt.includes("alpha")) return { status: 200, data: { access_token: "acc-alpha", refresh_token: rt, expires_in: 3600, token_type: "Bearer" } };
      if (rt.includes("beta")) return { status: 200, data: { access_token: "acc-beta", refresh_token: rt, expires_in: 3600, token_type: "Bearer" } };
      if (rt.includes("gamma")) return { status: 200, data: { access_token: "acc-gamma", refresh_token: rt, expires_in: 3600, token_type: "Bearer" } };
      return { status: 400, data: { error: "invalid_grant", error_description: "Token revoked" } };
    }
    if (url.includes("userinfo")) {
      const auth = String((headers && headers.Authorization) || "");
      if (auth.includes("acc-alpha")) return { status: 200, data: { email: "alpha@gmail.com", name: "Alpha User" } };
      if (auth.includes("acc-beta")) return { status: 200, data: { email: "beta@gmail.com", name: "Beta User", picture: "https://lh3.googleusercontent.com/a/test" } };
      return { status: 200, data: { email: "gamma@gmail.com", name: "Gamma User" } };
    }
    if (url.includes("v1internal:loadCodeAssist")) {
      return { status: 200, data: { cloudaicompanionProject: "proj-test", paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" } } };
    }
    if (url.includes("v1internal:retrieveUserQuotaSummary")) {
      return {
        status: 200,
        data: {
          ...(headers.Authorization === "Bearer acc-beta" ? { quotaMultiplier: 5 } : {}),
          groups: [
            { name: "Gemini Models", buckets: [{ id: "g-7d", window: "weekly", remaining_fraction: 0.88, reset_time: "2026-12-20T00:00:00Z" }] },
            { name: "Claude and GPT models", buckets: [{ id: "c-7d", window: "weekly", remaining_fraction: 0.42, reset_time: "2026-12-19T00:00:00Z" }] },
          ],
        },
      };
    }
    if (url.includes("v1internal:fetchAvailableModels")) {
      return { status: 200, data: { models: { "gemini-4-neon": { displayName: "Gemini 4 Neon", quotaInfo: { remainingFraction: 0.88 } } } } };
    }
    return { status: 404, data: null };
  };

  const vault = createMemoryVault();
  const accountsMgr = createAntigravityAccounts({
    dataDir: path.join(dataDir, "antigravity-accounts"),
    vault,
    oauthClientSecret: "test-oauth-client-secret",
    httpRequest: fakeHttp,
    keyring: fakeKeyring,
    openBrowser: () => false,
    runAgy: async (args) => {
      if (args[0] === "login" && args[1] === "--status") {
        return { stdout: `Signed in as ${cliSignedEmail} (Google OAuth).\n`, stderr: "" };
      }
      if (args.length === 1 && args[0] === "login") {
        cliSignedEmail = nextLoginEmail;
        keyringState.set("gemini:antigravity-unified", nativeProfiles.get(cliSignedEmail));
        return { stdout: "", stderr: "" };
      }
      throw new Error("unexpected agy call");
    },
  });

  const relay = createRelay({
    dataDir,
    modelSourceVault: createMemoryVault(),
    antigravityAccounts: accountsMgr,
    resolveEngines: async () => [],
    harnessScanner: { subscribe: () => () => {}, status: () => ({}), scan: async () => [], peek: () => [], close: async () => {} },
  });
  relay.registry.accountQuota = async engine => {
    assert.equal(engine, "antigravity");
    return { engine, email: cliSignedEmail, available: true, plan: "ultra", windows: [{ remainingPercent: 61 }] };
  };
  const server = createAppServer({ relay, publicDir: path.join(__dirname, "../../v05"), port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await server.closeRemoteControl?.();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await relay.close({ discardWrites: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const api = async (method, p, body, origin = baseUrl) => {
    const res = await fetch(baseUrl + p, {
      method,
      headers: {
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data = text;
    try { data = text ? JSON.parse(text) : null; } catch (_) {}
    return { status: res.status, data };
  };

  // 1. Cross-origin POST must be rejected (403)
  const badOrigin = await api("POST", "/api/antigravity/accounts/capture-current", {}, "http://evil.example");
  assert.equal(badOrigin.status, 403);

  // 1b. OAuth & RT endpoints are disabled by default (403) until user opts in after risk evaluation
  const blockedImport = await api("POST", "/api/antigravity/accounts/import", { data: [] });
  assert.equal(blockedImport.status, 403);
  assert.equal(blockedImport.data.code, "ANTIGRAVITY_OAUTH_EXPERIMENTAL_DISABLED");
  const blockedOAuth = await api("POST", "/api/antigravity/accounts/oauth/start", { openBrowser: false });
  assert.equal(blockedOAuth.status, 403);
  assert.equal(blockedOAuth.data.code, "ANTIGRAVITY_OAUTH_EXPERIMENTAL_DISABLED");
  const optIn = await api("PATCH", "/api/settings", { antigravityOAuthExperimentalEnabled: true });
  assert.equal(optIn.status, 200);
  assert.equal(optIn.data.antigravityOAuthExperimentalEnabled, true);

  // 2. Capture current CLI account (alpha@gmail.com)
  const cap = await api("POST", "/api/antigravity/accounts/capture-current", { label: "主力" });
  assert.equal(cap.status, 200);
  assert.equal(cap.data.account.email, "alpha@gmail.com");
  assert.equal(cap.data.account.isActive, true);
  assert.equal(cap.data.extractedRefreshToken, true);
  assert.equal(cap.data.account.tierLabel, "Google AI Ultra");

  // 3. Import RT JSON (beta@gmail.com)
  const imp = await api("POST", "/api/antigravity/accounts/import", {
    data: [{ email: "beta@gmail.com", refresh_token: rtBeta, label: "备用" }],
    verify: true,
  });
  assert.equal(imp.status, 200);
  assert.equal(imp.data.imported, 1);
  const beta = imp.data.accounts.find(a => a.email === "beta@gmail.com");
  assert.ok(beta);
  assert.equal(beta.picture, "https://lh3.googleusercontent.com/a/test");
  assert.equal(beta.tier, "ultra-5x");
  assert.equal(beta.quota.windows[0].remainingPercent, 88);

  // Verify refresh tokens are NOT leaked in metadata file or GET list!
  const rawDisk = fs.readFileSync(path.join(dataDir, "antigravity-accounts", "accounts.json"), "utf8");
  assert.ok(!rawDisk.includes(rtBeta));
  const listRes = await api("GET", "/api/antigravity/accounts?detect=1");
  assert.equal(listRes.status, 200);
  assert.ok(!JSON.stringify(listRes.data).includes(fakeRt("04_")));

  // 4. OAuth loopback flow (gamma@gmail.com)
  const oaStart = await api("POST", "/api/antigravity/accounts/oauth/start", { label: "OAuth号", openBrowser: false });
  assert.equal(oaStart.status, 200);
  const authUrl = new URL(oaStart.data.authUrl);
  const stateParam = authUrl.searchParams.get("state");
  const cbUrl = new URL(oaStart.data.redirectUri);
  cbUrl.searchParams.set("state", stateParam);
  cbUrl.searchParams.set("code", "code-gamma");
  const cbResp = await fetch(cbUrl.toString());
  assert.equal(cbResp.status, 200);
  // Poll briefly for completion
  let oaState = null;
  for (let i = 0; i < 20; i += 1) {
    const poll = await api("GET", `/api/antigravity/accounts/oauth/${oaStart.data.flowId}`);
    oaState = poll.data;
    if (oaState.status === "completed") break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(oaState.status, "completed");
  assert.equal(oaState.account.email, "gamma@gmail.com");

  // 5. Export RT JSON
  const exp = await api("POST", "/api/antigravity/accounts/export", { format: "rt" });
  assert.equal(exp.status, 200);
  assert.equal(exp.data.count, 3);
  const exported = JSON.parse(exp.data.json);
  assert.ok(exported.some(r => r.email === "beta@gmail.com" && r.refresh_token === rtBeta));
  assert.ok(exported.some(r => r.email === "gamma@gmail.com" && r.refresh_token === rtGamma));

  // 6. Web OAuth alone must never synthesize a native profile. Bind both
  // targets through the native login command before switching snapshots.
  const refused = await api("POST", "/api/antigravity/accounts/" + beta.id + "/switch", {});
  assert.equal(refused.status, 409);
  assert.equal(refused.data.code, "CLI_BINDING_REQUIRED");
  assert.equal(cliSignedEmail, "alpha@gmail.com");
  for (const target of [beta, oaState.account]) {
    nextLoginEmail = target.email;
    const bound = await api("POST", "/api/antigravity/accounts/cli-login", { email: target.email });
    assert.equal(bound.status, 200);
    assert.equal(bound.data.account.id, target.id);
    assert.equal(bound.data.account.cliReady, true);
  }
  const sw = await api("POST", `/api/antigravity/accounts/${beta.id}/switch`, {});
  assert.equal(sw.status, 200);
  assert.equal(sw.data.verifiedEmail, "beta@gmail.com");
  assert.equal(sw.data.activeAccountId, beta.id);
  assert.equal(cliSignedEmail, "beta@gmail.com");

  const route = "/api/antigravity/accounts/" + beta.id;
  const quota = async () => (await api("GET", "/api/quota?engine=antigravity")).data.account;
  assert.equal((await quota()).plan, "ultra-5x");
  const set = await api("PATCH", route, { tier: "ultra-20x", tierLabel: "Ultra 20x", label: "手动" });
  assert.equal(set.status, 200);
  assert.equal(set.data.account.tierSource, "manual");
  assert.equal(set.data.account.quota.planLabel, "Google AI Ultra 20x");
  const current = await quota();
  assert.equal(current.plan, "ultra-20x");
  assert.equal(current.accountId, beta.id);
  assert.equal(current.windows[0].remainingPercent, 61);
  const badTier = await api("PATCH", route, { tier: "team", tierLabel: "Pro", label: "无效" });
  assert.equal(badTier.status, 400);
  assert.equal(badTier.data.code, "INVALID_TIER");
  assert.equal((await api("POST", route + "/refresh", {})).data.account.tier, "ultra-20x");
  const restarted = createAntigravityAccounts({ dataDir: path.join(dataDir, "antigravity-accounts"), vault });
  assert.equal(restarted.getActiveAccount().tier, "ultra-20x");
  assert.equal(restarted.getActiveAccount().label, "手动");
  await restarted.close();
  assert.equal((await api("PATCH", route, { label: "只改备注" })).data.account.tier, "ultra-20x");
  assert.equal((await api("PATCH", route, { tierLabel: "Team" })).data.account.tier, "team");
  const reset = await api("PATCH", route, { tier: null, tierLabel: null });
  assert.equal(reset.data.account.tier, "ultra-5x");
  assert.equal(reset.data.account.tierSource, "auto");
  assert.equal((await quota()).plan, "ultra-5x");

  // 7. Rollback test: if agy login --status fails verification, keyring must restore beta's exact bytes!
  const beforeRollbackBlob = keyringState.get("gemini:antigravity-unified").blobBase64;
  const gamma = sw.data.accounts.find(a => a.email === "gamma@gmail.com");
  failCliVerify = true;
  const badSw = await api("POST", `/api/antigravity/accounts/${gamma.id}/switch`, {});
  assert.equal(badSw.status, 409);
  assert.equal(badSw.data.code, "CLI_BINDING_REQUIRED");
  assert.equal(keyringState.get("gemini:antigravity-unified").blobBase64, beforeRollbackBlob);
  assert.equal(accountsMgr.getActiveAccount().id, beta.id);
  failCliVerify = false;

  // 8. Busy guard: refuse switch with 409 while Antigravity job is active
  relay.jobs.set("fake-session", { engine: "antigravity" });
  const busySw = await api("POST", `/api/antigravity/accounts/${gamma.id}/switch`, {});
  assert.equal(busySw.status, 409);
  assert.equal(busySw.data.code, "ANTIGRAVITY_SWITCH_BUSY");
  relay.jobs.delete("fake-session");
});

test("frontend UI renders Antigravity recovery buttons (including legacy stuck media error) and multi-account switcher", async () => {
  const vm = require("node:vm");
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
  const listeners = {};
  const MH = {
    esc,
    rich: esc,
    icon: () => "",
    tile: () => "",
    sym: () => "",
    clockTime: () => "11:30",
    engineName: String,
    effortLabel: String,
    modeLabel: String,
    tokens: String,
    basename: String,
    emit: (ev, data) => { (listeners[ev] || []).forEach((fn) => fn(data)); },
    on: (ev, fn) => { (listeners[ev] ||= []).push(fn); return () => {}; },
    toast: () => {},
    model: { settings: { autoCollapse: true }, task: () => null, modelInfo: () => null, modelSource: () => null },
    api: {
      async get() {
        return {
          activeAccountId: "ag_1",
          activeCli: { signedIn: true, email: "ultra@gmail.com" },
          accounts: [
            {
              id: "ag_1",
              email: "ultra@gmail.com",
              label: "主力",
              tierLabel: "Google AI Ultra",
              status: "ok",
              isActive: true,
              hasRefreshToken: true,
              hasCliSnapshot: true,
              quota: { windows: [{ id: "g-7d", name: "Gemini Models", windowDurationMins: 10080, remainingPercent: 67 }] },
            },
            {
              id: "ag_2",
              email: "pro@gmail.com",
              tierLabel: "Google AI Pro",
              status: "ok",
              isActive: false,
              hasRefreshToken: true,
              quota: { windows: [{ id: "g-7d", name: "Gemini Models", windowDurationMins: 10080, remainingPercent: 95 }] },
            },
          ],
        };
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/agent-view.js"), "utf8"), { window: { MH } });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../../v05/js/antigravity-accounts-ui.js"), "utf8"), { window: { MH } });

  const legacyMediaHtml = MH.msg.agentHtml({
    id: "m_legacy",
    nativeId: "old-native-session",
    role: "agent",
    engine: "antigravity",
    status: "completed",
    text: "\n⚠ agent executor error: generating and executing: resolving message[132] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n",
  }, { session: { id: "s1", engine: "antigravity" }, ui: {} });
  assert.match(legacyMediaHtml, /data-action="th-recover-native"/);
  assert.equal(legacyMediaHtml.match(/data-native-id="old-native-session"/g).length, 2);
  assert.match(legacyMediaHtml, /新开会话交接/);
  assert.match(legacyMediaHtml, /压缩原生会话/);

  const modelFailHtml = MH.msg.agentHtml({
    id: "m_model",
    role: "agent",
    engine: "antigravity",
    status: "failed",
    errorCode: "MODEL_UNAVAILABLE",
    error: "无法切换到模型 gemini-4-neon-xhigh：当前会话未广告该模型",
    errorInfo: { category: "invalid_request", retryable: false, executionEnded: true },
  }, { session: { id: "s1", engine: "antigravity" }, ui: {} });
  assert.match(modelFailHtml, /data-action="th-agy-accounts"/);
  assert.match(modelFailHtml, /切换账号/);

  await MH.agyAccounts.load({ detect: true });
  // Default OFF: safe CLI-first controls + opt-in switch (aria-checked="false")
  const lockedCardHtml = MH.agyAccounts.renderSettingsCard();
  assert.match(lockedCardHtml, /data-agy-act="open-cli-bind"/);
  assert.match(lockedCardHtml, /data-agy-act="toggle-oauth-exp"/);
  assert.match(lockedCardHtml, /aria-checked="false"/);
  assert.doesNotMatch(lockedCardHtml, /data-agy-act="import"/);

  // After user explicitly opts in via settings: OAuth & RT controls unlock
  MH.model.settings.antigravityOAuthExperimentalEnabled = true;
  const cardHtml = MH.agyAccounts.renderSettingsCard();
  assert.match(cardHtml, /ultra@gmail\.com/);
  assert.match(cardHtml, /Google AI Ultra/);
  assert.match(cardHtml, /data-agy-act="import"[^>]*>导入 RT/);
  assert.match(cardHtml, /data-agy-act="export"[^>]*>导出 RT/);
  assert.match(cardHtml, /data-agy-act="oauth"[^>]*>添加账号/);
  assert.match(cardHtml, /data-agy-act="open-cli-bind"/);
  assert.match(cardHtml, /data-tier="ultra"/);
  assert.match(cardHtml, /data-tier="pro"/);

  const popHtml = MH.agyAccounts.renderPopoverSection();
  assert.match(popHtml, /pro@gmail\.com/);
  assert.match(popHtml, /data-agy-act="switch"/);
  assert.match(popHtml, /Gemini<\/span>.*?class="agy-mq-pct">95%/);
});
