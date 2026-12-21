"use strict";

// The right panel and both model transports use the same session binding.
const http = require("node:http");
const crypto = require("node:crypto");
const path = require("node:path");
const { BrowserSession, validateUrl } = require("./browser-mcp");
const { BROWSER_NAME, BROWSER_LABEL, canonicalMcpNames } = require("./browser-identity");
const { DesktopBrowserBridge } = require("./desktop-browser-bridge");
const { validateBrowserArgs } = require("../../probes/adapters/browser-action-spec");
const { hasBrowserGrant } = require("./on-demand-browser");
const { redactString } = require("../../probes/lib/redact");
const LIMITATIONS = ["每个对话一个页面，不支持新标签页", "不支持上传、下载、iframe 或 shadow DOM 操作", "输入框的值不包含在快照中", "点击只确认事件派发，须读取快照确认页面结果"];
const fault = (message, statusCode = 409) => Object.assign(new Error(message), { statusCode });
const safeError = error => redactString(String(error?.message || error || "浏览器操作失败")).slice(0, 1200);
const urlText = value => { try { const url = new URL(value); if (!["http:", "https:"].includes(url.protocol)) return ""; url.username = ""; url.password = ""; return url.href; } catch (_) { return ""; } };

const TAB_OPS = ["tabs", "newTab", "switchTab", "closeTab"];
const MORE_ACTIONS = ["scroll", "press", "hover", "drag", "select", "wait", "clickAt", "hoverAt", "dragAt"];
const POINT_OPS = ["clickAt", "hoverAt", "dragAt"];
function changeDocument(entry, documentId) {
  if (entry.documentId === documentId) return;
  entry.documentId = documentId;
  entry.snapshot = null;
  entry.aiFrame = null;
  if (Number.isFinite(entry.aiAction?.x)) entry.aiAction = null;
}
const PRIVATE_OPS = { enable: ["privateMode", "isolatedProfile"], back: [], forward: [], reload: [], viewport: ["mode", "width", "height"], pick: ["x", "y"], stopAI: [], resumeAI: [], clearProfile: [] };
const SHARED_PROFILE = "mh-shared";
function profileScope(session, engine) {
  // Legacy group threads can host one member directly. The recipient in
  // memberId changes when composing a message; the page owner does not.
  const owner = session.groupLane?.memberId || session.groupParentMemberId || session.memberId;
  return JSON.stringify([session.project || session.id, session.spaceId, owner, engine, session.accountConnectionId]);
}
function mergeDesktopState(entry, state) {
  if (!state || entry.closed || entry.disconnected) return;
  if (state.seq && state.seq <= entry.desktopSeq) return;
  if (state.seq) entry.desktopSeq = state.seq;
  if (state.documentId !== undefined) changeDocument(entry, state.documentId);
  if (Array.isArray(state.tabs)) entry.tabs = state.tabs.map(tab => ({
    id: tab.id, title: String(tab.title || "").slice(0, 1000), url: urlText(tab.url),
  }));
  if (state.activeTabId !== undefined) entry.activeTabId = state.activeTabId;
  if (state.url !== undefined) entry.url = urlText(state.url);
  if (state.title !== undefined) entry.title = String(state.title || "").slice(0, 1000);
  if (state.status) entry.status = state.status;
  if (state.error !== undefined) entry.error = state.error ? safeError(state.error) : null;
  if (state.action && !entry.aiStopped) entry.aiAction = { ...state.action, at: Date.now() };
}

class ManagedBrowserManager {
  constructor(options = {}) {
    this.getSession = options.getSession;
    this.getJob = options.getJob;
    this.onChange = options.onChange || (() => {});
    this.onActivity = options.onActivity;
    this.options = options.browserOptions || {};
    this.createBrowser = options.createBrowser || (opts => new BrowserSession(opts));
    this.isMcpEnabled = options.isMcpEnabled || (() => true);
    this.desktop = new DesktopBrowserBridge();
    this.entries = new Map(); this.tokens = new Map();
    this.server = null; this.starting = null; this.origin = null; this.closed = false;
  }
  session(id) { const session = this.getSession(id); if (!session) throw fault("对话不存在", 404); return session; }
  async bridge() {
    if (this.closed) throw fault("浏览器宿主已关闭");
    if (this.origin) return this.origin;
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const server = this.server = http.createServer((req, res) => this.handleBridge(req, res));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { this.origin = `http://127.0.0.1:${server.address().port}`; resolve(this.origin); });
    }).finally(() => { this.starting = null; });
    return this.starting;
  }
  notify(entry) {
    entry.revision++;
    let session;
    try { session = this.getSession(entry.sessionId); } catch (error) { if (error.statusCode !== 404) throw error; }
    if (session) this.onChange(session);
  }
  async ensure(id, engine, privateMode, isolatedProfile) {
    const scope = profileScope(this.session(id), engine);
    if (this.closed) throw fault("浏览器宿主已关闭");
    let entry = this.entries.get(id);
    if (entry?.disconnected && !entry.closed) { await this.closeSession(id); entry = this.entries.get(id); }
    if (entry?.closed && !entry.cleanupConfirmed) { if (entry.closePromise) await entry.closePromise; else throw fault("上一浏览器清理未确认，请重试关闭后再启用"); }
    if (entry && (entry.engine !== engine || entry.scope !== scope)) { await this.closeSession(id); entry = null; }
    const sameMode = current => (privateMode === undefined || privateMode === current.privateMode) &&
      (isolatedProfile === undefined || isolatedProfile === current.isolatedProfile);
    if (entry && !entry.closed && !sameMode(entry)) throw fault("请先关闭原浏览器再切换登录模式");
    if (entry && !entry.closed) return entry;
    await this.bridge();
    if (this.closed) throw fault("浏览器宿主已关闭");
    entry = this.entries.get(id);
    if (entry && !entry.closed && entry.engine === engine && entry.scope === scope && sameMode(entry)) return entry;
    if (entry && !entry.closed) throw fault("浏览器绑定已变化，请刷新");
    if (entry?.closed && !entry.cleanupConfirmed) throw fault("上一浏览器清理未确认，请重试关闭后再启用");
    const isPrivate = privateMode ?? !this.desktop.connected;
    const isIsolated = !isPrivate && Boolean(isolatedProfile);
    entry = { sessionId: id, engine, generation: crypto.randomUUID(), token: null, queue: Promise.resolve(), revision: 1,
      scope, privateMode: isPrivate, isolatedProfile: isIsolated, tabs: [], desktopSeq: 0, aiEpoch: 0, aiPending: 0,
      status: "idle", url: "", documentId: crypto.randomUUID(), title: "", error: null, snapshot: null, enabled: true, modelBound: false, connections: new Map(), closed: false, cleanupConfirmed: false, closePromise: null };
    const onState = state => {
      if (entry.closed) return;
      if (entry.browser?.nativeView && state.status !== "disconnected") {
        mergeDesktopState(entry, state);
        this.notify(entry);
        return;
      }
      if (state.url !== undefined) entry.url = urlText(state.url);
      if (state.documentId) changeDocument(entry, state.documentId);
      if (state.status && !(state.status === "ready" && entry.error)) entry.status = state.status;
      if (state.error !== undefined) entry.error = state.error ? safeError(state.error) : null;
      if (state.status === "disconnected") {
        entry.disconnected = true; entry.modelBound = false; entry.connections.clear();
        this.tokens.delete(entry.token); entry.token = null;
      }
      this.notify(entry);
    };
    const onAction = action => {
      if (!entry.checkPointer || !action || typeof action !== "object") return;
      // DOM lookup is asynchronous. Stop or navigation can win the race
      // between finding the target and sending the first mouse event.
      entry.checkPointer();
      entry.aiAction = action;
      this.notify(entry);
    };
    entry.browser = this.desktop.connected ? this.desktop.create({
      sessionId: id, generation: entry.generation, onState, privateMode: entry.privateMode,
      profile: entry.isolatedProfile
        ? "mh-" + crypto.createHash("sha256").update(scope).digest("hex").slice(0, 32)
        : SHARED_PROFILE,
    }) : this.createBrowser({ ...this.options, allowRestart: false, onState, onAction });
    this.entries.set(id, entry);
    this.notify(entry); return entry;
  }
  async prepare(id, engine, selection) {
    const old = this.entries.get(id);
    if (old && !old.closed && old.engine !== engine) await this.closeSession(id);
    const names = canonicalMcpNames(selection.mcpServerNames || []);
    selection.mcpServerNames = names;
    const selected = names.includes(BROWSER_NAME);
    const current = this.entries.get(id);
    // Only this explicitly selected tool persists; other MCP selections retain
    // their existing per-turn behavior. Pi has no MCP bridge.
    if (engine === "pi") return selection;
    if (selected && current?.disconnected && !current.cleanupConfirmed) throw fault("受管页面连接已断开；请在右栏明确重新打开，旧工具连接不能恢复页面");
    if (selected && current?.closed && current.engine === engine) throw fault("此对话的受管页面已关闭；请在右栏明确重新打开，或重新选择" + BROWSER_LABEL + "启用后再发送");
    if (!selected && !(current && !current.closed && current.enabled && current.engine === engine && current.modelBound)) return selection;
    if (!this.isMcpEnabled()) {
      // A previous model connection must not count as authorization for
      // on-demand access on a later turn. Keep the user's page open.
      if (current?.modelBound) {
        this.tokens.delete(current.token);
        current.token = null;
        current.connections.clear();
        current.modelBound = false;
        current.aiEpoch++;
        this.notify(current);
      }
      if (selected) throw fault(BROWSER_LABEL + "已停用或不可用，请检查插件设置");
      return selection;
    }
    const entry = await this.ensure(id, engine);
    if (this.closed || entry.closed || entry.disconnected || this.entries.get(id) !== entry) throw fault("浏览器绑定已变化，请刷新");
    if (!entry.modelBound) {
      if (!this.isMcpEnabled()) throw fault(BROWSER_LABEL + "已停用或不可用，请检查插件设置");
      entry.token = crypto.randomBytes(32).toString("hex");
      this.tokens.set(entry.token, entry);
      entry.modelBound = true;
    }
    if (!selected) names.push(BROWSER_NAME);
    this.notify(entry); return selection;
  }
  integration(id, engine) {
    const entry = this.entries.get(id);
    if (!entry || entry.closed || entry.engine !== engine || !entry.modelBound) return null;
    const command = process.execPath, args = [path.join(__dirname, "managed-browser-mcp.js")];
    const env = { HUIXIN_BROWSER_BRIDGE_URL: this.origin + "/bridge", HUIXIN_BROWSER_BRIDGE_TOKEN: entry.token,
      MH_BROWSER_BRIDGE_URL: this.origin + "/bridge", MH_BROWSER_BRIDGE_TOKEN: entry.token };
    return { codex: { command, args, env }, acp: { name: BROWSER_NAME, command, args, env: Object.entries(env).map(([name, value]) => ({ name, value })) } };
  }
  state(id) {
    const session = this.session(id), entry = this.entries.get(id);
    const live = entry && !entry.closed && !entry.disconnected;
    const nativeView = live ? !!entry.browser.nativeView : this.desktop.connected;
    const aiActive = !!(live && !entry.aiStopped && (entry.aiPending || entry.aiUntil > Date.now() ||
      (entry.aiJob?.deref() && this.getJob?.(id) === entry.aiJob.deref())));
    const details = { nativeView, tabs: live ? entry.tabs : [], activeTabId: live && entry.activeTabId || null,
      privateMode: live ? entry.privateMode : !nativeView, isolatedProfile: !!(live && entry.isolatedProfile), aiActive, aiStopped: !!(live && entry.aiStopped), aiEpoch: live ? entry.aiEpoch : 0,
      aiAction: aiActive ? entry.aiAction : null };
    const activeConnections = entry && !entry.closed ? [...entry.connections.values()].filter(at => Date.now() - at < 15000).length : 0;
    const caps = { scope: "conversation", pageCount: 1, mcp: session.engine !== "pi", modelConfigured: !!entry?.modelBound && !entry.closed, modelConnected: activeConnections > 0, connectionObservation: "heartbeat_15s",
      turnAccess: hasBrowserGrant(this.getJob?.(id), session, entry),
      tools: ["navigate", "snapshot", "click", "type", "screenshot", "close", ...MORE_ACTIONS], limitations: LIMITATIONS };
    if (nativeView) { caps.pageCount = details.tabs.length; caps.tools.push(...TAB_OPS); caps.limitations = LIMITATIONS.slice(1); }
    if (!entry) return { ...details, sessionId: id, engine: session.engine, enabled: false, status: "closed", url: "", title: "", revision: 0, error: null, capabilities: caps, snapshot: null };
    return { ...details, sessionId: id, engine: entry.engine, enabled: !entry.closed && entry.enabled, status: entry.status, url: entry.url, documentId: entry.documentId,
      title: entry.title, generation: entry.generation, revision: entry.revision, viewport: entry.viewport || "desktop", error: entry.error, capabilities: caps, snapshot: entry.snapshot };
  }
  enqueue(entry, work) {
    const pending = entry.queue.then(() => { if (entry.closed || this.entries.get(entry.sessionId) !== entry || this.closed) throw fault("受管页面已关闭，请重新启用；旧工具连接不能恢复页面"); return work(); });
    entry.queue = pending.catch(() => {}); return pending;
  }
  async controlAI(entry, op) {
    // Stop bypasses the work queue. Invalidate outstanding operations even if
    // the user presses Resume before the old work finishes.
    const stopping = op === "stopAI";
    if (stopping) {
      entry.aiEpoch++;
      entry.aiStopped = true;
      entry.aiFrame = null;
      entry.aiAction = entry.aiJob = null;
      entry.aiUntil = 0;
      this.notify(entry);
    }
    const epoch = entry.aiEpoch;
    const control = async () => {
      if (entry.closed || entry.disconnected) throw fault("浏览器已断开");
      if (entry.browser.nativeView) {
        const reply = await entry.browser.run(op);
        mergeDesktopState(entry, reply.state);
      }
      if (!stopping && epoch === entry.aiEpoch) entry.aiStopped = false;
      this.notify(entry);
      return { state: this.state(entry.sessionId), result: { stopped: entry.aiStopped } };
    };
    const pending = (entry.control || Promise.resolve()).then(control, control);
    entry.control = pending;
    try { return await pending; }
    finally { if (entry.control === pending) entry.control = null; }
  }
  async action(id, body, expectedEntry = null, checkActive = null) {
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["op", "args", "expectedGeneration", "expectedDocument"].includes(key))) throw fault("浏览器操作参数无效", 400);
    const op = body.op, args = body.args ?? {}, ai = !!expectedEntry;
    if (typeof op !== "string" || typeof args !== "object" || Array.isArray(args)) throw fault("浏览器操作参数无效", 400);
    if (Object.hasOwn(PRIVATE_OPS, op)) {
      if (ai) throw fault("此操作仅供右栏使用", 403);
      if (Object.keys(args).some(k => !PRIVATE_OPS[op].includes(k))) throw fault("浏览器操作参数无效", 400);
      if (op === "enable" && args.privateMode !== undefined && typeof args.privateMode !== "boolean") throw fault("登录模式无效", 400);
      if (op === "enable" && args.isolatedProfile !== undefined && typeof args.isolatedProfile !== "boolean") throw fault("登录隔离设置无效", 400);
      if (op === "enable" && args.privateMode === true && args.isolatedProfile === true) throw fault("临时无痕模式不能与持久化隔离档案同时启用", 400);
      if (op === "pick" && (!body.expectedDocument || ![args.x, args.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1))) throw fault("元素选取需要页面版本和归一化坐标", 400);
      if (op === "viewport") {
        if (!["desktop", "mobile"].includes(args.mode)) throw fault("视口模式无效", 400);
        if ((args.width !== undefined || args.height !== undefined) &&
            (!Number.isInteger(args.width) || !Number.isInteger(args.height) || args.width < 320 || args.width > 2560 || args.height < 320 || args.height > 2000)) {
          throw fault("视口尺寸无效", 400);
        }
      }
    } else if (!(op === "newTab" && !ai && !Object.keys(args).length)) {
      validateBrowserArgs(op, args);
    }
    const verifyGeneration = () => {
      if (body.expectedGeneration != null && (typeof body.expectedGeneration !== "string" || body.expectedGeneration !== this.entries.get(id)?.generation)) throw fault("受管页面已更换，操作尚未发送；请读取当前页面后重新操作");
      if (body.expectedDocument != null && (typeof body.expectedDocument !== "string" || body.expectedDocument !== this.entries.get(id)?.documentId)) throw fault("页面文档已导航或刷新，操作尚未发送；请读取当前页面后重新操作");
    };
    verifyGeneration();
    if (ai && (expectedEntry.closed || this.entries.get(id) !== expectedEntry)) throw fault("浏览器工具连接已失效");
    if (ai && expectedEntry.aiStopped) throw fault("用户已停止浏览器操作", 403);
    if (op === "close") { await this.closeSession(id); return { state: this.state(id), result: { closed: true } }; }
    const session = this.session(id);
    const entry = expectedEntry || (["enable", "navigate", "newTab"].includes(op) ? await this.ensure(id, session.engine, args.privateMode, args.isolatedProfile) : this.entries.get(id));
    if (!entry || entry.closed || entry.disconnected) throw fault("浏览器未打开，请先导航");
    const native = entry.browser.nativeView;
    if (!native && (TAB_OPS.includes(op) || op === "clearProfile")) throw fault("该操作需要桌面原生浏览器");
    if (op === "stopAI" || op === "resumeAI") return this.controlAI(entry, op);
    if (op === "enable" && !native) return { state: this.state(id), result: { enabled: true } };
    const epoch = entry.aiEpoch, tab = entry.activeTabId;
    const job = ai && this.getJob?.(id);
    const document = body.expectedDocument || (ai && ["click", "type", "screenshot", ...MORE_ACTIONS].includes(op) ? entry.documentId : undefined);
    const check = () => {
      if (ai && (entry.aiStopped || epoch !== entry.aiEpoch)) throw fault("用户已停止浏览器操作", 403);
      if (job && (job.stopRequested || job !== this.getJob(id))) throw fault("本轮任务已结束");
      if (entry.closed || entry.disconnected || this.entries.get(id) !== entry || this.closed) throw fault("操作结果属于已关闭的页面，不能归入新页面");
      const current = this.session(id);
      if (current.engine !== entry.engine || entry.scope !== profileScope(current, current.engine)) throw fault("浏览器归属已变化，请重新打开");
      checkActive?.();
    };
    if (ai) {
      entry.aiPending++;
      this.notify(entry);
    }
    try {
      return await this.enqueue(entry, async () => {
        check();
        verifyGeneration();
        const panelFrame = !ai && op === "screenshot";
        const expectedViewport = ai && POINT_OPS.includes(op) && entry.aiFrame?.job?.deref() === job
          ? entry.aiFrame?.viewport : undefined;
        if (ai) {
          if (!native) entry.checkPointer = () => {
            check();
            if (document && document !== entry.documentId) throw fault("页面已切换，请重新读取快照");
          };
          const keepPoint = ["snapshot", "screenshot"].includes(op) && entry.aiJob?.deref() === job &&
            Number.isFinite(entry.aiAction?.x) && Date.now() - entry.aiAction.at < 2600;
          if (!keepPoint) {
            entry.aiAction = { op, at: Date.now() };
            this.notify(entry);
          }
          entry.aiJob = job ? new WeakRef(job) : null;
          // One invalidation per admitted model action. A read of the panel
          // frame or a user gesture must never open or move another panel.
          this.onActivity?.(session, { op, generation: entry.generation, revision: entry.revision, at: Date.now() });
        }
        let dispatched = false;
        try {
          if (!panelFrame) entry.error = null;
          const navigation = ["navigate", "back", "forward", "reload"].includes(op);
          if (navigation) {
            if (!native) changeDocument(entry, crypto.randomUUID());
            entry.status = "loading"; entry.snapshot = null; this.notify(entry);
          }
          let result, snapshot;
          if (native) {
            const actor = ai ? "ai" : "user";
            const reply = await entry.browser.run(op, expectedViewport ? { ...args, expectedViewport } : args, actor, tab, document);
            check();
            mergeDesktopState(entry, reply.state);
            result = reply.result;
            if (op === "clearProfile") {
              entry.browser.release();
              this.retire(entry);
              entry.status = "closed"; entry.cleanupConfirmed = true; entry.snapshot = null;
              this.notify(entry);
              return { result, state: this.state(id) };
            }
            if (navigation || op === "snapshot") snapshot = result;
            else if (checkActive && entry.url && !["screenshot", "tabs", "closeTab"].includes(op)) {
              dispatched = true;
              const next = await entry.browser.run("snapshot", {}, actor, entry.activeTabId, entry.documentId);
              check();
              mergeDesktopState(entry, next.state);
              if (next.state?.documentId !== entry.documentId) throw fault("页面已切换");
              snapshot = next.result;
            }
            if (reply.state?.documentId && reply.state.documentId !== entry.documentId && (navigation || op === "snapshot"))
              throw fault("页面已切换，请重新读取快照");
          } else {
            const beforeRead = entry.documentId;
            if (op === "navigate") result = await entry.browser.navigate(validateUrl(args.url));
            else if (["click", "hover"].includes(op)) result = await entry.browser[op](args.selector);
            else if (["clickAt", "hoverAt"].includes(op)) result = await entry.browser[op](args.x, args.y, expectedViewport);
            else if (op === "dragAt") result = await entry.browser.dragAt(args.x, args.y, args.targetX, args.targetY, expectedViewport);
            else if (op === "type") result = await entry.browser.type(args.selector, args.text);
            else if (op === "drag") result = await entry.browser.drag(args.selector, args.targetSelector);
            else if (op === "select") result = await entry.browser.select(args.selector, args.value);
            else if (op === "wait") result = await entry.browser.wait(args.selector, args.timeoutMs);
            else if (op === "press") result = await entry.browser.press(args.key);
            else if (op === "scroll") result = await entry.browser.scroll(args.deltaX, args.deltaY);
            else if (op === "viewport") result = await entry.browser.viewport(args.mode, args.width, args.height);
            else if (op === "pick") result = await entry.browser.pick(args.x, args.y);
            else result = await entry.browser[op]();
            check();
            if (op === "snapshot" && beforeRead !== entry.documentId) throw fault("页面已切换，请重新读取快照");
            if (navigation || op === "snapshot") snapshot = result;
            else if (op !== "screenshot") {
              dispatched = ai;
              const readDocument = entry.documentId;
              snapshot = await entry.browser.snapshot();
              if (readDocument !== entry.documentId) throw fault("页面已切换，请重新读取快照");
            }
            if (!panelFrame) entry.status = entry.browser.loading ? "loading" : entry.error ? "failed" : "ready";
          }
          check();
          // A panel frame is a read of the current revision, never its own invalidation.
          if (panelFrame) return { state: this.state(id), result };
          if (op === "screenshot" && ai && (document !== entry.documentId || tab !== entry.activeTabId))
            throw fault("截图期间页面已切换，请重新读取当前页面");
          if (op === "screenshot" && Number.isInteger(result?.width) && Number.isInteger(result?.height))
            entry.aiFrame = { job: entry.aiJob, viewport: { width: result.width, height: result.height } };
          if (op === "viewport") entry.viewport = args.mode;
          if (op === "pick") verifyGeneration();
          if (snapshot && typeof snapshot.url === "string") { entry.url = urlText(snapshot.url); entry.title = String(snapshot.title || "").slice(0, 1000); entry.snapshot = snapshot; }
          this.notify(entry);
          return { state: this.state(id), result };
        } catch (error) {
          check();
          if (panelFrame) throw fault(safeError(error), error.statusCode || 409);
          if (dispatched) {
            entry.snapshot = null;
            entry.error = "操作已派发，未能读取更新后的页面。请先读取快照核对结果，勿重复提交";
            this.notify(entry);
            throw fault(entry.error);
          }
          const msg = safeError(error);
          const disconnected = Boolean(entry.browser.connection?.closed);
          const aiTransient = ai && !disconnected && !["navigate", "back", "forward", "reload", "close", "clearProfile"].includes(op) && Boolean(entry.url);
          if (aiTransient) {
            // Keep the user's live page healthy; return retryable interaction errors directly to the AI caller.
            this.notify(entry);
            throw fault(msg, error.statusCode || 409);
          }
          entry.status = disconnected ? "disconnected" : "failed"; entry.error = msg; this.notify(entry); throw fault(entry.error, error.statusCode || 409);
        } finally {
          if (ai) entry.checkPointer = null;
        }
      });
    } finally {
      if (ai) {
        entry.aiPending--;
        if (entry.aiEpoch === epoch) entry.aiUntil = Date.now() + 2600;
        this.notify(entry);
      }
    }
  }
  async frame(id, expectedGeneration) {
    const entry = this.entries.get(id);
    if (!entry || entry.closed) throw fault("浏览器未打开");
    if (expectedGeneration != null && expectedGeneration !== entry.generation) throw fault("截图所属页面已更换");
    // Only share concurrent reads. Any intervening command needs a fresh frame.
    if (entry.frameRead?.tail === entry.queue) return entry.frameRead.promise;
    const promise = this.action(id, { op: "screenshot", expectedGeneration }).then(reply => reply.result);
    const read = entry.frameRead = { tail: entry.queue, promise };
    try { return await promise; }
    finally { if (entry.frameRead === read) entry.frameRead = null; }
  }
  retire(entry) {
    entry.closed = true; entry.enabled = false; entry.modelBound = false;
    this.tokens.delete(entry.token); entry.token = null; entry.connections.clear();
  }
  closeSession(id) {
    const entry = this.entries.get(id); if (!entry || entry.cleanupConfirmed) return Promise.resolve({ closed: true });
    if (entry.closePromise) return entry.closePromise;
    this.retire(entry);
    entry.status = "closing"; this.notify(entry);
    entry.closePromise = Promise.resolve().then(async () => {
      await entry.queue;
      try { await entry.browser.close(); entry.cleanupConfirmed = true; entry.status = "closed"; entry.error = null; entry.snapshot = null; }
      catch (error) { entry.status = "failed"; entry.error = safeError(error); this.notify(entry); throw fault(entry.error); }
      this.notify(entry); return { closed: true };
    }).finally(() => { entry.closePromise = null; });
    return entry.closePromise;
  }
  invalidate(id, generation) {
    const entry = this.entries.get(id);
    if (!entry || entry.generation !== generation) return Promise.resolve({ invalidated: false });
    return this.closeSession(id).then(result => ({ ...result, invalidated: true }));
  }
  async handleBridge(req, res) {
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(value)); };
    try {
      if (req.method !== "POST" || req.url !== "/bridge" || req.headers.origin || req.headers.host !== new URL(this.origin).host || !["127.0.0.1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return send(403, { error: "浏览器桥接访问被拒绝" });
      const token = String(req.headers.authorization || "").replace(/^Bearer /, ""); const entry = this.tokens.get(token);
      if (!entry || entry.closed || entry.token !== token) return send(403, { error: "浏览器工具连接已失效，请重新启用" });
      req.setEncoding("utf8");
      let text = ""; for await (const part of req) { text += part; if (Buffer.byteLength(text) > 262144) throw fault("浏览器请求过大", 413); }
      let body;
      try { body = JSON.parse(text); } catch (_) { throw fault("浏览器桥接 JSON 无效", 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) throw fault("浏览器桥接参数无效", 400);
      // A bridge can use only its current generation. It cannot navigate after
      // close or recreate a browser owned by a replacement capability.
      if (this.entries.get(entry.sessionId) !== entry || entry.closed || this.tokens.get(token) !== entry) return send(403, { error: "浏览器工具连接已失效" });
      if (body.op === "enable") throw fault("模型工具不能自行重新启用已关闭的页面", 403);
      if (["attach", "heartbeat", "detach"].includes(body.op)) {
        const id = body.args?.connectionId;
        if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || Object.keys(body.args).some(key => key !== "connectionId")) throw fault("浏览器连接身份无效", 400);
        for (const [key, at] of entry.connections) if (Date.now() - at >= 15000) entry.connections.delete(key);
        if (body.op === "detach") entry.connections.delete(id);
        else { if (!entry.connections.has(id) && entry.connections.size >= 32) throw fault("浏览器工具连接过多"); entry.connections.set(id, Date.now()); }
        if (body.op !== "heartbeat") this.notify(entry);
        return send(200, { result: { connected: body.op !== "detach", nativeView: !!entry.browser.nativeView } });
      }
      const { expectedEpoch, ...command } = body;
      if (expectedEpoch !== undefined && expectedEpoch !== entry.aiEpoch) throw fault("用户已接手过浏览器，请重新读取当前页面快照");
      const { result, state } = await this.action(entry.sessionId, command, entry);
      send(200, { result, state });
    } catch (error) { send(error.statusCode || 400, { error: safeError(error) }); }
  }
  close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = Promise.resolve().then(async () => {
      if (this.starting) await this.starting;
      const results = await Promise.allSettled([...this.entries.keys()].map(id => this.closeSession(id)));
      this.desktop.disconnect();
      this.tokens.clear();
      if (this.server?.listening) { this.server.closeAllConnections(); await new Promise(resolve => this.server.close(resolve)); }
      const failed = results.find(result => result.status === "rejected"); if (failed) throw failed.reason;
    }).finally(() => { this.closePromise = null; });
    return this.closePromise;
  }
}
module.exports = { ManagedBrowserManager, createManagedBrowserManager: options => new ManagedBrowserManager(options), LIMITATIONS };
