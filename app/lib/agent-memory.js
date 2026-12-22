"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { redactString } = require("../../probes/lib/redact");

const base = "/api/memory/facts";
const actions = new Set(["create", "approve", "reject", "edit", "delete", "approve-all", "scan"]);
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_RECALL = 16;
const QUESTION_RE = /(?:[?？]$|[吗呢么]$|^(?:为什么|怎么|有没有|是不是|能否|可以吗))/u;
const EPHEMERAL_RE = /(?:现在|刚才|这次|这条|这张图|截图)/u;
const PROJECT_REF_RE = /(?:这个项目|本项目|当前项目|本仓库|这个仓库)/u;
const PROJECT_OR_REPO_RE = /(?:这个项目|本项目|当前项目|本仓库|这个仓库|仓库)/u;
const EN_PROJECT_REF_RE = /\b(?:this project|current project|this repo(?:sitory)?)\b/i;
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function privateText(text) {
  return redactString(text) !== text || /(?:密码|口令|令牌|密钥|凭据|私钥|验证码|\b(?:bearer|password|token|secret|api[_ -]?key|private[_ -]?key)\b|-----BEGIN|gh[pousr]_[A-Za-z0-9]|github_pat_|AKIA[A-Z0-9]{16})/iu.test(text);
}

function factField(input, max) {
  const value = typeof input === "string" && input.trim();
  if (!value || value.length > max || /[\u0000-\u001f\u007f]/.test(value) || privateText(value)) throw fail(400, "记忆字段无效");
  return value;
}

function projectScope(project) {
  if (typeof project !== "string" || !project.trim()) return "";
  const normalized = path.resolve(project.trim());
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isHumanGroupTurn(session, user, agent) {
  const turnKind = agent?.groupTurn?.kind || user?.groupTurn?.kind || "";
  if (turnKind === "handoff" || turnKind === "auto_mention") return false;
  if (!user?.kind) return true;
  return Boolean(session?.groupLane && user.kind === "group_turn"
    && (agent?.groupTurn?.kind === "broadcast" || user?.groupTurn?.kind === "broadcast")
    && (agent?.groupTurn?.triggerUserMessageId || user?.groupTurn?.triggerUserMessageId));
}

function resolveGroupParentId(session) {
  if (!session?.groupLane) return "";
  return session.parentSessionId || (typeof session.groupLane === "object" ? session.groupLane.parentSessionId : "") || "";
}

function extract(text, project) {
  const found = new Map();
  if (typeof text !== "string" || text.length > 32768 || /-----BEGIN[\s\S]*PRIVATE KEY/i.test(text)) return [];
  const pScope = projectScope(project);
  let fence = "";
  for (const line of text.split(/\r?\n/)) {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = "";
      continue;
    }
    if (fence || /^(?:\s*>|\s{4}|\t)/.test(line) || privateText(line)) continue;
    for (const sentence of line.match(/[^。！？!?；;]+[。！？!?；;]?/gu) || []) {
      if (/[?？]$/.test(sentence)) continue;
      const phrase = sentence.trim().replace(/[.。！!；;]$/, "");
      if (!phrase || phrase.length > 240 || QUESTION_RE.test(phrase) || EPHEMERAL_RE.test(phrase)) continue;
      let key, value, identity, scope = "";
      const language = phrase.match(/^(?:以后|今后|始终|请始终|请一直|默认|请默认|我(?:偏好|希望|喜欢|习惯))\s*(?:都|请)?用\s*(简体中文|繁体中文|中文|英文|英语|日语|法语|德语)\s*(?:回答|回复|交流|沟通)(?:我)?$/u)
        || phrase.match(/^(?:always |please always |by default,? |i prefer (?:you )?)(?:reply|respond|answer)(?:ing)? in (\p{L}[\p{L} -]{1,32})$/iu);
      const setting = phrase.match(/^我的(时区|工作语言|编辑器|称呼|默认终端|首选语言)(?:是|为|改为|改成|切换到|[:：=])\s*(.+)$/u)
        || phrase.match(/^my (time ?zone|editor|working language|preferred language|shell|name) (?:is(?: now)?|has changed to) (.+)$/iu);
      const fact = phrase.match(/^(请记住|记住|项目约定|项目事实|remember|project fact)\s*[:：,，]?\s*([^=：:]{1,48}?)\s*([=：:]|改为|改成|是)\s*(.+)$/iu);
      const factPrefix = fact ? fact[1].toLowerCase() : "";
      const factKey = fact ? fact[2].trim() : "";
      const factSep = fact ? fact[3] : "";
      const isProjectPrefix = factPrefix === "项目约定" || factPrefix === "项目事实" || factPrefix === "project fact";
      const structuredFact = Boolean(fact && pScope && (isProjectPrefix
        || (!/[,，、。]/.test(factKey) && !/[不没别]$/u.test(factKey) && (factSep !== "是" || !/^(?:我|你|他|她|它|这|那)/u.test(factKey)))));
      if (language) {
        key = "回复语言"; value = language[1];
      } else if (setting) {
        const labels = { timezone: "时区", "time zone": "时区", editor: "编辑器", "working language": "工作语言", "preferred language": "首选语言", shell: "默认终端", name: "称呼" };
        key = labels[setting[1].toLowerCase()] || setting[1]; value = setting[2];
      } else if (structuredFact) {
        key = factKey; value = fact[4]; scope = pScope;
      } else if (isProjectPrefix) {
        // A project fact must stay associated with a project.
        continue;
      } else {
        const explicitZh = phrase.match(/^(?:请记住|记住|帮我记住|记一下|别忘了|不要忘记)\s*[:：,，]?\s*(.{3,160})$/u);
        const explicitEn = phrase.match(/^(?:please\s+)?remember(?:\s+that)?\s*[:,\s]+(.{4,160})$/i);
        const projectConv = phrase.match(/^(?:本项目|这个项目|当前项目|本仓库|这个仓库)(?:使用|采用|统一用|默认用|基于|约定|要求|禁止|不要)(.{2,140})$/u);
        const ongoingRule = phrase.match(/^(?:以后|今后|平时|默认|始终|每次)(?:都|请|尽量|统一|优先|默认|始终|一般){0,3}(?:别|不要|不用|别再|先|用|按|保持|直接|只用|只让|必须|务必)(.{2,140})$/u);
        const habitZh = phrase.match(/^我(?:平时|一般|通常|习惯|偏好|更喜欢|不喜欢|讨厌|希望你(?:以后)?|要求你(?:以后)?)(.{3,120})$/u);
        const habitEn = phrase.match(/^I (?:usually|prefer to|prefer)\s+(.{2,120})$/iu);
        if (explicitZh) {
          value = explicitZh[1].trim();
          if (PROJECT_REF_RE.test(value) && pScope) {
            scope = pScope; key = "项目约定";
          } else {
            key = "用户约定";
          }
          identity = key + " · " + value;
        } else if (explicitEn) {
          value = explicitEn[1].trim();
          if (EN_PROJECT_REF_RE.test(value) && pScope) {
            scope = pScope; key = "项目约定";
          } else {
            key = "用户约定";
          }
          identity = key + " · " + value;
        } else if (projectConv) {
          if (!pScope) continue;
          scope = pScope; key = "项目约定"; value = phrase;
          identity = key + " · " + value;
        } else if (ongoingRule) {
          if (PROJECT_OR_REPO_RE.test(phrase) && pScope) scope = pScope;
          key = "协作规则"; value = phrase;
          identity = key + " · " + value;
        } else if (habitZh) {
          if (/^我(?:希望|要求)你(?!以后)(?:帮我|给我|把这|看一下|查一下)/u.test(phrase)) continue;
          key = "习惯"; value = phrase;
          identity = key + " · " + value;
        } else if (habitEn) {
          value = habitEn[1].trim(); key = "习惯";
          identity = "习惯 · " + value;
        } else continue;
      }
      value = value.trim();
      if (!value || value.length > 180 || /[\u0000-\u001f]/.test(key + value)) continue;
      const id = digest([scope, (identity || key).toLowerCase()]);
      found.set(id, { id, key, value, scope });
      if (found.size >= 16) return [...found.values()];
    }
  }
  return [...found.values()];
}

function layers(state) {
  const facts = Object.values(state.facts);
  const evidence = new Map(), scenes = new Map(), persona = [];
  const atoms = facts.map(fact => {
    for (const record of [fact.pending, fact.approved]) {
      if (!record?.source || record.source.kind === "manual") continue;
      const source = record.source;
      if (source.kind === "agent") {
        if (source.sessionId) evidence.set(JSON.stringify(["agent", source.sessionId, fact.id]), source);
        continue;
      }
      evidence.set(JSON.stringify([source.sessionId, source.messageId]), source);
    }
    if (fact.approved) {
      const atom = { id: fact.id, key: fact.key, value: fact.approved.value };
      if (!fact.scope) persona.push(atom);
      const project = fact.scope || fact.approved.source?.project;
      if (project) {
        if (!scenes.has(project)) scenes.set(project, []);
        scenes.get(project).push(atom);
      }
    }
    return { ...fact, value: (fact.pending || fact.approved).value, status: fact.pending ? "pending" : "approved" };
  });
  return { L0: [...evidence.values()], L1: atoms, L2: [...scenes].map(([project, items]) => ({project, items})), L3: persona };
}

function createAgentMemory({ dataDir, assertWritable = () => {}, listSessions = () => [], onChange = null }) {
  const file = path.join(dataDir, "agent-memory.json");
  let queue = Promise.resolve(), loading, state, recallByScope, error = null;

  function serialize(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  function counts(next) {
    let pendingCount = 0, approvedCount = 0;
    for (const row of Object.values(next.facts)) {
      if (row.pending) pendingCount++;
      if (row.approved) approvedCount++;
    }
    return { pendingCount, approvedCount };
  }

  function notifyChange(next) {
    if (typeof onChange !== "function") return;
    try { onChange({ ...counts(next), revision: next.revision }); } catch (_) {}
  }

  async function readIndex() {
    let handle;
    try {
      handle = await fs.promises.open(file, "r");
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_BYTES) throw fail(500, "记忆索引超出容量");
      const loaded = JSON.parse(await handle.readFile("utf8"));
      if (loaded.version !== 1 || !Number.isSafeInteger(loaded.revision) || !loaded.facts || !loaded.watermarks
        || Array.isArray(loaded.facts) || Array.isArray(loaded.watermarks)
        || typeof loaded.facts !== "object" || typeof loaded.watermarks !== "object") throw fail(500, "记忆索引格式损坏");
      for (const [id, row] of Object.entries(loaded.facts)) {
        if (!row || row.id !== id || !/^[0-9a-f]{64}$/.test(id) || typeof row.key !== "string" || typeof row.scope !== "string"
          || !Number.isSafeInteger(row.revision) || !(row.approved || row.pending)
          || [row.approved, row.pending].some(r => r && (typeof r.value !== "string" || (!r.source?.messageId && !["manual", "agent"].includes(r.source?.kind))))) throw fail(500, "记忆条目格式损坏");
      }
      state = loaded;
    } catch (err) {
      if (err.code !== "ENOENT") throw fail(500, "记忆索引读取失败");
      state = {version: 1, revision: 0, facts: {}, watermarks: {}};
    } finally { await handle?.close(); }
    return state;
  }

  function load() {
    if (state) return Promise.resolve(state);
    loading ||= readIndex().finally(() => { loading = null; });
    return loading;
  }

  async function persist(next, approvedChanged = false) {
    assertWritable();
    next.revision++;
    const payload = JSON.stringify(next);
    if (Buffer.byteLength(payload) > MAX_BYTES) throw fail(507, "记忆索引空间不足，请清理条目");
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      await fs.promises.writeFile(temporary, payload, { flag: "wx", mode: 0o600 });
      // Ownership may change while the write is pending. Commit synchronously after checking it.
      assertWritable();
      fs.renameSync(temporary, file);
      state = next;
      error = null;
      if (approvedChanged) recallByScope = null;
      notifyChange(next);
    } finally {
      await fs.promises.rm(temporary, { force: true });
    }
  }

  function observeTurn(session, user, agent) {
    if (!session?.id || session.managedOrigin || session.workflowId
      || (session.parentSessionId && !session.groupLane)
      || user?.role !== "user" || !user.id || user.command || user.guideContinuation
      || !isHumanGroupTurn(session, user, agent)
      || agent?.role !== "agent" || agent.deliveryState !== "completed" || agent.status !== "completed") return Promise.resolve();
    const at = new Date(user.createdAt).getTime();
    if (!Number.isFinite(at)) return Promise.resolve();
    const input = user.cleanText || user.text;
    const project = agent.project || session.project;
    const parentId = resolveGroupParentId(session);
    const source = {
      sessionId: parentId || session.id,
      messageId: agent.groupTurn?.triggerUserMessageId || user.groupTurn?.triggerUserMessageId || user.id,
      engine: agent.engine,
      project: projectScope(project),
      createdAt: new Date(at).toISOString(),
    };
    return serialize(async () => {
      const candidates = extract(input, project);
      if (!candidates.length) return;
      const current = await load();
      const watermark = source.createdAt + "/" + digest([source.sessionId, source.messageId]);
      const updates = candidates.filter(item => {
        if (current.watermarks[item.id] && current.watermarks[item.id] >= watermark) return false;
        const existing = current.facts[item.id];
        const samePending = existing?.pending?.value === item.value
          && existing.pending.source?.sessionId === source.sessionId
          && existing.pending.source?.messageId === source.messageId;
        const sameApproved = !existing?.pending && existing?.approved?.value === item.value
          && existing.approved.source?.sessionId === source.sessionId
          && existing.approved.source?.messageId === source.messageId;
        return !samePending && !sameApproved;
      });
      if (!updates.length) return;
      const next = structuredClone(current);
      for (const {id, key, value, scope} of updates) {
        const row = next.facts[id] ||= { id, key, scope, approved: null, pending: null };
        row.revision = next.revision + 1;
        if (row.approved?.value === value) {
          row.pending = null;
          row.approved.source = source;
        } else row.pending = { value, source };
        next.watermarks[id] = watermark;
      }
      await persist(next);
      error = null;
    }).catch(err => { error = err.statusCode === 507 ? err.message : "本次主动记忆提炼未保存"; });
  }

  function proposeFromAgent({ key: rawKey, value: rawValue, scope: rawScope, project, sessionId, engine } = {}) {
    return serialize(async () => {
      if (!["global", "project"].includes(rawScope)) throw fail(400, "记忆范围无效");
      const key = factField(rawKey, 48), value = factField(rawValue, 180);
      let scope = "";
      if (rawScope === "project") {
        if (typeof project !== "string" || project.length > 32767 || /[\x00-\x1f]/.test(project)
          || !path.isAbsolute(project.trim()) || (process.platform === "win32" && path.parse(project.trim()).root.length < 3)) {
          throw fail(400, "项目记忆需要完整项目路径");
        }
        scope = projectScope(project);
      }
      const id = digest([scope, key.toLowerCase()]);
      const current = await load();
      const next = structuredClone(current);
      const row = next.facts[id] ||= { id, key, scope, approved: null, pending: null };
      const createdAt = new Date().toISOString();
      const source = {
        kind: "agent",
        ...(sessionId ? { sessionId: String(sessionId) } : {}),
        ...(engine ? { engine: String(engine) } : {}),
        project: scope,
        createdAt,
      };
      row.pending = { value, source };
      row.revision = next.revision + 1;
      const watermark = createdAt + "/" + digest(["agent", sessionId || "", key, value]);
      if (!next.watermarks[id] || watermark > next.watermarks[id]) next.watermarks[id] = watermark;
      await persist(next);
      return { id, revision: row.revision, status: "pending" };
    });
  }

  async function scanSessions() {
    const current = await load();
    const rawSessions = typeof listSessions === "function" ? listSessions() : [];
    const allSessions = Array.isArray(rawSessions) ? rawSessions.filter(s => s && typeof s === "object" && s.id) : [];
    const byId = new Map(allSessions.map(s => [s.id, s]));
    const ordered = [
      ...allSessions.filter(s => !s.groupLane),
      ...allSessions.filter(s => Boolean(s.groupLane)),
    ];
    let scannedSessions = 0;
    let scannedMessages = 0;
    const seenMessages = new Set();
    const next = structuredClone(current);
    const touchedIds = new Set();
    let changed = false;

    for (const session of ordered) {
      if (session.trashedAt || session.purgedAt || session.managedOrigin || session.workflowId) continue;
      if (session.parentSessionId && !session.groupLane) continue;
      const parentId = resolveGroupParentId(session);
      if (parentId && byId.has(parentId)) {
        const parent = byId.get(parentId);
        if (parent.trashedAt || parent.purgedAt || parent.managedOrigin || parent.workflowId) continue;
      }
      scannedSessions++;
      const msgs = Array.isArray(session.messages) ? session.messages : [];
      for (let i = 0; i < msgs.length; i++) {
        const user = msgs[i];
        if (!user || user.role !== "user" || !user.id || user.command || user.guideContinuation) continue;
        const userTurnKind = user.groupTurn?.kind || "";
        if (userTurnKind === "handoff" || userTurnKind === "auto_mention") continue;
        let agent = null;
        for (let j = i + 1; j < msgs.length; j++) {
          const m = msgs[j];
          if (!m || m.role !== "agent") continue;
          if (m.groupTurn?.triggerUserMessageId !== user.id) continue;
          const turnKind = m.groupTurn?.kind || "";
          if (turnKind === "handoff" || turnKind === "auto_mention") continue;
          if (m.status === "completed" && (!m.deliveryState || m.deliveryState === "completed")) {
            agent = m;
            break;
          }
        }
        if (!agent) {
          for (let j = i + 1; j < msgs.length; j++) {
            const m = msgs[j];
            if (!m) continue;
            if (m.role === "user") break;
            if (m.role !== "agent") continue;
            const turnKind = m.groupTurn?.kind || "";
            if (turnKind === "handoff" || turnKind === "auto_mention") continue;
            if (m.status === "completed" && (!m.deliveryState || m.deliveryState === "completed")) {
              agent = m;
              break;
            }
          }
        }
        if (!agent || !isHumanGroupTurn(session, user, agent)) continue;
        const sourceSessionId = parentId || session.id;
        const sourceMessageId = agent.groupTurn?.triggerUserMessageId || user.groupTurn?.triggerUserMessageId || user.id;
        const dedupeKey = JSON.stringify([sourceSessionId, sourceMessageId]);
        if (seenMessages.has(dedupeKey)) continue;
        seenMessages.add(dedupeKey);

        const at = new Date(user.createdAt || agent.createdAt || session.createdAt).getTime();
        if (!Number.isFinite(at)) continue;
        scannedMessages++;
        const input = user.cleanText || user.text;
        const project = agent.project || session.project;
        const candidates = extract(input, project);
        if (!candidates.length) continue;
        const source = {
          sessionId: sourceSessionId,
          messageId: sourceMessageId,
          engine: agent.engine || session.engine || "unknown",
          project: projectScope(project),
          createdAt: new Date(at).toISOString(),
        };
        const watermark = source.createdAt + "/" + digest([source.sessionId, source.messageId]);
        for (const { id, key, value, scope } of candidates) {
          if (next.watermarks[id] && next.watermarks[id] >= watermark) continue;
          const row = next.facts[id] ||= { id, key, scope, approved: null, pending: null };
          row.revision = next.revision + 1;
          if (row.approved?.value === value) {
            row.pending = null;
            row.approved.source = source;
          } else {
            row.pending = { value, source };
            touchedIds.add(id);
          }
          next.watermarks[id] = watermark;
          changed = true;
        }
      }
    }
    if (changed) await persist(next);
    const active = changed ? next : current;
    return {
      scannedSessions,
      scannedMessages,
      addedCount: touchedIds.size,
      revision: active.revision,
      layers: layers(active),
    };
  }

  async function createManual(body) {
    if (!body || typeof body !== "object" || !["global", "project"].includes(body.scope)
      || Object.keys(body).some(k => !["key", "value", "scope", "project", "expectedRevision"].includes(k))
      || ("expectedRevision" in body && (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1))) throw fail(400, "记忆创建参数无效");
    const key = factField(body.key, 48), value = factField(body.value, 180);
    let scope = "";
    if (body.scope === "project") {
      if (typeof body.project !== "string" || body.project.length > 32767 || /[\x00-\x1f]/.test(body.project)
        || !path.isAbsolute(body.project.trim()) || (process.platform === "win32" && path.parse(body.project.trim()).root.length < 3)) {
        throw fail(400, "项目记忆需要完整项目路径");
      }
      scope = projectScope(body.project);
    } else if ("project" in body) throw fail(400, "全局记忆不接受项目路径");
    const id = digest([scope, key.toLowerCase()]);
    const current = await load();
    if (current.facts[id]?.revision !== body.expectedRevision) throw fail(409, "记忆已变更，请刷新");
    const next = structuredClone(current);
    const row = next.facts[id] ||= { id, key, scope, approved: null };
    const createdAt = new Date().toISOString();
    row.pending = { value, source: { kind: "manual", project: scope, createdAt } };
    row.revision = next.revision + 1;
    // A previously started turn must not arrive late and replace the user's entry.
    const watermark = createdAt + "/~";
    if (!next.watermarks[id] || watermark > next.watermarks[id]) next.watermarks[id] = watermark;
    await persist(next);
    return { id, revision: row.revision };
  }

  function dispatch(method, pathname, body = {}) {
    return serialize(async () => {
      if (method === "GET" && pathname === base) {
        const current = await load();
        return { revision: current.revision, layers: layers(current), error };
      }
      const action = pathname.slice(base.length + 1);
      if (method !== "POST" || !pathname.startsWith(base + "/") || !actions.has(action)) throw fail(405, "记忆操作不受支持");
      if (action === "create") return createManual(body);
      if (action === "scan") {
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length > 0) throw fail(400, "记忆操作参数无效");
        return scanSessions();
      }
      if (action === "approve-all") {
        if (!body || typeof body !== "object" || Array.isArray(body)
          || Object.keys(body).some(k => k !== "expectedRevision")
          || ("expectedRevision" in body && !Number.isSafeInteger(body.expectedRevision))) throw fail(400, "记忆操作参数无效");
        const current = await load();
        if ("expectedRevision" in body && current.revision !== body.expectedRevision) throw fail(409, "记忆已变更，请刷新");
        const pendingIds = Object.keys(current.facts).filter(id => Boolean(current.facts[id]?.pending));
        if (!pendingIds.length) return { approvedCount: 0, revision: current.revision, layers: layers(current) };
        const next = structuredClone(current);
        for (const id of pendingIds) {
          const row = next.facts[id];
          row.approved = row.pending;
          row.pending = null;
          row.revision = next.revision + 1;
        }
        await persist(next, true);
        return { approvedCount: pendingIds.length, revision: next.revision, layers: layers(next) };
      }
      if (!body || typeof body !== "object" || typeof body.id !== "string" || !/^[0-9a-f]{64}$/.test(body.id) || !Number.isSafeInteger(body.expectedRevision)
        || Object.keys(body).some(k => !["id", "expectedRevision", ...(action === "edit" ? ["value"] : [])].includes(k))) throw fail(400, "记忆操作参数无效");
      const current = await load(), existing = current.facts[body.id];
      if (!existing) throw fail(404, "记忆不存在");
      if (existing.revision !== body.expectedRevision) throw fail(409, "记忆已变更，请刷新");
      if (["approve", "reject"].includes(action) && !existing.pending) throw fail(409, "没有待审核的更改");
      const next = structuredClone(current), row = next.facts[body.id];
      if (action === "edit") {
        (row.pending || row.approved).value = factField(body.value, 180);
      } else if (action === "approve") {
        row.approved = row.pending;
        row.pending = null;
      } else if (action === "reject") row.pending = null;
      if (action === "delete" || (!row.pending && !row.approved)) delete next.facts[body.id];
      else row.revision = next.revision + 1;
      await persist(next, true);
      return { revision: next.revision };
    });
  }

  async function pendingCount() {
    try {
      await load();
      return Object.values(state.facts).filter(row => Boolean(row.pending)).length;
    } catch {
      return 0;
    }
  }

  async function recall(project) {
    // Ordinary sends read the last committed decisions without joining the extraction queue.
    try {
      await load();
      if (!recallByScope) {
        const index = new Map();
        const rows = Object.values(state.facts).filter(row => row.approved).sort((a, b) => b.revision - a.revision);
        for (const row of rows) {
          if (!index.has(row.scope)) index.set(row.scope, []);
          const group = index.get(row.scope);
          if (group.length < MAX_RECALL) group.push({ key: row.key, value: row.approved.value });
        }
        recallByScope = index;
      }
      const scope = projectScope(project);
      const local = scope && recallByScope.get(scope) || [];
      const localKeys = new Set(local.map(item => item.key.toLowerCase()));
      const global = (recallByScope.get("") || []).filter(item => !localKeys.has(item.key.toLowerCase()));
      return [...local, ...global].slice(0, MAX_RECALL).map(item => ({...item}));
    } catch {
      error = "记忆索引读取失败";
      return [];
    }
  }

  return { observeTurn, dispatch, recall, proposeFromAgent, pendingCount, summary: async () => counts(await load()), flush: () => queue };
}

module.exports = { createAgentMemory };
