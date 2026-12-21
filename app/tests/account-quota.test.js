"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { tmpDir, waitUntil, replyMethod } = require("./helpers");
const { CodexAppServerAdapter } = require("../../probes/adapters/codex-app-server");
const { createEngineRegistry } = require("../lib/engines");
const {
  normalizeCodexQuota,
  normalizeGrokQuota,
  normalizeAntigravityQuota,
  fetchGrokAccountQuota,
  fetchAntigravityAccountQuota,
  windowLabel,
} = require("../lib/account-quota");

test("windowLabel maps Codex minutes to short labels", () => {
  assert.equal(windowLabel(300), "5h");
  assert.equal(windowLabel(10080), "7d");
  assert.equal(windowLabel(15), "15m");
});

test("normalizeCodexQuota keeps usedPercent and does not copy email", () => {
  const quota = normalizeCodexQuota({
    account: { account: { type: "chatgpt", email: "hidden@example.com", planType: "prolite" } },
    rateLimits: {
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1789446573 },
        rateLimitReachedType: "rate_limit_reached",
        planType: "prolite",
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1789446573 },
          rateLimitReachedType: "rate_limit_reached",
          planType: "prolite",
        },
        codex_bengalfox: {
          limitId: "codex_bengalfox",
          limitName: "GPT-5.3-Codex-Spark",
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1789112046 },
          secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1789698846 },
        },
      },
      rateLimitResetCredits: { availableCount: 2 },
    },
    usage: { summary: { lifetimeTokens: 10, peakDailyTokens: 4 }, dailyUsageBuckets: [] },
  });
  assert.equal(quota.available, true);
  assert.equal(quota.plan, "prolite");
  assert.equal(quota.planLabel, "Pro Lite");
  assert.equal(quota.windows[0].id, "codex:primary");
  assert.equal(quota.windows[0].usedPercent, 100);
  assert.equal(quota.windows[0].remainingPercent, 0);
  assert.equal(quota.windows[0].reached, true);
  assert.equal(quota.windows[0].windowLabel, "7d");
  assert.equal(quota.windows[1].name, "GPT-5.3-Codex-Spark");
  assert.equal(quota.resetCredits.availableCount, 2);
  assert.equal(JSON.stringify(quota).includes("hidden@example.com"), false);
  assert.equal(quota.windows[1].tokensUsed, 0);
  assert.equal(quota.windows[1].costUsd, 0);
});

test("normalizeCodexQuota estimates window tokens and USD from daily buckets", () => {
  const quota = normalizeCodexQuota({
    account: { account: { type: "chatgpt", planType: "prolite" } },
    rateLimits: {
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1789446573 },
        },
      },
    },
    usage: {
      summary: { lifetimeTokens: 999999999 },
      dailyUsageBuckets: [
        { startDate: "2026-09-01", tokens: 800000000 },
        { startDate: "2026-09-09", tokens: 2000000 },
        { startDate: "2026-09-10", tokens: 3000000 },
      ],
    },
  });
  const win = quota.windows[0];
  assert.equal(win.tokensUsed, 5000000);
  assert.equal(win.tokensRemaining, 5000000);
  assert.equal(win.costUsd, 25);
  assert.equal(win.costUsdHigh, 37.5);
  assert.equal(win.tokensFrom, "2026-09-09");
  assert.equal(win.tokensTo, "2026-09-10");
  assert.equal(win.costEstimated, true);
});

test("normalizeGrokQuota maps weekly credits and product split", () => {
  const quota = normalizeGrokQuota(
    {
      config: {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-09-13T14:29:56.587760+00:00" },
        creditUsagePercent: 82,
        productUsage: [
          { product: "GrokBuild", usagePercent: 81 },
          { product: "GrokChat" },
        ],
      },
    },
    { subscriptionTier: "SuperGrokPro" }
  );
  assert.equal(quota.available, true);
  assert.equal(quota.planLabel, "SuperGrok Pro");
  assert.equal(quota.windows[0].usedPercent, 82);
  assert.equal(quota.windows[0].remainingPercent, 18);
  assert.equal(quota.windows[0].windowLabel, "7d");
  assert.deepEqual(quota.products, [{ product: "GrokBuild", usedPercent: 81 }]);
});

test("fetchGrokAccountQuota uses injected login and does not invent 0% on 401", async () => {
  const quota = await fetchGrokAccountQuota({
    readAuth: () => ({ key: "token" }),
    httpGet: async () => ({ status: 401, data: null }),
  });
  assert.equal(quota.available, false);
  assert.equal(quota.error.code, "AUTH_EXPIRED");
  assert.equal(quota.windows.length, 0);
});

test("registry accountQuota reads Codex app-server rate limits", async () => {
  const cwd = tmpDir("quota-codex");
  const holder = {};
  const registry = createEngineRegistry({
    getConnections: () => ({}),
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "x" }],
    createCodex: (opts) => {
      const adapter = new CodexAppServerAdapter({
        fake: true,
        cwd: opts.cwd,
        command: "codex",
        executionMode: opts.executionMode,
        onEvent: opts.onEvent,
        onApproval: opts.onApproval,
      });
      holder.codex = adapter;
      return adapter;
    },
    createGrok: () => {
      throw new Error("grok should not start");
    },
  });
  const quotaP = registry.accountQuota("codex", { project: cwd });
  await waitUntil(() => holder.codex && holder.codex.client);
  const answered = new Set();
  await replyMethod(holder.codex, "initialize", { userAgent: "test" }, answered);
  await replyMethod(holder.codex, "account/read", { account: { type: "chatgpt", planType: "plus" } }, answered);
  await replyMethod(holder.codex, "account/rateLimits/read", {
    rateLimits: {
      limitId: "codex",
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1730947200 },
      secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1731552000 },
      planType: "plus",
    },
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1730947200 },
        secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1731552000 },
        planType: "plus",
      },
    },
    rateLimitResetCredits: { availableCount: 1 },
  }, answered);
  await replyMethod(holder.codex, "account/usage/read", {
    summary: { lifetimeTokens: 99, peakDailyTokens: 3 },
    dailyUsageBuckets: [],
  }, answered);
  const quota = await quotaP;
  assert.equal(quota.engine, "codex");
  assert.equal(quota.available, true);
  assert.equal(quota.plan, "plus");
  assert.equal(quota.windows[0].usedPercent, 25);
  assert.equal(quota.windows[0].windowLabel, "5h");
  assert.equal(quota.windows[1].windowLabel, "7d");
  assert.equal(quota.resetCredits.availableCount, 1);
  assert.equal(quota.usage.lifetimeTokens, 99);
});

test("normalizeCodexQuota preserves reset credit grantedAt/expiresAt details sorted soonest-expiring first", () => {
  const quota = normalizeCodexQuota({
    account: { account: { type: "chatgpt", planType: "prolite" } },
    rateLimits: {
      rateLimits: { limitId: "codex", primary: { usedPercent: 36, windowDurationMins: 10080, resetsAt: 1796791550 } },
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          { id: "rc_later", resetType: "codexRateLimits", status: "available", grantedAt: 1795672692, expiresAt: 1798264692, title: "Full reset" },
          { id: "rc_sooner", resetType: "codexRateLimits", status: "available", grantedAt: 1794522395, expiresAt: 1797114395, title: "Full reset" },
        ],
      },
    },
  });
  assert.equal(quota.resetCredits.availableCount, 2);
  assert.equal(quota.resetCredits.credits.length, 2);
  assert.equal(quota.resetCredits.credits[0].id, "rc_sooner");
  assert.equal(quota.resetCredits.credits[1].id, "rc_later");
  assert.equal(quota.resetCredits.credits[0].grantedAt, 1794522395);
  assert.equal(quota.resetCredits.credits[0].expiresAt, 1797114395);
  assert.ok(quota.resetCredits.credits[0].grantedAtIso.endsWith("Z"));
  assert.ok(quota.resetCredits.credits[0].expiresAtIso.endsWith("Z"));
  assert.equal(quota.resetCredits.nextExpiresAt, 1797114395);
});

test("normalizeAntigravityQuota and fetchAntigravityAccountQuota parse agy usage --json groups and ignore epoch reset sentinel", async () => {
  const sample = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.86237, reset_time: "2026-12-08T06:46:03Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.84223, reset_time: "2026-12-02T10:34:36Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.42945, reset_time: "2026-12-02T22:39:24Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
  };
  const parsed = normalizeAntigravityQuota(sample);
  assert.equal(parsed.engine, "antigravity");
  assert.equal(parsed.available, true);
  assert.equal(parsed.windows.length, 4);
  assert.equal(parsed.windows[0].name, "Gemini Models");
  assert.equal(parsed.windows[0].windowLabel, "7d");
  assert.equal(parsed.windows[0].remainingPercent, 86.2);
  assert.equal(parsed.windows[0].usedPercent, 13.8);
  assert.equal(parsed.windows[1].windowLabel, "5h");
  assert.equal(parsed.windows[2].name, "Claude and GPT models");
  assert.equal(parsed.windows[2].remainingPercent, 42.9);
  assert.equal(parsed.windows[3].remainingPercent, 100);
  assert.equal(parsed.windows[3].resetsAtIso, null);
  assert.equal(parsed.windows[3].resetsIn, null);

  const fetched = await fetchAntigravityAccountQuota({
    command: "synthetic-agy",
    runCommand: async () => ({ stdout: JSON.stringify(sample), stderr: "" }),
  });
  assert.equal(fetched.available, true);
  assert.equal(fetched.windows.length, 4);

  const authErr = await fetchAntigravityAccountQuota({
    command: "synthetic-agy",
    runCommand: async () => { throw new Error("not logged in"); },
  });
  assert.equal(authErr.available, false);
  assert.equal(authErr.error.code, "NOT_LOGGED_IN");
});

test("registry consumeAccountResetCredit sends idempotencyKey and creditId to Codex app-server", async () => {
  const cwd = tmpDir("quota-reset-codex");
  const holder = {};
  const registry = createEngineRegistry({
    getConnections: () => ({}),
    resolveEngines: () => [{ id: "codex", name: "Codex", found: true, versionText: "x" }],
    createCodex: (opts) => {
      const adapter = new CodexAppServerAdapter({
        fake: true,
        cwd: opts.cwd,
        command: "codex",
        executionMode: opts.executionMode,
        onEvent: opts.onEvent,
        onApproval: opts.onApproval,
      });
      holder.codex = adapter;
      return adapter;
    },
    createGrok: () => { throw new Error("grok should not start"); },
  });
  const consumeP = registry.consumeAccountResetCredit("codex", {
    creditId: "RateLimitResetCredit_test1",
    idempotencyKey: "idem-reset-1",
  }, { project: cwd });
  await waitUntil(() => holder.codex && holder.codex.client);
  const answered = new Set();
  await replyMethod(holder.codex, "initialize", { userAgent: "test" }, answered);
  const req = await replyMethod(holder.codex, "account/rateLimitResetCredit/consume", { outcome: "reset" }, answered);
  assert.deepEqual(req.params, { idempotencyKey: "idem-reset-1", creditId: "RateLimitResetCredit_test1" });
  const res = await consumeP;
  assert.deepEqual(res, { outcome: "reset" });
  await assert.rejects(() => registry.consumeAccountResetCredit("grok", { idempotencyKey: "x" }), /Codex/);
});

test("HTTP /api/quota includes Antigravity and POST /api/quota/reset-credit consumes reset credit and refreshes quota", async (t) => {
  const { createRelay } = require("../lib/relay");
  const { createAppServer } = require("../lib/http");
  const path = require("node:path");
  const fs = require("node:fs");
  const root = tmpDir("quota-http");
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    nativeHistory: { home: path.join(root, "home"), roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] } },
  });
  let availableCount = 2;
  const consumed = [];
  relay.registry.accountQuota = async (id) => {
    if (id === "codex") {
      return {
        engine: "codex", source: "cli", available: true, auth: "chatgpt", plan: "prolite", planLabel: "Pro Lite",
        windows: [{ id: "codex:primary", name: "Codex", kind: "primary", usedPercent: 36, remainingPercent: 64, windowDurationMins: 10080, windowLabel: "7d", resetsAt: 1796791550, resetsAtIso: "2026-12-09T00:00:00.000Z", resetsIn: "7 天后重置", reached: false }],
        products: [],
        resetCredits: { availableCount, credits: availableCount > 0 ? [{ id: "rc_1", status: "available", grantedAt: 1794522395, expiresAt: 1797114395 }] : [] },
        usage: null, error: null, fetchedAt: new Date().toISOString(),
      };
    }
    if (id === "antigravity") {
      return fetchAntigravityAccountQuota({
        command: "synthetic-agy",
        runCommand: async () => ({
          stdout: JSON.stringify({
            status: "SUCCESS",
            command: { data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.86, reset_time: "2026-12-08T06:46:03Z" }] }] } },
          }),
        }),
      });
    }
    return null;
  };
  relay.registry.consumeAccountResetCredit = async (id, params) => {
    consumed.push({ id, ...params });
    availableCount = Math.max(0, availableCount - 1);
    return { outcome: "reset" };
  };
  relay._quotaDeps = { readAuth: () => null };
  const server = createAppServer({ relay, publicDir: path.resolve(__dirname, "../../v05"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const qRes = await fetch(`${base}/api/quota`);
  assert.equal(qRes.status, 200);
  const qJson = await qRes.json();
  assert.ok(qJson.accounts.some((a) => a.engine === "codex" && a.resetCredits.availableCount === 2));
  assert.ok(qJson.accounts.some((a) => a.engine === "antigravity" && a.available && a.windows[0].remainingPercent === 86));

  const rRes = await fetch(`${base}/api/quota/reset-credit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ engine: "codex", creditId: "rc_1", idempotencyKey: "http-idem-1" }),
  });
  assert.equal(rRes.status, 200);
  const rJson = await rRes.json();
  assert.equal(rJson.ok, true);
  assert.equal(rJson.outcome, "reset");
  assert.deepEqual(consumed, [{ id: "codex", creditId: "rc_1", idempotencyKey: "http-idem-1" }]);
  assert.equal(rJson.quota.accounts.find((a) => a.engine === "codex").resetCredits.availableCount, 1);
});

test("HTTP /api/quota?engine=<id> isolates single-engine fetch and /api/harnesses?auth=1 upgrades local auth on demand without leaking tokens", async (t) => {
  const fs = require("fs");
  const path = require("path");
  const { EventEmitter } = require("events");
  const { createRelay } = require("../lib/relay");
  const { createAppServer } = require("../lib/http");
  const { createHarnessScanner } = require("../lib/harnesses");

  const root = tmpDir("quota-engine-auth");
  const authFile = path.join(root, "auth.json");
  const fakePayload = Buffer.from(JSON.stringify({ email: "jwt-user@example.com" })).toString("base64url");
  const syntheticJwt = `eyJhbGciOiJub25lIn0.${fakePayload}.sig`;
  const fakeCmd = path.join(root, "codex.exe");
  const present = new Set([fakeCmd]);
  const fsStub = {
    existsSync: (f) => present.has(f),
    promises: {
      async stat(f) { if (!present.has(f)) throw Error("ENOENT"); return { isFile: () => true }; },
      async readFile(f) {
        if (f !== authFile) throw Error("ENOENT");
        return JSON.stringify({ tokens: { id_token: syntheticJwt, access_token: "synthetic_secret_tok_9999" } });
      },
    },
  };
  const spawnStub = (_cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.kill = () => true;
    queueMicrotask(() => {
      if (args[0] === "--version") child.stdout.emit("data", Buffer.from("codex-cli 0.171.0"));
      child.emit("close", 0);
    });
    return child;
  };
  const scanner = createHarnessScanner({
    fs: fsStub, spawn: spawnStub, platform: "win32", env: { PATH: "" }, readLocalAuth: false,
    catalog: [{ id: "codex", name: "Codex", protocol: "codex", bins: [], knownPaths: [fakeCmd], args: [] }],
    authSpecs: { codex: { files: [authFile] } },
  });
  t.after(() => scanner.close());

  // Cold startup scan preserves readLocalAuth: false isolation
  const cold = await scanner.scanHarnessesAsync(false);
  assert.equal(cold[0].auth.status, "unknown");
  assert.match(cold[0].auth.detail, /未读取本机登录文件/);

  // Explicit opt-in upgrades auth fast and extracts non-secret email from JWT without returning token
  const upgraded = await scanner.scanHarnessesAsync(false, { allowLocalAuth: true });
  assert.equal(upgraded[0].auth.status, "ok");
  assert.match(upgraded[0].auth.detail, /jwt-user@example\.com/);
  assert.equal(JSON.stringify(upgraded).includes("synthetic_secret_tok_9999"), false);

  // Per-engine /api/quota?engine=codex must not block on antigravity or grok
  const relay = createRelay({
    dataDir: path.join(root, "data"),
    noModelCalls: true,
    harnessOptions: { readLocalAuth: false },
    engineOptions: { resolverOptions: { readLoginStatus: false } },
  });
  const queried = [];
  relay.registry.accountQuota = async (id) => {
    queried.push(id);
    if (id === "codex") {
      return { engine: "codex", source: "cli", available: true, auth: "chatgpt", plan: "pro", planLabel: "Pro", windows: [{ id: "codex:primary", name: "Codex", kind: "primary", usedPercent: 20, remainingPercent: 80, windowDurationMins: 10080, windowLabel: "7d", reached: false }], products: [], resetCredits: null, usage: null, error: null, fetchedAt: new Date().toISOString() };
    }
    if (id === "antigravity") {
      return { engine: "antigravity", source: "cli", available: true, auth: "google", plan: null, planLabel: null, windows: [{ id: "antigravity:gemini-weekly", name: "Gemini Models", kind: "secondary", usedPercent: 10, remainingPercent: 90, windowDurationMins: 10080, windowLabel: "7d", reached: false }], products: [], resetCredits: null, usage: null, error: null, fetchedAt: new Date().toISOString() };
    }
    return null;
  };
  relay._quotaDeps = { readAuth: () => { queried.push("grok"); return null; } };
  const server = createAppServer({ relay, publicDir: path.resolve(__dirname, "../../v05"), port: 0 });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const cRes = await fetch(`${base}/api/quota?engine=codex`);
  assert.equal(cRes.status, 200);
  const cJson = await cRes.json();
  assert.deepEqual(queried, ["codex"]);
  assert.equal(cJson.account.engine, "codex");
  assert.equal(cJson.accounts.length, 1);

  const aRes = await fetch(`${base}/api/quota?engine=antigravity`);
  assert.equal(aRes.status, 200);
  const aJson = await aRes.json();
  assert.deepEqual(queried, ["codex", "antigravity"]);
  assert.equal(aJson.account.engine, "antigravity");
  assert.equal(aJson.accounts.length, 2);
});
