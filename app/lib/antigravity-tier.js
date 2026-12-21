"use strict";

const LABELS = {
  "ultra-20x": "Google AI Ultra 20x",
  "ultra-5x": "Google AI Ultra 5x",
  ultra: "Google AI Ultra",
  pro: "Google AI Pro",
  "team-premium": "Team Premium",
  "team-standard": "Team Standard",
  team: "Team",
  enterprise: "Gemini Enterprise",
  payg: "Pay As You Go",
  plus: "Google AI Plus",
  free: "Free",
  standard: "Standard",
  legacy: "Legacy",
};

const KEY_ALIASES = {
  aipremium: "pro",
  premium: "pro",
  pro2tb: "pro",
  starter: "free",
  teamstandard: "team-standard",
  teampremium: "team-premium",
  geminiforbusiness: "team",
  geminiforbusinessstandard: "team-standard",
  geminiforbusinesspremium: "team-premium",
  business: "team",
  geminienterprise: "enterprise",
  enterpriseplus: "enterprise",
  payasyougo: "payg",
  workspacepayg: "payg",
  gcppayg: "payg",
  cloudpayg: "payg",
  googlecloudprojectpayasyougo: "payg",
};

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function field(obj, name) {
  if (!record(obj)) return undefined;
  if (Object.hasOwn(obj, name)) return obj[name];
  const snake = name.replace(/[A-Z]/g, c => "_" + c.toLowerCase());
  return Object.hasOwn(obj, snake) ? obj[snake] : undefined;
}

// Match complete, known plan names only. In particular "Gemini Pro" is a model.
function parseName(value) {
  if (typeof value !== "string" || !value || value.length > 100 || /[\0-\x1f\x7f]/.test(value)) return null;
  const raw = value.normalize("NFKC").trim().toLowerCase();
  const key = raw.replace(/^(?:(?:subscription|user)[_-])?(?:tier|plan)(?:[_-]type)?[_-]/, "")
    .replace(/[×倍]/g, "x").replace(/[\s_()-]+/g, "")
    .replace(/^(?:antigravity|geminicodeassist|g1|google(?:one)?(?:ai)?)/, "")
    .replace(/(?:tier|plan|quota)$/, "");
  const ultra = /^ultra(?:tier)?(?:(5|20)x|x(5|20))$/.exec(key);
  const mapped = ultra ? "ultra-" + (ultra[1] || ultra[2]) + "x" : (KEY_ALIASES[key] || key);
  if (!Object.hasOwn(LABELS, mapped)) return null;
  // Existing stored Cloud Code plan IDs must survive a refresh.
  const tier = !ultra && (raw === mapped + "-tier" || raw === "g1-" + mapped + "-tier") ? raw : mapped;
  return { tier, tierLabel: LABELS[mapped] };
}

function multiplier(obj, withPlan) {
  const keys = ["tierMultiplier", "planMultiplier", "quotaMultiplier", "usageMultiplier"];
  if (withPlan) keys.push("multiplier");
  for (const key of keys) {
    const value = field(obj, key);
    if (typeof value !== "string" && typeof value !== "number") continue;
    const match = /^(5|20)\s*[x×倍]?$/i.exec(String(value).trim());
    if (match) return parseName("ultra-" + match[1] + "x");
  }
  return null;
}

function refinesUltra(first, next) {
  return first?.tierLabel === LABELS.ultra && /^ultra-(?:5|20)x$/.test(next?.tier);
}

function moreSpecific(first, next) {
  return !first || refinesUltra(first, next) ? next : first;
}

function inactive(value) {
  const status = field(value, "status");
  return field(value, "active") === false || field(value, "isActive") === false ||
    (typeof status === "string" && /^(?:inactive|expired|cancelled|canceled|available|eligible)$/i.test(status));
}

function readPlan(obj, key) {
  const value = field(obj, key);
  let result = parseName(value);
  if (record(value)) {
    if (inactive(value)) return null;
    for (const part of ["id", "tierId", "planId", "name", "displayName", "label", "tierName", "planName",
      "tierLabel", "planLabel", "type", "tierType", "planType"]) {
      result = moreSpecific(result, parseName(field(value, part)));
    }
  }
  for (const suffix of ["Id", "Name", "Label", "Type"]) {
    result = moreSpecific(result, parseName(field(obj, key + suffix)));
  }
  if (result?.tierLabel === LABELS.ultra) return multiplier(value, true) || multiplier(obj, true) || result;
  return result;
}

// Only account-level fields are evidence. Never walk allowedTiers, products,
// models, groups or quota buckets, even if they mention a different plan.
function detectTier(...payloads) {
  let result = null;
  for (const payload of payloads) {
    result = moreSpecific(result, parseName(payload));
    const data = field(field(payload, "command"), "data") || field(payload, "data") || payload;
    const scopes = [data, payload, ...["account", "accountInfo", "user", "usage", "subscription",
      "subscriptionInfo", "planInfo", "quotaSummary", "userQuotaSummary"].map(key => field(data, key))];
    for (const scope of new Set(scopes.filter(record))) {
      if (inactive(scope)) continue;
      let fromScope = null;
      for (const key of ["paidTier", "currentTier", "subscriptionTier", "subscriptionPlan",
        "currentPlan", "userTier", "planTier", "tier", "plan", "subscription", "subscriptionInfo", "planInfo"]) {
        fromScope = moreSpecific(fromScope, readPlan(scope, key));
      }
      // A separate quota summary may only supply the explicit quota multiplier.
      if (!fromScope && result?.tierLabel === LABELS.ultra) fromScope = multiplier(scope, false);
      result = moreSpecific(result, fromScope);
    }
    if (result && result.tierLabel !== LABELS.ultra) return result;
  }
  return result;
}

function invalidTier() {
  throw Object.assign(new Error("套餐标记无效或套餐名称不匹配"), {
    statusCode: 400, code: "INVALID_TIER",
  });
}

function parseTierOverride(body) {
  if (!record(body)) invalidTier();
  const values = ["tier", "tierLabel"].filter(k => Object.hasOwn(body, k)).map(k => body[k]);
  if (!values.length) invalidTier();
  if (values.every(value => value === null)) return null;
  let result = null;
  for (const value of values) {
    const next = parseName(value);
    if (!next) invalidTier();
    if (result && result.tierLabel !== next.tierLabel &&
      !refinesUltra(result, next) && !refinesUltra(next, result)) invalidTier();
    result = moreSpecific(result, next);
  }
  return result;
}

module.exports = { detectTier, parseTierOverride };
