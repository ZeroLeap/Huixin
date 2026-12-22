"use strict";

const INTELLIGENT_UI_MODES = Object.freeze(["auto", "on_demand", "plain"]);
const INTELLIGENT_UI_NATIVE_TYPES = Object.freeze([
  "calculator",
  "compare",
  "form",
  "steps",
  "checklist",
  "metrics",
  "table",
  "timeline",
  "quiz",
  "board",
]);
const DEFAULT_INTELLIGENT_UI_MODE = "auto";
const MODE_SET = new Set(INTELLIGENT_UI_MODES);

function isValidIntelligentUiMode(value) {
  return typeof value === "string" && MODE_SET.has(value);
}

function normalizeIntelligentUiMode(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (MODE_SET.has(trimmed)) return trimmed;
  }
  return DEFAULT_INTELLIGENT_UI_MODE;
}

const HINT_AUTO =
  '[彗心智能 UI（三层可扩展，按需嵌入）：' +
  '1) 原生卡片用 ```ui JSON（必填 type 与 title）：calculator|compare|form|steps|checklist|metrics|table|timeline|quiz|board，可选 actions:[{label,intent:"fill"|"send",template}] 用 {{变量}} 回填输入框；' +
  '2) 自由组合用 type:"compose"（layout:"stack"|"grid-2"|"tabs"，children 嵌套多个块）；' +
  '3) 数据图表用 chart 代码块，完全自定义的交互微应用/游戏/可视化模拟用 ```widget（HTML/Canvas/SVG/JS，内置主题 CSS 变量与 window.HuixinUI.fill(text) 回填桥）。' +
  '普通问答与改代码保持简洁纯文本，勿强行附带无关组件。]';

const HINT_ON_DEMAND =
  '[仅当用户明确要求交互组件/表格/看板/测验/微应用时，按需嵌入 ```ui JSON（calculator|compare|form|steps|checklist|metrics|table|timeline|quiz|board 或 compose）或 ```widget（含 window.HuixinUI.fill(text)）；其余情况保持简洁纯文本。]';

function buildIntelligentUiHint(mode) {
  const normalized = normalizeIntelligentUiMode(mode);
  if (normalized === "plain") return "";
  if (normalized === "on_demand") return HINT_ON_DEMAND;
  return HINT_AUTO;
}

module.exports = {
  INTELLIGENT_UI_MODES,
  INTELLIGENT_UI_NATIVE_TYPES,
  DEFAULT_INTELLIGENT_UI_MODE,
  isValidIntelligentUiMode,
  normalizeIntelligentUiMode,
  buildIntelligentUiHint,
};
