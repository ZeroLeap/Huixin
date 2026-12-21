"use strict";

const { resolvePiContext, legacyPiContext, validatePiContextSnapshot } = require("./pi-context-policy");

function hasNativePi(session) {
  return Boolean(session && (session.nativeIds?.pi || session.engine === "pi" && session.nativeId || session.piBinding));
}
function sameBinding(snapshot, model, api, source) {
  const binding = snapshot.binding;
  return binding.model === (model?.id || null) && binding.api === (api || null)
    && binding.sourceConnectionId === (source.id || source.sourceConnectionId || null)
    && binding.sourceConnectionRevision === (source.revision || source.sourceConnectionRevision || null);
}
function conflict() {
  return Object.assign(new Error("Pi 会话冻结配置与当前来源或模型不一致，请新建承接会话"), { statusCode: 409 });
}

// An existing session keeps its original request policy. Never consult today's
// global settings to replace a queued/previous turn's frozen output budget.
function resolveSessionPiContext(session, model, api, policy, source = {}, tasks = {}) {
  if (hasNativePi(session)) {
    const bound = session.piBinding || session;
    if (bound.sourceConnectionId && bound.sourceConnectionId !== (source.id || source.sourceConnectionId)
      || bound.sourceConnectionRevision != null && bound.sourceConnectionRevision !== (source.revision || source.sourceConnectionRevision)
      || bound.model && bound.model !== model?.id) throw conflict();
  }
  if (session?.piContextSnapshot) {
    const saved = validatePiContextSnapshot(session.piContextSnapshot);
    if (sameBinding(saved, model, api, source)) return saved;
    if (hasNativePi(session)) throw conflict();
  }
  for (const message of session?.messages || []) {
    if (message?.role !== "agent" || message.engine !== "pi" || !message.piContextSnapshot) continue;
    const saved = validatePiContextSnapshot(message.piContextSnapshot);
    if (sameBinding(saved, model, api, source)) return saved;
  }
  // A pre-upgrade queued attempt may not have produced a message or native ID
  // yet. Its accepted policy must win over a later follow-up's new defaults.
  const related = Object.values(tasks).filter(task => task && task.sessionId === session?.id
    && (task.input?.engine || task.engine) === "pi"
    && task.input?.model === model?.id
    && task.input?.sourceConnectionId === (source.id || source.sourceConnectionId || null));
  if (related.some(task => !task.input.piContextSnapshot && task.input.sourceConnectionRevision == null)) throw conflict();
  const accepted = related.filter(task => task.input?.sourceConnectionRevision === (source.revision || source.sourceConnectionRevision || null))
    .sort((left, right) => String(left.createdAt || "").localeCompare(String(right.createdAt || "")));
  for (const task of accepted) {
    if (!task.input.piContextSnapshot) return legacyPiContext(model, api, source);
    const saved = validatePiContextSnapshot(task.input.piContextSnapshot);
    if (sameBinding(saved, model, api, source)) return saved;
    throw conflict();
  }
  if (hasNativePi(session)) {
    const bound = session.piBinding || session;
    if (bound.sourceConnectionRevision == null || bound.sourceConnectionId !== (source.id || source.sourceConnectionId)
      || bound.model !== model?.id) throw conflict();
    return legacyPiContext(model, api, source);
  }
  return resolvePiContext(model, api, policy, source);
}

function rememberSessionPiContext(session, snapshot) {
  const accepted = validatePiContextSnapshot(snapshot);
  if (session.piContextSnapshot) {
    const previous = validatePiContextSnapshot(session.piContextSnapshot);
    if (sameBinding(previous, { id: accepted.binding.model }, accepted.binding.api, {
      id: accepted.binding.sourceConnectionId, revision: accepted.binding.sourceConnectionRevision,
    })) return; // Per-attempt trusted snapshots do not overwrite the session default.
    if (hasNativePi(session)) throw conflict();
  }
  session.piContextSnapshot = accepted;
}

function applyExplicitPiContextRebind(session, snapshot) {
  const accepted = validatePiContextSnapshot(snapshot);
  session.piContextSnapshot = accepted;
  return accepted;
}

module.exports = { resolveSessionPiContext, rememberSessionPiContext, applyExplicitPiContextRebind };
