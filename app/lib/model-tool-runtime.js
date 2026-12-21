"use strict";
const crypto = require("node:crypto");
const { createContextEvidenceHost } = require("./context-evidence-host");
const { createSessionResourceTools } = require("./mh-resource-tools");
const { readContextEvidence } = require("./context-evidence");
const { createWebToolsHost } = require("./web-tools-host");
const { normalizeConfiguration, endpointHash } = require("./web-capabilities");
const { createNativeSourceResolver } = require("./web-native-source");
const { createWebNativeExecutor } = require("./web-native-executor");
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

function attachModelToolRuntime(relay, options = {}) {
  const config = () => normalizeConfiguration(options.webTools || relay.store.state.settings.webTools);
  config();
  relay.modelToolConfigurationBinding = () => hash({ version: 1, contextEvidence: 1, web: config() });
  relay.modelToolConfigurationDefaultOff = () => { const value = config(); return !value.fetch.enabled && !value.search.enabled; };
  relay.assertModelToolConfigurationBinding = expected => {
    const actual = relay.modelToolConfigurationBinding();
    if (expected !== undefined && expected !== actual) throw Object.assign(Error("模型工具配置已变化，原请求未启动；请核对后重新提交"), { code: "MODEL_TOOL_BINDING_CHANGED", statusCode: 409 });
    return actual;
  };
  relay.contextEvidenceHost = createContextEvidenceHost({ getSession: id => {
    relay.assertSessionContentAvailable?.(id); return relay.getSession(id);
  }, resourceToolsForSession: session => typeof relay.writeMhResource === "function" ? createSessionResourceTools(relay, session) : null,
  readEvidence: readContextEvidence, resolveAllowedOwner: (requester, binding) => relay.resolveContextEvidenceOwner?.(requester, binding) || null });
  const nativeSources = createNativeSourceResolver(relay.modelSources);
  const nativeSearchExecutor = createWebNativeExecutor({
    resolveConnection: nativeSources.resolveConnection,
    assertBinding: nativeSources.assertBinding,
    ...(options.webNativeTestOptions || {}),
  });
  relay.webToolsHost = createWebToolsHost({
    configuration: config,
    nativeSearchExecutor,
    resolveNativeCapability: nativeSources.capability,
    resolveBinding(id) {
      const session = relay.getSession(id), job = relay.getJob(id), engine = job?.engine || session.engine;
      const sourceId = job?.sourceConnectionId || session.sourceConnectionId;
      if (!sourceId) throw Object.assign(Error("联网工具需要准确的模型来源绑定"), { code: "WEB_BINDING_UNAVAILABLE", statusCode: 409 });
      const source = relay.modelSources.get(sourceId), model = job?.model || session.model;
      if (!source || !source.models?.some(item => item.id === model)) throw Object.assign(Error("联网工具需要准确的模型来源绑定"), { code: "WEB_BINDING_UNAVAILABLE", statusCode: 409 });
      return { sourceId, revision: source.revision, endpointHash: endpointHash(source.baseUrl), api: source.api,
        provider: "unknown", model, adapterVersion: "mh-native-web-functions-v2" };
    },
    // Trusted host integration only; neither model args nor HTTP bodies carry credentials.
    resolveCredential: options.resolveWebCredential,
    ...(options.webToolsTestOptions || {}),
  });
  relay.webToolCapabilities = id => relay.webToolsHost.capabilities(id);
  // Native Agent search is owned by the Agent; no model-source credential or
  // synthetic source binding is required to configure its own search mode.
  relay.nativeWebSearchMode = () => config().search.enabled ? "live" : "disabled";
  relay.webToolConfigurationSummary = () => {
    const value = config();
    return { version: value.version, search: { enabled: value.search.enabled, driver: value.search.driver }, fetch: { enabled: value.fetch.enabled } };
  };
}

module.exports = { attachModelToolRuntime };
