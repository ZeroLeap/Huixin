"use strict";

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const sum = values => values.every(value => value !== null) && Number.isSafeInteger(values.reduce((a, b) => a + b, 0)) ? values.reduce((a, b) => a + b, 0) : null;
const INCLUSIVE_SOURCES = new Set(["codex_turn_total", "codex_last_call", "grok_prompt", "grok_last_call", "native_turn", "native_result"]);

function inputAccounting(usage) {
  const u = usage && typeof usage === "object" ? usage : {};
  const input = count(u.inputTokens), output = count(u.outputTokens), rawRead = count(u.cachedInputTokens), rawWrite = count(u.cacheWriteInputTokens);
  const pi = u.usageSource === "pi_turn", meta = u.cacheAccounting;
  const cacheEvidence = pi && meta?.version === 1 && meta.basis === "provider_request_observer"
    && count(meta.requestCount) > 0 && meta.coverageComplete === true ? meta : null;
  const observed = (key, known) => cacheEvidence?.[known] === true ? count(cacheEvidence[key]) : null;
  const hasKnownSource = u.usageSource === "pi_turn" || INCLUSIVE_SOURCES.has(u.usageSource);
  const nativeTotal = count(u.totalTokens);
  const nativeExclusive = (u.usageSource === "native_result" || u.usageSource === "native_turn")
    && typeof u.inputIncludesCached !== "boolean"
    && input !== null && output !== null && nativeTotal !== null
    && ((rawRead !== null && rawRead > 0) || (rawWrite !== null && rawWrite > 0))
    && sum([input, rawRead ?? 0, rawWrite ?? 0, output]) === nativeTotal;
  const includesCached = typeof u.inputIncludesCached === "boolean"
    ? u.inputIncludesCached
    : u.usageSource === "pi_turn"
      ? false
      : nativeExclusive
        ? false
        : INCLUSIVE_SOURCES.has(u.usageSource)
          ? true
          : null;
  const read = pi ? observed("cachedInputTokens", "readKnown") : rawRead !== null ? rawRead : hasKnownSource && input !== null ? 0 : null;
  const write = pi ? observed("cacheWriteInputTokens", "writeKnown") : rawWrite !== null ? rawWrite : hasKnownSource && input !== null ? 0 : null;
  const sdkExactPrompt = pi && input !== null && output !== null && nativeTotal !== null
    && ((rawRead !== null && rawRead > 0) || (rawWrite !== null && rawWrite > 0))
    && sum([input, rawRead ?? 0, rawWrite ?? 0, output]) === nativeTotal
    ? sum([input, rawRead ?? 0, rawWrite ?? 0])
    : null;
  const prompt = pi ? (observed("promptInputTokens", "promptKnown") ?? sdkExactPrompt) : includesCached === false ? sum([input, read, write]) : includesCached === true ? input : null;
  const conflict = prompt !== null && (read !== null && read > prompt || read !== null && write !== null && read + write > prompt);
  const fresh = pi && meta ? observed("freshInputTokens", "freshKnown") : includesCached === false ? input : includesCached === true && prompt !== null && read !== null && write !== null && !conflict ? prompt - read - write : null;
  const hitKnown = prompt !== null && read !== null && !conflict && (!pi || cacheEvidence?.complete === true && u.usageComplete !== false);
  return { prompt, fresh, output, read, write, cacheEvidenceKnown: pi ? hitKnown : null, hitRead: hitKnown ? read : null, hitInput: hitKnown ? prompt : null,
    breakdownKnown: prompt !== null && fresh !== null && read !== null && write !== null && !conflict && sum([fresh, read, write]) === prompt
      && (!pi || cacheEvidence?.complete === true && u.usageComplete !== false),
    total: nativeTotal !== null ? nativeTotal : prompt !== null ? sum([prompt, output]) : null };
}
function emptyInputAccounting() {
  return {promptInputTokens: null, freshInputTokens: null, cacheHitReadTokens: null, cacheHitInputTokens: null,
    cacheHitUnknownTurns: 0, inputUnknownTurns: 0, inputBreakdownUnknownTurns: 0, outputUnknownTurns: 0};
}
function addInputAccounting(acc, usage) {
  const x = inputAccounting(usage);
  for (const [key, value] of [["promptInputTokens", x.prompt], ["freshInputTokens", x.fresh], ["cacheHitReadTokens", x.hitRead], ["cacheHitInputTokens", x.hitInput]]) {
    if (value !== null) acc[key] = (acc[key] || 0) + value;
  }
  if (x.hitInput === null) acc.cacheHitUnknownTurns++;
  if (x.prompt === null) acc.inputUnknownTurns++;
  if (!x.breakdownKnown) acc.inputBreakdownUnknownTurns++;
  if (x.output === null) acc.outputUnknownTurns++;
  return x;
}
module.exports = {inputAccounting, emptyInputAccounting, addInputAccounting};
