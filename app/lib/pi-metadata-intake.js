"use strict";
// Explicit execution intake only. Metadata reads and task resume never call this.
const {snapshotInput} = require("./tasks");
const {prepareSpaceInput, validateSpaceExecution} = require("./spaces");
const {findTeam, expandTeamSteps} = require("./teams");
const {PI_CONTEXT_SNAPSHOT, resolvePiContext, normalizePiContextPolicy} = require("./pi-context-policy");
const {PI_CACHE_POLICY, resolvePiCachePolicy, taskPiCachePolicy} = require("./pi-cache-policy");
const PI_METADATA_INTAKE = Symbol("trusted-pi-metadata-intake");
const fail = (statusCode, message) => Object.assign(new Error(message), {statusCode});
function cancelled(signal) {if (signal?.aborted) throw fail(409, "model_metadata_cancelled");}
async function waitForMetadata(pending, signal) {
  if (!signal) return pending;
  let onAbort;
  const aborted = new Promise((_resolve, reject) => {
    onAbort = () => reject(fail(409, "model_metadata_cancelled"));
    signal.addEventListener("abort", onAbort, {once: true});
    if (signal.aborted) onAbort();
  });
  // Intake cancellation must not depend on an optional transport honoring its
  // signal. The source manager still owns catalog timeout/cache/retry policy.
  try { return await Promise.race([pending, aborted]); }
  finally {signal.removeEventListener("abort", onAbort);}
}
function completeConfiguredModel(model, source, policy) {
  // These must be explicit declarations. A reasoning snapshot's fallback
  // 32768/4096 or a model-name match is not a configured capacity contract.
  if (!Array.isArray(model.input) || !model.input.includes("text") || model.input.some(kind => !["text", "image"].includes(kind))
    || new Set(model.input).size !== model.input.length || !Number.isSafeInteger(policy?.contextWindow)
    || !["explicit", "upstream"].includes(model.outputBudget?.mode) || source.api === "anthropic-messages" && model.outputBudget.mode !== "explicit") return false;
  try { resolvePiContext(model, source.api, policy, source); return true; }
  catch { return false; } // The normal metadata/policy path still validates it.
}
function workflowSelection(relay, sessionId, workflowId) {
  const state = relay.store.state, session = relay.getSession(sessionId), workflow = workflowId && state.workflows?.[workflowId];
  return JSON.stringify({project: session.project, spaceId: session.spaceId || null, spaceRevision: state.spaces?.[session.spaceId]?.revision || null,
    defaults: state.settings?.agentDefaults || {}, teams: state.settings?.teams || [], workflow: workflow ? {status: workflow.status, steps: workflow.steps?.map(step => ({engine: step.engine,
      model: step.model, sourceConnectionId: step.sourceConnectionId, sourceConnectionRevision: step.sourceConnectionRevision, memberId: step.memberId,
      status: step.status, taskId: step.taskId, sessionId: step.sessionId}))} : null});
}
function frozen(session, input, source, tasks) {
  const matches = snapshot => snapshot?.binding?.model === input.model && snapshot.binding.api === source.api
    && snapshot.binding.sourceConnectionId === source.id && snapshot.binding.sourceConnectionRevision === source.revision;
  if (matches(session.piContextSnapshot) || session.piBinding || session.nativeIds?.pi || session.engine === "pi" && session.nativeId) return true;
  if ((session.messages || []).some(message => message?.engine === "pi" && matches(message.piContextSnapshot))) return true;
  return Object.values(tasks).some(task => task?.sessionId === session.id && (task.input?.engine || task.engine) === "pi"
    && task.input?.model === input.model && task.input?.sourceConnectionId === source.id
    && (task.input.sourceConnectionRevision == null || task.input.sourceConnectionRevision === source.revision));
}
function assertPiMetadataIntake(relay, input) {
  for (const pin of input?.[PI_METADATA_INTAKE] || []) {
    const current = relay.modelSources?.get(pin.sourceConnectionId);
    if (!current || current.revision !== pin.sourceConnectionRevision || current.api !== pin.api || current.baseUrl !== pin.baseUrl
      || !current.models?.some(model => model.id === pin.modelId)) throw fail(409, "模型来源配置已变化，请重新确认任务");
    if (pin.configuredContextPolicy) {
      let signature;
      try { signature = JSON.stringify(normalizePiContextPolicy(relay.store.state.settings?.piContextPolicy)); } catch { /* A changed invalid setting also invalidates preparation. */ }
      if (signature !== pin.configuredContextPolicy) throw fail(409, "Pi 上下文设置已变化，请重新确认任务");
    }
    if (pin.selectionGuard && pin.selectionGuard.signature !== workflowSelection(relay, pin.selectionGuard.sessionId, pin.selectionGuard.workflowId)) throw fail(409, "工作流默认配置或团队空间已变化，请重新确认任务");
  }
  return input;
}
function attachPiMetadataIntake(relay) {
  if (relay.preparePiModelMetadata) return;
  const state = () => relay.store.state;
  function candidate(session, body, workflow = false) {
    const tasks = state().tasks || {};
    if (body?.[PI_CONTEXT_SNAPSHOT]) return {prepared: body};
    const key = body?.clientRequestId == null ? null : String(body.clientRequestId);
    if (key && Object.values(tasks).some(task => task?.sessionId === session.id && task.input?.clientRequestId === key)) return {prepared: body};
    let prepared = prepareSpaceInput(relay, session, body, {workflow});
    const input = snapshotInput(prepared, session, state().settings, state().projects);
    if (input.engine !== "pi") return {prepared};
    prepared = { ...prepared, [PI_CACHE_POLICY]: input[PI_CACHE_POLICY] };
    if (!input.text.trim() && !input.attachments.length) throw fail(400, "请输入消息或添加附件");
    relay.assertNativeHistoryWritable?.(session, input.engine);
    for (const id of input.attachments) {
      const file = relay.files?.get(id);
      if (!file || file.sessionId !== session.id) throw fail(400, "附件无效");
    }
    if (!input.sourceConnectionId || typeof relay.modelSources?.get !== "function") throw fail(400, "请选择已配置的模型来源");
    const source = relay.modelSources.get(input.sourceConnectionId);
    if (!source || !Number.isSafeInteger(source.revision)) throw fail(400, "模型来源不存在");
    if (input.sourceConnectionRevision != null && input.sourceConnectionRevision !== source.revision) throw fail(409, "模型来源配置已变化，请新建承接任务");
    const selected = source.models?.find(model => model.id === input.model) || (!input.model ? source.models?.[0] : null);
    if (!selected) throw fail(400, "请选择该来源已配置的模型");
    input.model = selected.id; input.sourceConnectionRevision = source.revision;
    validateSpaceExecution(relay, session, input);
    if (frozen(session, input, source, tasks)) return {prepared};
    const pin = {sourceConnectionId: source.id, sourceConnectionRevision: source.revision, api: source.api, baseUrl: source.baseUrl, modelId: selected.id};
    if (completeConfiguredModel(selected, source, input.piContextPolicy)) pin.configuredContextPolicy = JSON.stringify(input.piContextPolicy);
    return {prepared: {...prepared, engine: input.engine, model: selected.id, sourceConnectionId: source.id, sourceConnectionRevision: source.revision}, pin};
  }
  async function fetchPins(pins, signal) {
    cancelled(signal);
    const sources = [...new Map(pins.filter(pin => !pin.configuredContextPolicy).map(pin => [pin.sourceConnectionId, pin])).values()];
    if (typeof relay.modelSources?.ensureModelMetadata === "function") await waitForMetadata(
      Promise.all(sources.map(pin => relay.modelSources.ensureModelMetadata(pin.sourceConnectionId, {expectedRevision: pin.sourceConnectionRevision, signal}))), signal);
    cancelled(signal);
  }
  relay.assertPiMetadataIntake = input => assertPiMetadataIntake(relay, input);
  relay.preparePiModelMetadata = async (sessionId, input, {signal} = {}) => {
    cancelled(signal);
    if (relay.noModelCalls) return input;
    const session = relay.getSession(sessionId), result = candidate(session, input);
    if (!result.pin) return result.prepared;
    await fetchPins([result.pin], signal);
    return assertPiMetadataIntake(relay, {...result.prepared, [PI_METADATA_INTAKE]: [result.pin]});
  };
  relay.prepareWorkflowPiMetadata = async (body, {signal, action = "create"} = {}) => {
    cancelled(signal);
    if (relay.noModelCalls || action === "create" && !body?.autoStart) return body;
    if (action !== "create" && body?.id && !body.piMetadataPolicyVersion) return body;
    const workflows = state().workflows || {};
    if (action === "create" && body?.clientRequestId && Object.values(workflows).some(workflow => workflow?.sessionId === body.sessionId && workflow.clientRequestId === body.clientRequestId)) return body;
    if (action !== "create" && ["running", "completed", "cancelled"].includes(body?.status)) return body;
    const parent = relay.getSession(body?.sessionId), settings = state().settings || {};
    body = { ...body, [PI_CACHE_POLICY]: Object.freeze(resolvePiCachePolicy(body, settings)) };
    const selectionGuard = {sessionId: parent.id, workflowId: action === "create" ? null : body.id,
      signature: workflowSelection(relay, parent.id, action === "create" ? null : body.id)};
    let steps = body.steps;
    if ((!Array.isArray(steps) || !steps.length) && body.teamId) {
      const team = findTeam(settings, body.teamId);
      if (!team) throw fail(400, "团队不存在");
      if (!String(body.goal || "").trim()) throw fail(400, "使用团队模板时请提供 goal");
      steps = expandTeamSteps(team, body.goal);
    }
    if (!Array.isArray(steps) || !steps.length || steps.length > 12) throw fail(400, "请提供 1 至 12 个工作流步骤");
    const pins = [];
    for (const step of steps) {
      if (!step || typeof step !== "object" || Array.isArray(step)) throw fail(400, "工作流步骤无效");
      const acceptedStep = action !== "create" && body.id && step.id && state().workflows?.[body.id]?.steps?.find(saved => saved.id === step.id);
      if (acceptedStep?.piContextSnapshot) continue;
      if (["completed", "skipped"].includes(step.status) || step.taskId && state().tasks?.[step.taskId]) continue;
      const defaults = settings.agentDefaults?.[step.engine] || {};
      const preparedStep = {...step, sourceConnectionId: step.sourceConnectionId || defaults.sourceConnectionId || null,
        sourceConnectionRevision: step.sourceConnectionRevision || (!step.sourceConnectionId ? defaults.sourceConnectionRevision : null) || null,
        [PI_CACHE_POLICY]: acceptedStep ? Object.freeze(taskPiCachePolicy(acceptedStep)) : body[PI_CACHE_POLICY]};
      const child = step.sessionId && state().sessions?.[step.sessionId] || {id: "__unaccepted_workflow_metadata__", project: parent.project,
        engine: step.engine, model: step.model || null, sourceConnectionId: preparedStep.sourceConnectionId, sourceConnectionRevision: preparedStep.sourceConnectionRevision,
        spaceId: parent.spaceId || null, memberId: null, messages: [], draftAttachments: []};
      const result = candidate(child, preparedStep, true);
      if (result.pin) pins.push({...result.pin, selectionGuard});
    }
    await fetchPins(pins, signal);
    return assertPiMetadataIntake(relay, {...body, [PI_METADATA_INTAKE]: pins});
  };
}
module.exports = {attachPiMetadataIntake, assertPiMetadataIntake, PI_METADATA_INTAKE};
