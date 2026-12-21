"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { detectTier, parseTierOverride } = require("../lib/antigravity-tier");
const { normalizeAntigravityQuota, fetchAntigravityAccountQuota } = require("../lib/account-quota");

const ultra20 = { tier: "ultra-20x", tierLabel: "Google AI Ultra 20x" };
const ultra5 = { tier: "ultra-5x", tierLabel: "Google AI Ultra 5x" };
const pro = { tier: "g1-pro-tier", tierLabel: "Google AI Pro" };
const groups = [
  { name: "Gemini Pro", buckets: [{ window: "5h", remaining_fraction: 0.25 }] },
];

test("Cloud Code paid tier beats fallback free tier, model names and unrelated quotas", () => {
  const load = { paidTier: { id: "g1-pro-tier", name: "Google AI Pro" }, currentTier: { id: "free-tier" } };
  const summary = { quotaBuckets: [{ modelId: "ultra-20x", multiplier: 20 }] };
  const models = { models: { "gemini-pro": { tier: "ultra-5x" } }, plan: "Ultra 5x" };
  assert.deepEqual(detectTier(load, summary, models), pro);
  assert.deepEqual(detectTier({ tierId: "g1-ultra-tier", tierName: "Google AI Ultra" }),
    { tier: "g1-ultra-tier", tierLabel: "Google AI Ultra" });
  assert.deepEqual(detectTier({ current_tier: { id: "standard-tier" } }),
    { tier: "standard-tier", tierLabel: "Standard" });
  assert.deepEqual(detectTier({ tier: "legacy-tier" }), { tier: "legacy-tier", tierLabel: "Legacy" });
});

test("Only explicit Ultra multipliers refine a generic subscription", () => {
  const generic = { paidTier: { id: "g1-ultra-tier" } };
  assert.deepEqual(detectTier(generic, { subscription: { planName: "Ultra (20×)" } }), ultra20);
  assert.deepEqual(detectTier(generic, { quotaMultiplier: 20 }), ultra20);
  assert.deepEqual(detectTier(generic, { plan: "ultra", planLabel: "Ultra5x" }), ultra5);
  assert.deepEqual(detectTier({ tier: "g1-ultra-tier", tierLabel: "Google AI Ultra 5x" }), ultra5);
  assert.deepEqual(detectTier({ tier: "ultra-20x" }, { tier: "ultra-5x" }), ultra20);
  assert.deepEqual(detectTier({ paidTier: { id: "g1-ultra-tier", quotaMultiplier: 20 } }), ultra20);
  assert.deepEqual(detectTier({ account: { subscription_tier: "ULTRA", usage_multiplier: "5X" } }), ultra5);
  assert.deepEqual(detectTier({ subscriptionInfo: { planTier: "SUBSCRIPTION_TIER_ULTRA_20X" } }), ultra20);
  assert.deepEqual(detectTier({ plan_info: { id: "g1-pro-tier" } }), pro);
  assert.deepEqual(detectTier({ paidTier: { id: "g1-ultra-tier", tierLabel: "Ultra 20x" } }), ultra20);
  assert.deepEqual(detectTier({ data: { userQuotaSummary: { tierId: "g1-ultra-20x-tier" } } }), ultra20);
  assert.deepEqual(detectTier({ userTier: { display_name: "Google One AI Ultra 5倍" } }), ultra5);
  assert.deepEqual(detectTier({ subscription: "Pro", multiplier: 20 }),
    { tier: "pro", tierLabel: "Google AI Pro" });
  assert.deepEqual(detectTier({ tier: "Ultra", limit: 20, quota: 5, models: { multiplier: 20 } }),
    { tier: "ultra", tierLabel: "Google AI Ultra" });
  assert.deepEqual(detectTier(generic, { multiplier: 20 }, { tier: "Team", quotaMultiplier: 20 }),
    { tier: "g1-ultra-tier", tierLabel: "Google AI Ultra" });
  assert.equal(detectTier({ quotaMultiplier: 20 }), null);
});

test("Available products, model IDs, bare multipliers and unrelated metadata are not active plans", () => {
  const payload = {
    name: "Pro", id: "pro", planId: "unknown", tier: "Gemini Pro", groups, multiplier: 20,
    allowedTiers: [{ id: "g1-pro-tier" }], products: [{ subscription: "Plus" }],
    models: [{ displayName: "Pro", paidTier: "ultra-20x" }],
    buckets: [{ modelId: "Gemini Ultra", tier: "pro" }],
  };
  assert.equal(detectTier(null, undefined, [], payload, Object.create({ plan: "team" })), null);
  assert.equal(detectTier({ tierName: "Not Pro", plan: "Free trial until 2027" }), null);
  assert.equal(detectTier({ subscription: { status: "expired", name: "Ultra 20x", plan: "Pro" } }), null);
  assert.equal(detectTier({ paidTier: { active: false, id: "g1-pro-tier" } }), null);
  const normalized = normalizeAntigravityQuota(payload);
  assert.equal(normalized.plan, null);
  assert.equal(normalized.planLabel, null);
  assert.equal(normalized.available, true);
});

test("Manual calibration accepts finite labels and common aliases, including clearing with null", () => {
  for (const value of ["Google AI Ultra 20x", "ultra20x", "ultra_20X", "Ultra 20×"]) {
    assert.deepEqual(parseTierOverride({ tier: value }), ultra20);
  }
  assert.deepEqual(parseTierOverride({ tierLabel: "Ultra 5X" }), ultra5);
  assert.deepEqual(parseTierOverride({ tier: "g1-ultra-tier", tierLabel: "Ultra 5x" }), ultra5);
  assert.deepEqual(parseTierOverride({ tier: "g1-pro-tier", tierLabel: "Pro" }), pro);
  for (const [tier, tierLabel] of [["team", "Team"], ["plus", "Google AI Plus"], ["free", "Free"],
    ["standard", "Standard"], ["legacy", "Legacy"], ["ultra", "Google AI Ultra"]]) {
    assert.deepEqual(parseTierOverride({ tier, tierLabel }), { tier, tierLabel });
  }
  for (const reset of [{ tier: null }, { tierLabel: null }, { tier: null, tierLabel: null }]) {
    assert.equal(parseTierOverride(reset), null);
  }
});

test("Conflicting or invalid manual tiers return a fixed, non-reflective 400 error", () => {
  for (const body of [null, {}, { tier: "pro", tierLabel: null }, { tier: "pro", tierLabel: "Free" },
    { tier: "ultra-5x", tierLabel: "Ultra 20x" }, { tier: "" }, { tier: "Ultra 200x" },
    { tier: "pr\no" },
    { tier: "__proto__" }, { tier: ["pro"] }, { tierLabel: "private-fixture" },
    { tier: { id: "pro" } }, { tierLabel: "a".repeat(101) }]) {
    assert.throws(() => parseTierOverride(body), err => err.statusCode === 400 &&
      err.code === "INVALID_TIER" && !err.message.includes("private-fixture"));
  }
});

test("agy usage keeps grouped quotas, trusted CLI account hint and explicit plan", async () => {
  const data = { groups, account_info: { email: "Owner@Example.test" }, plan_type: "ULTRA_5X" };
  const result = await fetchAntigravityAccountQuota({
    runCommand: async () => ({ stdout: JSON.stringify({ status: "SUCCESS", command: { data } }) }),
  });
  assert.equal(result.available, true);
  assert.equal(result.windows[0].remainingPercent, 25);
  assert.equal(result.plan, ultra5.tier);
  assert.equal(result.planLabel, ultra5.tierLabel);
  assert.equal(result.email, "owner@example.test");
  assert.equal(Object.hasOwn({ ...result }, "email"), false);
  assert.equal(JSON.stringify(result).includes("owner@example.test"), false);
  for (const email of ["other@example.test", "not-an-email", {}, 20]) {
    const conflict = normalizeAntigravityQuota({ email, command: { data } });
    assert.equal(conflict.emailConflict, true);
    assert.equal(conflict.email, undefined);
    assert.equal(JSON.stringify(conflict).includes("emailConflict"), false);
  }
  const missing = normalizeAntigravityQuota({ groups });
  assert.equal(missing.email, undefined);
  assert.equal(missing.emailConflict, undefined);
});

test("agy usage failures never expose command output, untrusted error codes, or stale successful data", async () => {
  const detail = "private-fixture";
  const revoked = "saved credentials are expired or revoked " + detail;
  const partial = normalizeAntigravityQuota({ error: revoked, command: { data: { groups, tier: "pro" } } });
  assert.equal(partial.available, false);
  assert.equal(partial.plan, null);
  assert.equal(partial.error.code, "NOT_LOGGED_IN");
  for (const [runCommand, expected] of [
    [async () => { throw Object.assign(new Error(detail), { code: detail }); }, "ANTIGRAVITY_QUOTA_FAILED"],
    [async () => { throw Object.assign(new Error(detail), { code: "TIMEOUT" }); }, "TIMEOUT"],
    [async () => { throw new Error(revoked); }, "NOT_LOGGED_IN"],
    [async () => JSON.stringify({ status: "ERROR", error: { message: revoked }, command: { data: { groups } } }), "NOT_LOGGED_IN"],
    [async () => JSON.stringify({ status: "ERROR", message: detail }), "ANTIGRAVITY_QUOTA_FAILED"],
  ]) {
    const result = await fetchAntigravityAccountQuota({ runCommand });
    assert.equal(result.available, false);
    assert.equal(result.error.code, expected);
    assert.equal(JSON.stringify(result).includes(detail), false);
  }
});

test("Expanded Antigravity and Workspace tier IDs and aliases are recognized while model names stay rejected", () => {
  assert.deepEqual(detectTier({ paidTier: { id: "google-one-ai-premium" } }), { tier: "pro", tierLabel: "Google AI Pro" });
  assert.deepEqual(detectTier({ paidTier: { id: "g1-pro-plan" } }), { tier: "pro", tierLabel: "Google AI Pro" });
  assert.deepEqual(detectTier({ currentTier: { id: "antigravity-starter" } }), { tier: "free", tierLabel: "Free" });
  assert.deepEqual(detectTier({ currentTier: { id: "gemini-code-assist-enterprise" } }), { tier: "enterprise", tierLabel: "Gemini Enterprise" });
  assert.deepEqual(detectTier({ paidTier: { name: "Team Premium" } }), { tier: "team-premium", tierLabel: "Team Premium" });
  assert.deepEqual(detectTier({ paidTier: { name: "Team Standard" } }), { tier: "team-standard", tierLabel: "Team Standard" });
  assert.deepEqual(detectTier({ paidTier: { id: "workspace-payg" } }), { tier: "payg", tierLabel: "Pay As You Go" });
  assert.deepEqual(parseTierOverride({ tier: "enterprise", tierLabel: "Enterprise" }), { tier: "enterprise", tierLabel: "Gemini Enterprise" });
  assert.deepEqual(parseTierOverride({ tier: "payg", tierLabel: "PAYG" }), { tier: "payg", tierLabel: "Pay As You Go" });
  assert.deepEqual(parseTierOverride({ tier: "team-premium", tierLabel: "Team Premium" }), { tier: "team-premium", tierLabel: "Team Premium" });
  // Model names must remain rejected
  assert.equal(detectTier({ tier: "Gemini Pro" }), null);
  assert.equal(detectTier({ tier: "Gemini Ultra" }), null);
});
