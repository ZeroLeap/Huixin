"use strict";

// Shared by the resource bridge, MCP and the browser host. Host-only controls
// (grant, resume, clear profile, etc.) must never become model operations.
const selector = { type: "string", minLength: 1, maxLength: 2000, description: "Unique CSS selector from the current page snapshot." };
const delta = { type: "number", minimum: -10000, maximum: 10000, description: "Distance in CSS pixels." };
const coordinate = { type: "integer", minimum: 0, maximum: 65535, description: "Viewport CSS pixels from the top-left, scaled from the latest screenshot." };
const fields = {
  url: { type: "string", minLength: 1, maxLength: 8192, description: "HTTP(S) URL without credentials." },
  selector, targetSelector: selector, text: { type: "string", maxLength: 65536 },
  x: coordinate, y: coordinate, targetX: coordinate, targetY: coordinate,
  value: { type: "string", maxLength: 2000 },
  key: { type: "string", enum: ["Enter", "Escape", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"] },
  deltaX: delta, deltaY: delta, timeoutMs: { type: "integer", minimum: 1, maximum: 10000 },
  tabId: { type: "string", minLength: 1, maxLength: 128, description: "Exact ID returned by tabs." },
};
const required = {
  navigate: ["url"], snapshot: [], click: ["selector"], type: ["selector", "text"], screenshot: [], close: [],
  scroll: [], press: ["key"], hover: ["selector"], drag: ["selector", "targetSelector"], select: ["selector", "value"], wait: ["selector"],
  clickAt: ["x", "y"], hoverAt: ["x", "y"], dragAt: ["x", "y", "targetX", "targetY"],
  tabs: [], newTab: ["url"], switchTab: ["tabId"], closeTab: ["tabId"],
};
const optional = { scroll: ["deltaX", "deltaY"], wait: ["timeoutMs"] };
const fieldNames = op => [...required[op], ...(optional[op] || [])];
function browserActionSchema(op) {
  return { type: "object", additionalProperties: false, required: required[op],
    properties: Object.fromEntries(fieldNames(op).map(key => [key, fields[key]])) };
}

function validateBrowserArgs(op, args) {
  const invalid = message => { throw Object.assign(Error(message), { statusCode: 400 }); };
  if (typeof op !== "string" || !Object.hasOwn(required, op)) invalid("不支持的浏览器操作");
  if (!args || typeof args !== "object" || Array.isArray(args)) invalid("工具参数必须是对象");
  for (const key of required[op]) if (!Object.hasOwn(args, key)) invalid("缺少参数：" + key);
  const names = fieldNames(op);
  for (const [key, value] of Object.entries(args)) {
    if (!names.includes(key)) invalid("不支持的参数：" + key);
    const rule = fields[key];
    if (rule.type === "string") {
      if (typeof value !== "string" || (rule.minLength && !value.trim()) || value.length > rule.maxLength ||
        (rule.enum && !rule.enum.includes(value))) invalid("浏览器参数无效：" + key);
    } else if (!Number.isFinite(value) || (rule.type === "integer" && !Number.isInteger(value)) ||
      value < rule.minimum || value > rule.maximum) invalid("浏览器参数超出范围：" + key);
  }
  if (names.includes("url")) {
    let url;
    try { url = new URL(args.url); } catch { invalid("请提供有效的 HTTP(S) 地址"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) invalid("请提供不含凭据的 HTTP(S) 地址");
  }
  if (op === "scroll" && !args.deltaX && !args.deltaY) invalid("请指定非零滚动距离 deltaX 或 deltaY");
  return args;
}

module.exports = { fields, fieldNames, browserActionSchema, validateBrowserArgs };
