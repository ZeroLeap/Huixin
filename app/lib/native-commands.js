"use strict";
// Separate from MH's /team plans and inter-engine context transfer summaries.
const NATIVE_COMMAND = Symbol("mh-native-command");
const { createHash } = require("node:crypto");
const { PI_CONTEXT_SNAPSHOT } = require("./pi-context-policy");
const { NATIVE_EXECUTION_BINDING } = require("./connection-binding");
const { maskSlashCode, pluginCommandName } = require("./commands");
const { steerBlocked } = require("./queue-selection");
const { ACP_COMMAND_LIMIT, selectAcpCommands, validCommandName } = require("../../probes/lib/acp-command-names");
const { validCommandArgument } = require("../../probes/lib/native-command-argument");
const { hasDirectSessionRun, validateSwarmTask } = require("./group-chat");
const BINDING_KEYS = ["nativeSessionId", "project", "sourceConnectionId", "sourceConnectionRevision", "accountConnectionId", "model", "executionMode"];
const LOCAL_COMMANDS = [
  { name: "help", description: "查看可用斜杠命令与快捷操作说明", category: "basic", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "clear", description: "清空当前输入并开启新对话，保留历史记录", category: "basic", aliases: ["new"], allowInGroup: true, allowMidPrompt: false },
  { name: "new", description: "开启新对话，保留当前历史记录", category: "basic", aliases: ["clear"], allowInGroup: true, allowMidPrompt: false },
  { name: "status", description: "查看当前对话、成员、模型与上下文状态", category: "basic", aliases: ["context"], allowInGroup: true, allowMidPrompt: true },
  { name: "model", description: "切换当前智能体模型", category: "config", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "effort", description: "切换模型思考强度", category: "config", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "permissions", description: "切换执行权限模式", category: "config", aliases: ["approvals"], allowInGroup: true, allowMidPrompt: true },
  { name: "stop", description: "停止当前会话或群聊运行中的任务", category: "basic", aliases: ["cancel"], allowInGroup: true, allowMidPrompt: false },
  { name: "diff", description: "查看当前对话已记录的文件变更", category: "workspace", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "rename", description: "重命名当前对话", category: "workspace", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "resume", description: "搜索并打开历史任务", category: "workspace", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "copy", description: "复制最近一条已完成的智能体回复", category: "basic", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "skills", description: "选择本次任务使用的技能（Skill）", category: "resource", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "mcp", description: "选择本次任务使用的 MCP 服务", category: "resource", aliases: [], allowInGroup: true, allowMidPrompt: true },
  { name: "plugins", description: "打开插件与应用扩展管理页", category: "resource", aliases: ["apps"], allowInGroup: true, allowMidPrompt: true },
  { name: "ssh", description: "选择已录入的 SSH 主机并注入本轮上下文", category: "resource", aliases: [], argumentHint: "[主机别名或地址]", allowInGroup: true, allowMidPrompt: true },
  { name: "team", description: "切换下一轮交给协作团队接力", category: "team", aliases: ["团队"], allowInGroup: true, allowMidPrompt: true },
  { name: "team-new", description: "让当前智能体提议并创建协作团队", category: "team", aliases: ["create-team", "建团队"], argumentHint: "<团队目标描述>", allowInGroup: true, allowMidPrompt: true },
];
function fail(statusCode, code, message) { return Object.assign(new Error(message), { statusCode, code }); }
function extractPromptDirective(text, { collaborationMode = null } = {}) {
  const directives = [];
  if (collaborationMode === "plan") {
    directives.push({
      kind: "plan",
      instruction: "[计划模式要求]\n本轮已启用计划模式（不改变文件权限）：请先梳理背景、核心边界、分步实施方案、涉及文件与验证清单，再说明需确认的关键决策；除非用户明确要求立即改动，否则先输出可执行计划。",
    });
  }
  const lines = /[/／](?:plan|goal|review)(?:\s|$)/i.test(text) ? maskSlashCode(text).split(/\r\n?|\n/) : [];
  let hasPlan = collaborationMode === "plan";
  let hasGoal = false;
  let hasReview = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Allow leading @mentions and/or /ssh <host> before an inline directive on the same line.
    const afterMentions = line.replace(/^(?:(?:[@＠][^\s@＠/／]+|[/／]ssh[ \t]+[^\s@＠/／][^\s/／]*)\s+)+/i, "");
    const match = /^[/／](plan|goal|review)(?:$|\s+([\s\S]*))$/i.exec(afterMentions);
    if (!match) continue;
    const name = match[1].toLowerCase();
    const arg = (match[2] || "").trim();
    if (name === "plan" && !hasPlan) {
      hasPlan = true;
      directives.push({
        kind: "plan",
        argument: arg,
        instruction: "[计划模式要求]\n用户通过 /plan 请求先规划再实施（不改变文件权限）：请输出清晰的分步计划、涉及模块/文件、潜在风险与验收标准，并在关键分歧点先确认再推进。",
      });
    } else if (name === "goal" && !hasGoal) {
      hasGoal = true;
      directives.push({
        kind: "goal",
        argument: arg,
        instruction: "[本轮核心目标要求]\n用户通过 /goal 设定了本轮核心目标" + (arg ? "：「" + arg.slice(0, 600) + "」" : "") + "。请围绕该目标拆解关键步骤、持续推进并逐项自检验证，直到目标达成或明确报告具体阻塞。",
      });
    } else if (name === "review" && !hasReview) {
      hasReview = true;
      directives.push({
        kind: "review",
        argument: arg,
        instruction: "[代码审查要求]\n用户通过 /review 请求审查变更" + (arg ? "（关注范围：" + arg.slice(0, 400) + "）" : "") + "。请优先检查 git diff / 相关代码改动中的正确性缺陷、边界条件、安全隐患与回归风险，按严重程度列出问题与具体修复建议。",
      });
    }
  }
  if (!directives.length) return null;
  return {
    kinds: directives.map(item => item.kind),
    promptSuffix: "\n\n" + directives.map(item => item.instruction).join("\n\n"),
  };
}
function localCommandEntries() {
  return LOCAL_COMMANDS.map(item => ({
    name: item.name,
    title: "/" + item.name,
    description: item.description,
    kind: "local",
    execution: "client",
    category: item.category,
    aliases: item.aliases.slice(),
    ...(item.argumentHint ? { argumentHint: item.argumentHint } : {}),
    allowInGroup: item.allowInGroup !== false,
    allowMidPrompt: item.allowMidPrompt !== false,
    supported: true,
    enabled: true,
    reason: null,
  }));
}
function promptEntries({ supported, reason, includeGoal }) {
  const status = { supported, enabled: supported && !reason, reason, allowInGroup: true, allowMidPrompt: true };
  const entries = [
    {
      ...status, name: "plan", title: "/plan", kind: "configuration", execution: "prompt-plan", category: "config",
      description: "通过本轮提示要求先规划任务，不改变文件权限", argumentHint: "[任务描述]",
      modes: ["plan", "default"], runtimeVerified: false,
    },
    {
      ...status, name: "review", title: "/review", kind: "workflow", execution: "prompt-review", category: "workspace",
      description: "请智能体审查当前变更与关键风险点", argumentHint: "[审查范围]",
    },
  ];
  if (includeGoal) entries.push({
    ...status, name: "goal", title: "/goal", kind: "workflow", execution: "prompt-goal", category: "basic",
    description: "指定本轮目标并请智能体逐项验证", argumentHint: "<目标描述>", draftArgument: "objective",
    promptPassthrough: !reason,
  });
  return entries;
}
function swarmEntry(supported, reason) {
  return {
    name: "swarm", title: "/swarm", description: "选择一位 Antigravity 成员，发送前核对本次会话的蜂群命令",
    kind: "workflow", execution: "workflow", category: "team", argumentHint: "<协作目标>",
    firstTurnSupported: supported, allowInGroup: true, allowMidPrompt: false,
    supported, enabled: supported && !reason, reason,
  };
}
function sanitizeCommands(values) {
  return selectAcpCommands(values).map(value => ({
    name: value.name, description: typeof value.description === "string" ? value.description.slice(0, 500) : "",
    argumentHint: typeof value.argumentHint === "string" ? value.argumentHint.slice(0, 200) : typeof value.input?.hint === "string" ? value.input.hint.slice(0, 200) : ""
  }));
}
function bindingFor(session, engine, runtime) {
  const nativeSessionId = session?.nativeIds?.[engine] || (session?.engine === engine ? session.nativeId : null);
  if (!session || !nativeSessionId) return null;
  const pi = engine === "pi" ? session.piBinding || session : null;
  const binding = { nativeSessionId, project: session.project, sourceConnectionId: pi?.sourceConnectionId || null,
    sourceConnectionRevision: pi?.sourceConnectionRevision ?? null, accountConnectionId: engine === "pi" ? null : session.accountConnectionId || "local-native",
    model: pi?.model || session.enginePrefs?.[engine]?.model || (session.engine === engine ? session.model : null) || null,
    executionMode: pi?.executionMode || session.enginePrefs?.[engine]?.executionMode || session.executionMode || "read-only" };
  if (engine === "antigravity") {
    binding.effort = session.enginePrefs?.[engine]?.effort || (session.engine === engine ? session.effort : null) || null;
    const live = runtime?.engine === engine && runtime.nativeId === nativeSessionId && runtime.project === session.project && !runtime.releasing;
    const saved = session.nativeCommandCatalog?.[engine]?.binding;
    const retained = saved && [...BINDING_KEYS, "effort"].every(key => saved[key] === binding[key]);
    binding.nativeModel = live ? runtime.adapter?.currentModel || null : retained ? saved.nativeModel ?? null : null;
    binding.nativeEffort = live ? runtime.adapter?.currentEffort || null : retained ? saved.nativeEffort ?? null : null;
  }
  return binding;
}
function sameBinding(a, b) {
  return !!a && !!b && Object.keys(a).length === Object.keys(b).length
    && Object.keys(b).every(key => Object.hasOwn(a, key) && a[key] === b[key]);
}
function runtimeMatchesCommandChoice(runtime, binding, engine) {
  const model = runtime.model || null, effort = runtime.effort || null;
  const matchesModel = model === binding.model || (engine === "antigravity" && !model && binding.model === binding.nativeModel);
  return matchesModel && (engine !== "antigravity" || effort === binding.effort || !effort && binding.effort === binding.nativeEffort);
}
function attachNativeCommands(relay) {
  const unsupported = new Map();
  const disabled = engine => relay.store.state.connections?.[engine]?.enabled === false;
  // Internal only. The selected member on a legacy parent can change while
  // its native thread still belongs to a different physical group member.
  function commandOwner(session) {
    return {
      sessionId: session.id, spaceId: session.spaceId || null,
      parentId: session.groupLane?.parentSessionId || null,
      memberId: session.groupLane?.memberId || session.groupParentMemberId || null,
      spaceRevision: session.spaceId ? relay.store.state.spaces?.[session.spaceId]?.revision ?? null : null,
    };
  }
  function staleOwner(session) {
    if (!session) return false;
    const lane = session.groupLane;
    const owner = lane?.memberId || session.groupParentMemberId;
    if (lane) {
      const parent = relay.store.state.sessions?.[lane.parentSessionId];
      if (!owner || !parent || session.parentSessionId !== parent.id || parent.groupLanes?.[owner] !== session.id
        || parent.spaceId !== session.spaceId || parent.project !== session.project || session.panelSideChatOf) return true;
    } else if (owner ? session.groupLanes?.[owner] : Object.keys(session.groupLanes || {}).length) return true;
    if (!owner || !session.spaceId) return false;
    const member = relay.store.state.spaces?.[session.spaceId]?.members?.find(row => row.id === owner);
    return !member || member.engine !== session.engine;
  }
  relay.assertNativeCommandOwner = (session, command) => {
    if (staleOwner(session) || !sameBinding(command.owner, commandOwner(session))) {
      throw fail(409, "COMMAND_BINDING_CHANGED", "原生命令的成员或团队绑定已改变，请重新选择命令");
    }
  };
  function busyReason(session) {
    if (!session) return null;
    if (session.stopState === "unconfirmed") return "上一轮是否结束仍待确认";
    if (steerBlocked(session)) return "上一条引导的受理结果待核对";
    if (hasDirectSessionRun(session, relay.getJob(session.id))) return "当前会话有运行、排队或审批任务";
    if (relay.isSessionPreparing?.(session.id)) return "当前会话正在准备请求或切换模型";
    const queued = Object.values(relay.store.state.tasks || {}).some(task =>
      task.sessionId === session.id && ["queued", "running", "starting", "stopping"].includes(task.status));
    return queued ? "当前会话有运行、排队或审批任务" : null;
  }
  const commandIdentity = engine => disabled(engine) ? null : createHash("sha256").update(JSON.stringify([relay.nativeExecutionBinding?.(engine), relay._modelMetadataBinding?.(engine) || engine])).digest("hex");
  relay.noteNativeCommandUnsupported = (session, engine, binding, name = "compact") => {
    unsupported.set(session.id + ":" + engine + ":" + name, { binding: { ...binding }, identity: commandIdentity(engine) });
    if (unsupported.size > 128) unsupported.delete(unsupported.keys().next().value);
  };
  relay.observeNativeCommands = (session, engine, nativeId, values) => {
    const binding = bindingFor(session, engine, relay.runtimes.get(session.id));
    if (!binding || binding.nativeSessionId !== nativeId || disabled(engine)) return;
    session.nativeCommandCatalog ||= {};
    session.nativeCommandCatalog[engine] = { binding, identity: commandIdentity(engine), commands: sanitizeCommands(values) };
  };
  const nativeCatalog = query => {
    const requestedEngine = query?.engine;
    const session = query?.sessionId ? relay.getSession(query.sessionId) : null;
    const isGroup = requestedEngine === "group";
    const engine = isGroup ? "group" : (requestedEngine || "codex");
    if (!isGroup && !relay._engineAllowed(engine)) throw fail(400, "COMMAND_ENGINE_INVALID", "智能体无效");
    const busy = busyReason(session);
    if (isGroup) {
      const space = session?.spaceId ? relay.store?.state?.spaces?.[session.spaceId] : null;
      const spaceMembers = Array.isArray(space?.members) ? space.members : [];
      const hasAntigravity = !session || spaceMembers.some(m => m?.engine === "antigravity");
      const modelReason = busy || (relay.noModelCalls ? "当前服务已禁用模型调用" : null);
      const swarmReason = !hasAntigravity ? "当前团队没有 Antigravity 成员"
        : disabled("antigravity") ? "Antigravity 接入已停用"
          : (relay.cliIsUpdating?.("antigravity") ? "智能体正在维护或更新" : modelReason);
      const commands = localCommandEntries();
      // A broadcast has no single native thread. Never substitute MH history
      // summarization for a native compact or dispatch a fork to every member.
      for (const [name, action] of [["compact", "原生压缩"], ["fork", "原生分支"]]) {
        commands.push({
          name, title: "/" + name, description: action, kind: "native", execution: "native-rpc", category: "native",
          supported: false, enabled: false, reason: "请单独选择一位已建立会话且支持此命令的成员执行" + action,
          ...(name === "compact" ? { fallbackAction: null } : {}), allowInGroup: true, allowMidPrompt: false,
        });
      }
      commands.push(...promptEntries({ supported: true, reason: modelReason, includeGoal: true }),
        swarmEntry(hasAntigravity && !disabled("antigravity"), swarmReason));
      const identity = createHash("sha256").update(JSON.stringify(["group", space?.id || null, space?.revision || 0])).digest("hex");
      return { engine: "group", groupContext: true, sessionId: session?.id || null, binding: null, identity, commands, commandLimitReached: false };
    }
    const runtime = session && relay.runtimes.get(session.id), binding = bindingFor(session, engine, runtime), protocol = relay._protocol(engine);
    let advertised = [], runtimeVerified = false, savedAvailable = false, previewOnly = false;
    if (protocol === "acp" && binding && !disabled(engine)) {
      if (runtime?.engine === engine && runtime.nativeId === binding.nativeSessionId && runtime.project === binding.project && !runtime.releasing
        && runtime.nativeBindingHash === relay.nativeExecutionBinding?.(engine) && runtimeMatchesCommandChoice(runtime, binding, engine) && runtime.executionMode === binding.executionMode
        && typeof runtime.adapter?.listCommands === "function") {
        const live = runtime.adapter.listCommands(binding.nativeSessionId);
        if (Array.isArray(live)) { runtimeVerified = true; advertised = sanitizeCommands(live); }
      }
      if (!runtimeVerified && !(engine === "antigravity" && runtime)) {
        const saved = session.nativeCommandCatalog?.[engine];
        if (sameBinding(saved?.binding, binding) && saved.identity === commandIdentity(engine)) { savedAvailable = true; advertised = sanitizeCommands(saved.commands); }
      }
    }
    if (protocol === "acp" && !disabled(engine) && !runtimeVerified && !savedAvailable) {
      advertised = sanitizeCommands(relay.previewAcpCommands?.(engine, session?.project || query?.project));
      previewOnly = true;
    }
    const knownUnsupported = name => {
      const refusal = session && unsupported.get(session.id + ":" + engine + ":" + name);
      return sameBinding(refusal?.binding, binding) && refusal.identity === commandIdentity(engine);
    };
    const native = protocol === "codex" || protocol === "pi-sdk" ? [{ name: "compact", description: "压缩当前智能体的原生上下文；会调用模型", unsupported: knownUnsupported("compact") }] : [];
    if (protocol === "codex") native.push({ name: "goal", description: "查看当前线程目标，或输入新目标以设置", nativeRpc: true, argumentHint: "[目标]", draftArgument: "objective", unsupported: knownUnsupported("goal") });
    // Project previews cannot authorize an RPC. They must not hide a usable
    // prompt workflow with the same name in a fresh conversation.
    for (const value of advertised) {
      if (previewOnly && ["goal", "plan", "review", "swarm"].includes(value.name)) continue;
      native.push({ ...value, advertised: true, unsupported: previewOnly });
    }
    for (const [name, description] of [["compact", "当前原生连接尚未声明此命令"], ["fork", "原生会话分支"]]) {
      if (!native.some(value => value.name === name)) native.push({ name, description, unsupported: true });
    }
    const workflowReason = disabled(engine) ? "接入已停用" : staleOwner(session) ? "群聊成员绑定已改变，请重新选择成员"
      : busy || (relay.cliIsUpdating?.(engine) ? "智能体正在维护或更新" : relay.noModelCalls ? "当前服务已禁用模型调用" : null);
    const commands = localCommandEntries();
    for (const value of native) {
      const supported = !value.unsupported;
      const reason = workflowReason || (!supported ? "当前智能体未声明支持此原生命令" : !binding ? "请先建立原生会话"
        : session.engine !== engine ? "请切回该会话已绑定的智能体" : null);
      const isCodexGoal = protocol === "codex" && value.name === "goal" && value.nativeRpc;
      // Only an unbound, otherwise dispatchable Codex turn may use a prompt
      // goal. Never turn a rejected/disabled goal RPC into an inference call.
      const promptGoal = isCodexGoal && supported && !binding && !workflowReason;
      commands.push({
        name: value.name, title: "/" + value.name,
        description: promptGoal ? "指定本轮目标，不设置线程目标" : value.description, kind: "native",
        execution: value.advertised ? "native-acp" : promptGoal ? "prompt-goal" : "native-rpc",
        category: value.name === "goal" ? "basic" : "native",
        supported, enabled: !reason,
        reason: value.advertised && previewOnly && !workflowReason ? "已在项目预览会话发现，当前会话建立后确认" : reason,
        allowInGroup: true, allowMidPrompt: !!promptGoal,
        ...(value.name === "compact" ? { fallbackAction: null } : {}),
        ...(isCodexGoal ? { promptPassthrough: promptGoal } : {}),
        ...(value.advertised ? { advertised: true, runtimeVerified, previewOnly, argumentHint: value.argumentHint } : {}),
        ...(value.nativeRpc ? { nativeRpc: true, argumentHint: value.argumentHint, draftArgument: value.draftArgument } : {}),
      });
    }
    const declared = name => native.some(value => value.name === name);
    const prompts = promptEntries({ supported: !disabled(engine), reason: workflowReason, includeGoal: !declared("goal") });
    commands.push(...prompts.filter(row => row.name !== "review" || !declared("review")));
    if (!declared("swarm")) {
      const runtimeMatches = Boolean(runtime && runtimeMatchesCommandChoice(runtime, binding, engine));
      const canVerifySwarm = engine === "antigravity" && protocol === "acp" && !disabled(engine)
        && (!binding || (!runtimeMatches && !savedAvailable && !knownUnsupported("swarm")));
      commands.push(swarmEntry(canVerifySwarm, workflowReason || (canVerifySwarm ? null : engine === "antigravity"
        ? "当前 Antigravity 会话尚未声明蜂群命令" : "请切换至 Antigravity 或选择支持蜂群的成员")));
    }
    // Keep the saved ACP declaration keyed by the engine, but bind the
    // opaque client receipt to the actual owner when a group is involved.
    const engineIdentity = commandIdentity(engine);
    const identity = engineIdentity && (session?.spaceId || session?.groupLane || session?.groupParentMemberId)
      ? createHash("sha256").update(JSON.stringify([engineIdentity, commandOwner(session)])).digest("hex") : engineIdentity;
    return { engine, sessionId: session?.id || null, binding, identity, commands,
      commandLimitReached: advertised.length === ACP_COMMAND_LIMIT };
  };
  const reserved = new Set(["exit", "logout", "init", "plan", "goal", "review", "swarm", "compact", "fork",
    ...LOCAL_COMMANDS.flatMap(command => [command.name, ...command.aliases])]);
  relay.listNativeCommands = query => {
    const catalog = nativeCatalog(query);
    const used = new Set(catalog.commands.map(command => command.name.toLowerCase()));
    const blocked = catalog.engine !== "group" && disabled(catalog.engine) ? "接入已停用"
      : relay.noModelCalls ? "当前服务已禁用模型调用" : null;
    for (const entry of relay.customPluginCommandEntries?.() || []) {
      const name = entry.name.toLowerCase();
      if (reserved.has(name) || used.has(name)) continue;
      const reason = entry.reason || blocked;
      catalog.commands.push({ ...entry, title: "/" + entry.name, kind: "workflow", execution: "prompt-plugin",
        category: "resource", allowInGroup: true, allowMidPrompt: false, supported: !entry.reason, enabled: !reason, reason });
    }
    return catalog;
  };

  relay.resolvePluginCommand = (session, engine, text, expectedHash) => {
    if (expectedHash === null) return null;
    const name = pluginCommandName(text, session.spaceId || session.groupLane);
    const found = name && !reserved.has(name) ? relay.readCustomPluginCommand?.(name) : null;
    if (expectedHash !== undefined && found?.hash !== expectedHash) {
      throw fail(409, "PLUGIN_COMMAND_CHANGED", "插件指令已修改、停用或卸载，请重新选择指令");
    }
    if (!found) return null;
    if (relay._protocol(engine) === "acp" && nativeCatalog({ engine, sessionId: session.id }).commands
      .some(command => command.advertised && command.name.toLowerCase() === name)) {
      throw fail(409, "PLUGIN_COMMAND_CONFLICT", "插件指令与智能体原生命令同名，请先在插件页改名");
    }
    return found;
  };

  relay.executeNativeCommand = async (sessionId, body) => {
    if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).some(key => !["engine", "command", "argument", "expectedBinding", "expectedCatalogIdentity"].includes(key))
      || typeof body.engine !== "string" || !validCommandName(body.command)) throw fail(400, "COMMAND_INVALID", "原生命令格式无效");
    if (!body.engine || body.engine === "group" || !relay._engineAllowed(body.engine)) throw fail(400, "COMMAND_ENGINE_INVALID", "请指定原生命令的目标智能体");
    const protocol = relay._protocol(body.engine);
    const codexGoal = protocol === "codex" && body.command === "goal";
    if (body.argument !== undefined && !validCommandArgument(body.argument, codexGoal)) throw fail(400, "COMMAND_INVALID", "原生命令参数格式无效");
    if (body.command !== "compact" && !codexGoal && protocol !== "acp") throw fail(501, "COMMAND_UNSUPPORTED", "该命令尚未接通原生执行");
    if (body.engine === "antigravity" && body.command === "swarm") validateSwarmTask(body.argument);
    if (disabled(body.engine)) throw fail(409, "ENGINE_UNAVAILABLE", "接入已停用");
    const session = relay.getSession(sessionId), catalog = nativeCatalog({ engine: body.engine, sessionId });
    if (!catalog.binding) throw fail(409, "COMMAND_NATIVE_SESSION_REQUIRED", "请先建立原生会话，再执行命令");
    if (staleOwner(session) || !sameBinding(body.expectedBinding, catalog.binding)
      || session.engine !== body.engine) throw fail(409, "COMMAND_BINDING_CHANGED", "会话绑定已改变，请重新选择命令");
    const command = catalog.commands.find(item => item.name === body.command && item.kind === "native");
    if (!command?.supported) throw fail(501, "COMMAND_UNSUPPORTED", "当前智能体未声明支持此原生命令");
    if ((command.advertised || command.nativeRpc || body.expectedCatalogIdentity !== undefined) && (!catalog.identity || body.expectedCatalogIdentity !== catalog.identity)) throw fail(409, "COMMAND_BINDING_CHANGED", "原生命令目录绑定已改变，请重新选择命令");
    if (body.argument && !command.advertised && !codexGoal) throw fail(400, "COMMAND_INVALID", "该命令不接受参数");
    const busy = busyReason(session);
    if (busy) throw fail(409, "COMMAND_BUSY", busy);
    if (relay.cliIsUpdating?.(body.engine)) throw fail(409, "COMMAND_ENGINE_MAINTENANCE", "智能体正在维护或更新");
    if (relay.noModelCalls) throw fail(403, "COMMAND_MODEL_CALLS_DISABLED", "当前服务已禁用模型调用和原生命令派发");
    // Reuse the policy the last turn ran under, unless the conversation was
    // rebound to an edited model source since: that turn's snapshot names the
    // old revision and would be refused; the session then resolves its own.
    const lastPiSnapshot = body.engine === "pi" && [...session.messages].reverse().find(message => message.engine === "pi" && message.nativeId === catalog.binding.nativeSessionId && message.piContextSnapshot)?.piContextSnapshot;
    const piSnapshot = lastPiSnapshot && lastPiSnapshot.binding?.sourceConnectionId === catalog.binding.sourceConnectionId
      && lastPiSnapshot.binding?.sourceConnectionRevision === catalog.binding.sourceConnectionRevision && lastPiSnapshot.binding?.model === catalog.binding.model ? lastPiSnapshot : null;
    const firstMessageIndex = session.messages.length;
    const owner = commandOwner(session);
    const result = await relay.send(sessionId, "/" + body.command + (body.argument ? " " + body.argument : ""), { engine: body.engine, model: catalog.binding.model,
      ...(session.spaceId && owner.memberId ? { memberId: owner.memberId } : {}),
      [NATIVE_EXECUTION_BINDING]: relay.nativeExecutionBinding?.(body.engine),
      effort: session.enginePrefs?.[body.engine]?.effort ?? session.effort ?? null,
      executionMode: catalog.binding.executionMode, attachments: [], references: [], keepDraft: true,
      ...(piSnapshot ? { [PI_CONTEXT_SNAPSHOT]: piSnapshot } : {}),
      [NATIVE_COMMAND]: { name: body.command, binding: catalog.binding, owner, ...(body.argument ? { argument: body.argument } : {}) } });
    const message = result.messages.slice(firstMessageIndex).find(value => value.role === "agent" && value.nativeCommand === body.command && value.engine === body.engine);
    if (!message) throw fail(502, "COMMAND_UNCONFIRMED", "未找到原生命令的执行记录");
    if (message.errorCode === "COMMAND_UNSUPPORTED") throw fail(501, "COMMAND_UNSUPPORTED", "此原生引擎未支持该命令");
    if (message.errorCode === "COMMAND_CATALOG_TIMEOUT") throw fail(504, "COMMAND_CATALOG_TIMEOUT", message.error || "等待 Antigravity 命令目录超时，请重试");
    return { session: relay.publicSession ? relay.publicSession(result) : result,
      ...(message.forkSessionId ? { forkSession: relay.getSession(message.forkSessionId) } : {}),
      command: { name: body.command, status: message.status, messageId: message.id, error: message.error || null, code: message.errorCode || null,
        ...(codexGoal && message.status === "completed" ? { text: message.text } : {}),
        ...(message.forkSessionId ? { forkSessionId: message.forkSessionId } : {}) } };
  };
}
module.exports = { NATIVE_COMMAND, LOCAL_COMMANDS, attachNativeCommands, sanitizeCommands, bindingFor, sameBinding, validateSwarmTask, runtimeMatchesCommandChoice, extractPromptDirective };
