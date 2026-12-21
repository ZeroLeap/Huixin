"use strict";

// Only backend code can carry a frozen plan into relay.send. HTTP JSON cannot
// manufacture this symbol or supply a custom execution/display-text pair.
const COMMAND_PLAN = Symbol("mh-command-plan");
// Absent on a new submission. A null receipt means the accepted message was
// ordinary text, even if a matching plugin is installed while it waits.
const PLUGIN_BINDING = Symbol("mh-plugin-binding");
const fail = message => Object.assign(new Error(message), { statusCode: 400 });
const own = (value, key) => Boolean(value && Object.prototype.hasOwnProperty.call(value, key));
const clone = value => JSON.parse(JSON.stringify(value));

// Use the same Markdown boundaries for SSH and prompt directives. Preserve
// offsets and line endings, including when a pasted code block is unfinished.
function maskSlashCode(text) {
  let fence = "";
  return String(text || "").replace(/[^\r\n]+/g, line => {
    const block = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (block?.startsWith(fence) && line.trim() === block) fence = "";
      return " ".repeat(line.length);
    }
    if (block) fence = block;
    if (block || /^(?:\s*>| {4}|\t)/.test(line)) return " ".repeat(line.length);
    if (!line.includes("`")) return line;
    let width = 0, start = 0, out = "";
    for (const mark of line.matchAll(/`+/g)) {
      if (!width) {
        width = mark[0].length;
        out += line.slice(start, mark.index);
        start = mark.index;
      } else if (mark[0].length === width) {
        const end = mark.index + width;
        out += " ".repeat(end - start);
        start = end;
        width = 0;
      }
    }
    return out + (width ? " ".repeat(line.length - start) : line.slice(start));
  });
}

// Only the leading token of the submitted message can select a plugin. Do not
// inspect member briefs, code, quoted history or another command's arguments.
function pluginCommandName(text, inGroup) {
  const token = inGroup ? /^\s*(?:[@＠][^\s@＠/／]+\s+)*[/／]([A-Za-z0-9_-]{1,64})(?=\s|$)/
    : /^\s*[/／]([A-Za-z0-9_-]{1,64})(?=\s|$)/;
  const match = token.exec(String(text || ""));
  return match && maskSlashCode(match[0]) === match[0] ? match[1].toLowerCase() : "";
}

function commandFrom(body, text) {
  for (const key of ["displayText", "engineInput", "engineText", "commandPlan", "_commandPlan"]) {
    if (own(body, key)) throw fail("不接受客户端指定执行文本或显示文本");
  }
  if (!own(body, "command")) return null;
  const command = body.command;
  if (!command || typeof command !== "object" || Array.isArray(command)
    || Object.keys(command).some(key => key !== "type" && key !== "goal")
    || command.type !== "team-proposal" || typeof command.goal !== "string"
    || !command.goal.trim() || command.goal.length > 16000) throw fail("无效的团队提议命令");
  const match = String(text || "").trim().match(/^[/／](?:team-new|建团队|create-team)(?:\s+([\s\S]*))?$/i);
  if (!match || !match[1] || match[1].trim() !== command.goal.trim()) throw fail("团队提议目标必须与用户原文一致");
  return { type: "team-proposal", goal: command.goal.trim() };
}

function freezeCommandPlan(relay, command) {
  if (!command) return null;
  if (!relay.modelSources || typeof relay.modelSources.listMetadata !== "function") {
    throw Object.assign(new Error("模型来源元数据目录尚未就绪"), { statusCode: 409 });
  }
  const sources = relay.modelSources.listMetadata().map(source => ({
    sourceConnectionId: source.id,
    sourceConnectionRevision: source.revision,
    models: source.models.map(model => model.id),
  }));
  const connections = relay.store.state.connections || {};
  const engines = (relay.registry ? relay.registry.list() : [])
    .filter(engine => engine.found && (!connections[engine.id] || connections[engine.id].enabled !== false)
      && (relay._protocol(engine.id) !== "pi-sdk" || sources.length))
    .map(engine => engine.id);
  return { version: 1, type: command.type, engines, sources };
}

function commandEngineText(command, plan) {
  if (!command) return null;
  if (!plan || plan.version !== 1 || plan.type !== command.type || !Array.isArray(plan.engines) || !Array.isArray(plan.sources)) {
    throw Object.assign(new Error("团队提议的冻结配置缺失，请重新提交"), { statusCode: 409 });
  }
  return '请为下面的任务提议一个协作团队。只输出一个 ```mh-team 代码块，内容是 JSON：'
    + '{"name","desc","goal","steps":[{"engine","role","model","effort","instruction","executionMode","sourceConnectionId","sourceConnectionRevision"}]}。'
    + '只能从以下当前已登记可用智能体 ID 中选择：' + JSON.stringify(plan.engines) + '。'
    + '原生引擎只使用已知支持的模型和参数；不确定时保留默认。'
    + 'Pi 步骤必须明确选择以下来源、其中的真实模型 ID 和已冻结的来源 revision：' + JSON.stringify(plan.sources) + '。'
    + '没有匹配来源时禁止提议 Pi。目录登记不代表认证、推理或工具能力已验证，不要猜测协议、工具能力或订阅权限。'
    + '每个角色使用独立会话。\n\n任务：' + command.goal;
}

function sameCommandRequest(previous, input) {
  return previous.text === input.text && JSON.stringify(previous.command || null) === JSON.stringify(input.command || null);
}

module.exports = { COMMAND_PLAN, PLUGIN_BINDING, pluginCommandName, commandFrom, freezeCommandPlan, commandEngineText, sameCommandRequest, cloneCommandPlan: clone, maskSlashCode };
