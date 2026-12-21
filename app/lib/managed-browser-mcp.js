"use strict";
const { runStdio } = require("./browser-mcp");
const { randomUUID } = require("node:crypto");
class ManagedBrowserProxy {
  constructor(options = {}) {
    // A bridge URL and its one-generation token must come from the same
    // binding. Never fill in a missing half from another environment prefix.
    const env = options.env || process.env;
    const prefix = env.HUIXIN_BROWSER_BRIDGE_URL || env.HUIXIN_BROWSER_BRIDGE_TOKEN ? "HUIXIN" : "MH";
    const explicit = options.url !== undefined || options.token !== undefined;
    this.url = explicit ? options.url : env[prefix + "_BROWSER_BRIDGE_URL"];
    this.token = explicit ? options.token : env[prefix + "_BROWSER_BRIDGE_TOKEN"];
    const url = new URL(this.url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/bridge" || url.username || url.password || url.search || url.hash || !/^[a-f0-9]{64}$/.test(this.token || "")) throw new Error("受管浏览器桥接绑定无效");
    this.fetch = options.fetch || globalThis.fetch;
    this.connectionId = randomUUID(); this.heartbeat = null;
  }
  async call(op, args = {}) {
    let response;
    const edit = ["click", "type", "press", "scroll", "hover", "drag", "select", "wait", "clickAt", "hoverAt", "dragAt"].includes(op);
    const message = edit ? { op, args, expectedDocument: this.documentId, expectedEpoch: this.aiEpoch } : { op, args };
    try { response = await this.fetch(this.url, { method: "POST", headers: { authorization: "Bearer " + this.token, "content-type": "application/json" }, body: JSON.stringify(message), signal: AbortSignal.timeout(30000) }); }
    catch (_) { throw new Error("受管浏览器工具连接中断，操作结果待核对；请查看当前页面，不会自动重试"); }
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "受管浏览器操作失败");
    if (["navigate", "snapshot", "screenshot"].includes(op)) {
      this.documentId = result.state?.documentId;
      this.aiEpoch = result.state?.aiEpoch;
    }
    return result.result;
  }
  navigate(url) { return this.call("navigate", { url }); }
  snapshot() { return this.call("snapshot"); }
  click(selector) { return this.call("click", { selector }); }
  type(selector, text) { return this.call("type", { selector, text }); }
  scroll(deltaX = 0, deltaY = 0) { return this.call("scroll", { deltaX, deltaY }); }
  press(key) { return this.call("press", { key }); }
  hover(selector) { return this.call("hover", { selector }); }
  drag(selector, targetSelector) { return this.call("drag", { selector, targetSelector }); }
  clickAt(x, y) { return this.call("clickAt", { x, y }); }
  hoverAt(x, y) { return this.call("hoverAt", { x, y }); }
  dragAt(x, y, targetX, targetY) { return this.call("dragAt", { x, y, targetX, targetY }); }
  select(selector, value) { return this.call("select", { selector, value }); }
  wait(selector, timeoutMs) { return this.call("wait", { selector, timeoutMs }); }
  tabs() { return this.call("tabs"); }
  newTab(url) { return this.call("newTab", { url }); }
  switchTab(tabId) { return this.call("switchTab", { tabId }); }
  closeTab(tabId) { return this.call("closeTab", { tabId }); }
  screenshot() { return this.call("screenshot"); }
  close() { return this.call("close"); }
  async attach() {
    if (this.heartbeat) return;
    const attached = await this.call("attach", { connectionId: this.connectionId });
    this.nativeView = attached?.nativeView === true;
    this.heartbeat = setInterval(() => this.call("heartbeat", { connectionId: this.connectionId }).catch(() => { clearInterval(this.heartbeat); this.heartbeat = null; }), 5000);
    this.heartbeat.unref();
  }
  async detach() { clearInterval(this.heartbeat); this.heartbeat = null; await this.call("detach", { connectionId: this.connectionId }).catch(() => {}); }
}
function runManagedStdio(options = {}) {
  const browser = options.browser || new ManagedBrowserProxy(options);
  return runStdio({ ...options, browser, closeBrowserOnShutdown: false, managed: true,
    beforeInitialize: () => browser.attach?.(), afterShutdown: () => browser.detach?.() });
}
module.exports = { ManagedBrowserProxy, runManagedStdio };
if (require.main === module) {
  try {
    const server = runManagedStdio();
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close().then(() => process.exit(0), () => process.exit(1)));
  } catch (_) { process.stderr.write("受管浏览器工具桥初始化失败\n"); process.exitCode = 1; }
}
