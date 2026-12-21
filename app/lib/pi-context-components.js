"use strict";
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Numeric-only view of the already instantiated Pi session. No prompt text is
// retained, and no provider request is made to obtain a classification.
const KEYS = ["messages", "systemTools", "systemPrompt", "skills", "memoryFiles", "unclassified"];
const count = value => Number.isSafeInteger(value) && value >= 0;
async function loadPiContextEstimators(runtimePath, estimateTokens) {
  try {
    const [compaction, transcript] = await Promise.all([
      import(pathToFileURL(path.join(path.dirname(runtimePath), "core/compaction/compaction.js")).href),
      import(pathToFileURL(path.resolve(path.dirname(runtimePath), "../../pi-ai/dist/utils/transcript.js")).href)
    ]);
    return { estimateTokens, estimateProjectedContextTokens: compaction.estimateProjectedContextTokens,
      getCurrentSystemMessage: transcript.getCurrentSystemMessage };
  } catch (_) {
    // Optional classification failure is exposed by method:'unavailable'. The
    // engine's own occupancy and execution remain authoritative and unaffected.
    return null;
  }
}
function emptyCategories() {
  return Object.fromEntries(KEYS.map(key => [key, { tokens: null,
    status: key === "skills" ? "unsupported" : key === "memoryFiles" ? "not_loaded" : "unknown" }]));
}
function unknownComponents(usedTokens) {
  const categories = emptyCategories();
  if (count(usedTokens)) categories.unclassified = { tokens: usedTokens, status: "reported" };
  return { basis: "pi_sdk_projection", estimated: true, complete: false, method: "unavailable", categories };
}
function contextBudget(session, model, usedTokens, capacityTokens) {
  let reserve = null, enabled = null;
  try {
    const settings = session?.settingsManager?.getCompactionSettings(model);
    if (count(settings?.reserveTokens)) reserve = settings.reserveTokens;
    if (typeof settings?.enabled === "boolean") enabled = settings.enabled;
  } catch (_) { /* An unavailable SDK setting remains explicitly unknown. */ }
  const capacity = count(capacityTokens) && capacityTokens > 0 ? capacityTokens : null;
  const remaining = capacity !== null && count(usedTokens) ? Math.max(capacity - usedTokens, 0) : null;
  const available = remaining === null ? null : enabled === false ? 0 : enabled === true && reserve !== null ? Math.min(reserve, remaining) : null;
  return { autoCompactEnabled: enabled, configuredReserveTokens: reserve, availableReserveTokens: available,
    freeTokens: available !== null ? remaining - available : null,
    triggerTokens: enabled === true && capacity !== null && reserve !== null ? Math.max(capacity - reserve, 0) : null,
    source: "pi_sdk_settings" };
}
function buildPiContextDetails({ session, model, usedTokens, capacityTokens, estimateTokens, estimateProjectedContextTokens, getCurrentSystemMessage, transformMessages }) {
  let components = unknownComponents(usedTokens);
  const budget = contextBudget(session, model, usedTokens, capacityTokens);
  if (!count(usedTokens)) return { components, budget };
  try {
    if (![estimateTokens, estimateProjectedContextTokens, getCurrentSystemMessage].every(fn => typeof fn === "function")) return { components, budget };
    const projection = session.sessionManager.buildSessionProjection();
    const branch = session.sessionManager.getBranch();
    const estimate = estimateProjectedContextTokens(projection, branch);
    if (!count(estimate.tokens) || estimate.tokens !== usedTokens) return { components, budget };
    const messages = transformMessages ? transformMessages(projection.messages) : projection.messages;
    const categories = emptyCategories();
    for (const key of ["messages", "systemTools", "systemPrompt"]) categories[key] = { tokens: 0, status: "estimated" };
    categories.unclassified = { tokens: 0, status: "reported" };
    const add = (key, tokens) => {
      if (!count(tokens) || !count(categories[key].tokens + tokens)) throw new Error("Invalid context estimate");
      categories[key].tokens += tokens;
    };
    const classifySystem = message => {
      let rest = { ...message }, previous = estimateTokens(rest);
      if (!count(previous)) throw new Error("Invalid system estimate");
      // Successive differences preserve the SDK's ceil(chars / 4) rounding.
      const remove = (key, change) => {
        rest = change(rest);
        const next = estimateTokens(rest);
        if (!count(next) || next > previous) throw new Error("Invalid system difference");
        add(key, previous - next); previous = next;
      };
      remove("systemTools", value => { const copy = { ...value }; delete copy.toolsAdded; return copy; });
      for (const section of ["skills", "project_context"]) {
        remove("unclassified", value => {
          const sections = { ...value.sections }; delete sections[section];
          return { ...value, sections };
        });
      }
      add("systemPrompt", previous);
    };
    const classify = message => message.role === "system" ? classifySystem(message) : add("messages", estimateTokens(message));
    const anchored = Number.isInteger(estimate.lastUsageIndex) && estimate.lastUsageIndex >= 0;
    const system = getCurrentSystemMessage(messages);
    if (system) classifySystem(system);
    for (const message of messages) if (message.role !== "system") classify(message);
    const fullTotal = KEYS.reduce((total, key) => total + (categories[key].tokens ?? 0), 0);
    if (anchored) {
      if (!count(fullTotal) || fullTotal <= 0 || categories.unclassified.tokens !== 0) return { components, budget };
      let assigned = 0;
      for (const key of ["messages", "systemTools", "systemPrompt"]) {
        // Integer arithmetic avoids overflow/rounding errors at safe-integer boundaries.
        const tokens = Number(BigInt(usedTokens) * BigInt(categories[key].tokens) / BigInt(fullTotal));
        categories[key].tokens = tokens; assigned += tokens;
      }
      categories.messages.tokens += usedTokens - assigned;
    }
    const sum = KEYS.reduce((total, key) => total + (categories[key].tokens ?? 0), 0);
    if (count(sum) && sum === usedTokens) components = { basis: "pi_sdk_projection", estimated: true,
      complete: !anchored && categories.unclassified.tokens === 0, method: anchored ? "usage_anchor_scaled" : "full_estimate", categories };
  } catch (_) { /* Keep the authoritative occupancy; classification unavailable. */ }
  return { components, budget };
}
function normalizePiContextDetails(input, usedTokens, capacityTokens) {
  const result = {};
  if (input?.components) {
    const value = input.components, categories = emptyCategories();
    let valid = value.basis === "pi_sdk_projection" && value.estimated === true
      && ["full_estimate", "usage_anchor", "usage_anchor_scaled"].includes(value.method);
    for (const key of KEYS) {
      const item = value.categories?.[key];
      const status = key === "skills" ? "unsupported" : key === "memoryFiles" ? "not_loaded" : null;
      if (status) valid &&= item?.tokens === null && item?.status === status;
      else {
        valid &&= !!item && (item.tokens === null || count(item.tokens))
          && (item.tokens === null ? item.status === "unknown" : item.status === (key === "unclassified" ? "reported" : "estimated"))
          && (item.tokens === null ? item.status === "unknown" : item.status !== "unknown");
        if (item) categories[key] = { tokens: item.tokens, status: item.status };
      }
    }
    const sum = KEYS.reduce((total, key) => total + (categories[key].tokens ?? 0), 0);
    valid &&= count(usedTokens) ? count(sum) && sum === usedTokens : KEYS.every(key => categories[key].tokens === null);
    if (value.method === "usage_anchor") valid &&= count(categories.unclassified.tokens) && categories.unclassified.tokens > 0 && value.complete !== true;
    if (value.method === "usage_anchor_scaled") valid &&= categories.unclassified.tokens === 0 && value.complete === false
      && ["messages", "systemTools", "systemPrompt"].every(key => count(categories[key].tokens));
    result.components = valid ? { basis: "pi_sdk_projection", estimated: true,
      complete: value.method === "full_estimate" && value.complete === true && categories.unclassified.tokens === 0 && ["messages", "systemTools", "systemPrompt"].every(key => count(categories[key].tokens)),
      method: value.method, categories } : unknownComponents(usedTokens);
  }
  if (input?.budget) {
    const reserve = input.budget.configuredReserveTokens, enabled = input.budget.autoCompactEnabled;
    if (input.budget.source === "pi_sdk_settings" && (reserve === null || count(reserve)) && (enabled === null || typeof enabled === "boolean")) {
      // Recompute budgets against this precise occupancy; do not trust arbitrary
      // peer-supplied free/reserve values or retain text in the event payload.
      result.budget = contextBudget({ settingsManager: { getCompactionSettings: () => ({ reserveTokens: reserve, enabled }) } }, null, usedTokens, capacityTokens);
    }
  }
  return result;
}
module.exports = { buildPiContextDetails, normalizePiContextDetails, loadPiContextEstimators };
