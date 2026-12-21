"use strict";

const { randomUUID } = require("node:crypto");
const { validateUrl } = require("./browser-mcp");
const fail = (statusCode, message) => Object.assign(Error(message), { statusCode });
// A turn grant is never serialized, reused by the next job or converted to a
// persistent MCP selection. Closing the page invalidates the grant.
const grants = new WeakMap();
const pending = new WeakSet();

function hasBrowserGrant(job, session, entry) {
  const grant = grants.get(job);
  return !!grant && !job.stopRequested && !entry?.closed && !entry?.aiStopped && entry?.generation === grant.generation &&
    entry.engine === job.engine && entry.status !== "disconnected" && grant.revision === (session.permissionRevision || 0);
}

async function requestAccess(relay, session, job, destination, signal) {
  if (pending.has(job)) throw fail(409, "本轮已有浏览器申请待确认");
  const requestId = "mh-browser-" + randomUUID();
  const title = "本轮使用对话浏览器";
  const reason = "允许本轮在右栏" + (destination ? "打开 " + destination : "查看当前页面") +
    "，可读取网页、截取可见画面、管理标签、点击、拖动和填写内容。浏览器可能已登录。可随时停止，关闭浏览器或本轮结束后授权失效。";
  const abort = () => {
    const approval = [...job.pendingApprovals.values()].find(p => p.requestId === requestId);
    if (approval) relay._settlePending(approval, "stop");
  };
  pending.add(job);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const result = await relay._waitApproval(session.id, job.engine, {
      id: requestId, method: "mh/browser/access", decisions: ["allow_once", "reject"],
      options: [{ optionId: "browse", kind: "allow_once", name: "仅允许本轮" },
        { optionId: "decline", kind: "reject_once", name: "拒绝" }],
      params: { threadId: job.nativeId, sessionId: job.nativeId, turnId: job.turnId, title, reason, toolCall: { title } },
    }, job.adapter);
    if (result !== "accept" && result !== "allow_once" &&
        !(result?.outcome?.outcome === "selected" && result.outcome.optionId === "browse"))
      throw fail(403, "本轮浏览器使用未获允许");
  } finally {
    signal?.removeEventListener("abort", abort);
    pending.delete(job);
  }
}

// Leave room for the bridge envelope within its 64 KiB response limit.
function pageResult(snapshot, state) {
  const text = String(snapshot.text || "");
  const page = { url: String(snapshot.url || "").slice(0, 2048), title: String(snapshot.title || "").slice(0, 256),
    text: text.slice(0, 8192), textTruncated: !!snapshot.textTruncated || text.length > 8192,
    elements: [], elementsTruncated: !!snapshot.elementsTruncated };
  if (Array.isArray(snapshot.videos) && snapshot.videos.length) page.videos = snapshot.videos.slice(0, 4);
  if (Array.isArray(state.tabs)) {
    page.activeTabId = String(state.activeTabId || "").slice(0, 128);
    page.tabs = [];
  }
  let remaining = 63000 - Buffer.byteLength(JSON.stringify(page));
  if (remaining < 0) {
    page.text = text.slice(0, 4096);
    page.textTruncated = true;
    remaining = 63000 - Buffer.byteLength(JSON.stringify(page));
  }
  for (const tab of state.tabs || []) {
    const item = { id: String(tab.id).slice(0, 128), title: String(tab.title || "").slice(0, 256), url: String(tab.url || "").slice(0, 2048) };
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (remaining < 0) { page.tabsTruncated = true; break; }
    page.tabs.push(item);
  }
  for (const el of snapshot.elements || []) {
    remaining -= Buffer.byteLength(JSON.stringify(el)) + 1;
    if (remaining < 0) { page.elementsTruncated = true; break; }
    page.elements.push(el);
  }
  return page;
}

async function browseForTurn(relay, session, job, { op, ...args }, signal, current) {
  const manager = relay.managedBrowser, id = session.id;
  if (!manager) throw fail(404, "浏览器服务不可用");
  const revision = session.permissionRevision || 0;
  const before = manager.state(id);
  const epoch = before.aiEpoch ?? 0;
  const check = () => {
    if (current(signal).job !== job || session.engine !== job.engine || revision !== (session.permissionRevision || 0))
      throw fail(409, "任务或权限已变化");
    const now = manager.state(id);
    // Resume permits fresh requests only. Do not revive a queued action or
    // approval that predates Stop, even if the same document is still visible.
    if (now.aiStopped || (now.aiEpoch ?? 0) !== epoch)
      throw fail(403, "用户已停止浏览器操作，请勿自动重试");
  };
  check();
  let destination;
  if (op === "navigate" || op === "newTab") {
    try { destination = new URL(validateUrl(args.url)).origin; }
    catch { throw fail(400, "请提供不含凭据的 HTTP(S) 地址"); }
  }
  if (before.enabled && before.engine !== job.engine) throw fail(409, "浏览器属于其他智能体");
  if (before.status === "disconnected" || before.status === "closing") throw fail(409, "浏览器已断开或正在关闭");
  if (before.nativeView === false && ["tabs", "newTab", "switchTab", "closeTab"].includes(op))
    return { supported: false, message: "当前浏览器仅支持单页，请使用 navigate 或 snapshot。" };
  if (["snapshot", "tabs", "screenshot"].includes(op) && !before.enabled) return { open: false, message: "没有已打开的页面，请使用 navigate 和 url。" };
  const edit = ["click", "type", "press", "scroll", "hover", "drag", "select", "wait", "clickAt", "hoverAt", "dragAt"].includes(op);
  const grant = grants.get(job);
  if (edit && (!grant?.document || grant.generation !== before.generation || grant.document !== before.documentId ||
      grant.activeTabId !== before.activeTabId || grant.revision !== revision || grant.epoch !== epoch))
    throw fail(409, "请先读取当前页面快照");
  if (["closeTab", "switchTab"].includes(op) && !before.tabs?.some(tab => tab.id === args.tabId))
    throw fail(409, "请先读取当前浏览器标签列表");
  const fullAccess = (job.executionMode || session.executionMode) === "full";
  if (!fullAccess && !before.capabilities.modelConfigured && !(before.enabled && grant?.generation === before.generation && grant.revision === revision)) {
    await requestAccess(relay, session, job, destination, signal);
    check();
    const after = manager.state(id);
    if (after.generation !== before.generation || after.enabled !== before.enabled || after.documentId !== before.documentId ||
        after.activeTabId !== before.activeTabId)
      throw fail(409, "等待授权期间页面已变化");
  }
  const entry = await manager.ensure(id, job.engine);
  check();
  if (before.enabled && entry.generation !== before.generation) throw fail(409, "页面已更换");
  grants.set(job, { generation: entry.generation, revision });
  const { state, result } = await manager.action(id, { op, args, expectedGeneration: entry.generation,
    ...(edit ? { expectedDocument: grant.document } : op === "screenshot" ? { expectedDocument: before.documentId } : {}) }, entry, check);
  check();
  if (op === "screenshot") {
    if (state.activeTabId !== before.activeTabId || state.documentId !== before.documentId)
      throw fail(409, "截图期间页面已更换，请重新读取");
    if (result?.mimeType !== "image/png" || typeof result.data !== "string" || !result.data.startsWith("iVBORw0KGgo"))
      throw fail(409, "没有可用的页面截图");
    if (result.data.length > 12 * 1024 * 1024) throw fail(413, "截图过大，请缩小浏览器视口");
    grants.set(job, { generation: state.generation, document: state.documentId, activeTabId: state.activeTabId, revision, epoch });
    return { url: state.url, title: state.title, width: result.width, height: result.height,
      image: { mimeType: result.mimeType, data: result.data } };
  }
  grants.set(job, { generation: state.generation, document: state.snapshot ? state.documentId : null, activeTabId: state.activeTabId, revision, epoch });
  return pageResult(state.snapshot || {}, state);
}

module.exports = { browseForTurn, hasBrowserGrant };
