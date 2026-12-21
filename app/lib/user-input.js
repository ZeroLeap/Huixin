"use strict";

const { newId } = require("./store");

function fail(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

function record(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function text(value, name, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw fail(400, `${name}无效`, -32602);
  }
  return value;
}

function questionsOf(params) {
  if (!Array.isArray(params.questions) || !params.questions.length || params.questions.length > 20) {
    throw fail(400, "用户输入请求的问题数量无效", -32602);
  }
  const ids = new Set();
  return params.questions.map((question) => {
    if (!record(question)) throw fail(400, "用户输入问题无效", -32602);
    const id = text(question.id, "问题 ID", 200);
    if (ids.has(id)) throw fail(400, "用户输入问题 ID 重复", -32602);
    ids.add(id);
    const options = question.options == null ? [] : question.options;
    if (!Array.isArray(options) || options.length > 50) throw fail(400, "问题选项无效", -32602);
    const labels = new Set();
    return {
      id,
      header: typeof question.header === "string" ? question.header.slice(0, 200) : "",
      question: text(question.question, "问题内容", 16000),
      multiSelect: question.multiSelect === true,
      isOther: question.isOther === true,
      isSecret: question.isSecret === true,
      options: options.map((option) => {
        if (!record(option)) throw fail(400, "问题选项无效", -32602);
        const label = text(option.label, "选项名称", 1000);
        if (labels.has(label)) throw fail(400, "问题选项重复", -32602);
        labels.add(label);
        return { label, description: typeof option.description === "string" ? option.description.slice(0, 4000) : "" };
      }),
    };
  });
}

function answersOf(body, questions) {
  if (!record(body) || !record(body.answers)) throw fail(400, "请提交各问题的回答");
  const ids = questions.map((q) => q.id);
  if (Object.keys(body.answers).length !== ids.length || Object.keys(body.answers).some((id) => !ids.includes(id))) {
    throw fail(400, "回答必须覆盖全部问题，不能包含未知问题");
  }
  const answers = Object.create(null);
  let size = 0;
  for (const question of questions) {
    const reply = Object.prototype.hasOwnProperty.call(body.answers, question.id) && body.answers[question.id];
    if (question.multiSelect) {
      if (!record(reply) || !Array.isArray(reply.answers) || reply.answers.length < 1 || reply.answers.length > 50) {
        throw fail(400, "多选问题至少需要提供一条回答");
      }
      const list = [];
      for (const rawItem of reply.answers) {
        const item = text(rawItem, "回答内容", 16000);
        size += item.length;
        if (size > 128000) throw fail(400, "回答内容过长，请缩短后再提交");
        if (question.options.length && !question.isOther && !question.options.some((option) => option.label === item)) {
          throw fail(400, "请从问题提供的选项中选择回答");
        }
        if (!list.includes(item)) list.push(item);
      }
      answers[question.id] = { answers: list };
      continue;
    }
    if (!record(reply) || !Array.isArray(reply.answers) || reply.answers.length !== 1) {
      throw fail(400, "每个问题需要提供一条回答");
    }
    const answer = text(reply.answers[0], "回答内容", 16000);
    size += answer.length;
    if (size > 128000) throw fail(400, "回答内容过长，请缩短后再提交");
    if (question.options.length && !question.isOther && !question.options.some((option) => option.label === answer)) {
      throw fail(400, "请从问题提供的选项中选择回答");
    }
    answers[question.id] = { answers: [answer] };
  }
  return answers;
}

// Codex agentMessage.questions is a non-blocking invitation to reply in chat.
// It does not own an RPC, consume an approval, or suspend the turn deadline.
function projectAsyncQuestions(message, job, event) {
  if (job.protocol !== "codex" || event.type !== "notification" || !job.nativeId || !job.turnId) return false;
  const { threadId, turnId, turn, item } = event.params || {};
  if (threadId !== job.nativeId || (turn?.id || turnId) !== job.turnId) return false;
  const items = event.method === "item/completed" ? [item]
    : event.method === "turn/completed" && Array.isArray(turn?.items) ? turn.items : [];
  let changed = false;
  for (const entry of items) {
    if (entry?.type !== "agentMessage" || typeof entry.id !== "string" || !entry.id || entry.id.length > 256
      || (entry.delivery != null && entry.delivery !== "async") || !Array.isArray(entry.questions)
      || !entry.questions.length || entry.questions.length > 20 || job.asyncQuestionItems?.has(entry.id)) continue;
    // Reject malformed sets as a whole. Never invent options from Markdown.
    const questions = [];
    let size = 0;
    for (const q of entry.questions) {
      const options = q?.options ?? [];
      if (!record(q) || q.isSecret || typeof q.title !== "string" || !q.title.trim() || q.title.length > 16000
        || !Array.isArray(options) || options.length > 50
        || options.some(o => typeof o !== "string" || !o.trim() || o.length > 1000)
        || new Set(options).size !== options.length) break;
      size += q.title.length + options.reduce((n, o) => n + o.length, 0);
      if (size > 64000) break;
      questions.push({ id: "q_" + (questions.length + 1), question: q.title, isOther: true,
        options: options.map(label => ({ label })) });
    }
    if (questions.length !== entry.questions.length) continue;
    (job.asyncQuestionItems ||= new Set()).add(entry.id);
    message.turnId ??= job.turnId;
    message.asyncQuestionItemId = entry.id;
    message.asyncQuestions = questions;
    changed = true;
  }
  return changed;
}

function attachUserInputs(relay) {
  function publish(session, control = false) {
    relay.touchSession(session);
    if (control && relay.persistControlState) relay.persistControlState(); else relay.saveNow();
    relay.emitSession(session);
  }

  relay._expireUserInputs = function expireUserInputs(job, reason) {
    if (!job || !job.pendingUserInputs) return;
    const session = relay.store.state.sessions[job.sessionId];
    let changed = false;
    for (const pending of [...job.pendingUserInputs.values()]) {
      pending.card.status = "expired";
      pending.card.decisionReason = reason;
      pending.card.finishedAt = relay.now();
      pending.resolve({ answers: {} });
      changed = true;
    }
    if (changed && session) publish(session, true);
  };

  relay._resolveUserInputRequest = function resolveUserInputRequest(job, params) {
    if (!job || !job.pendingUserInputs || !params || params.threadId !== job.nativeId) return;
    for (const pending of job.pendingUserInputs.values()) {
      if (pending.card.requestId !== params.requestId || pending.threadId !== params.threadId) continue;
      pending.card.status = "expired";
      pending.card.decisionReason = "resolved";
      pending.card.finishedAt = relay.now();
      pending.resolve({ answers: {} });
      const session = relay.store.state.sessions[job.sessionId];
      if (session) publish(session, true);
      break;
    }
  };

  relay._waitUserInput = function waitUserInput(sessionId, engine, req, adapter, bridge) {
    const job = relay.getJob(sessionId);
    if (!job || job.stopRequested || relay.closing) return Promise.resolve({ answers: {} });
    const supportedProtocol = ["codex", "pi-sdk"].includes(job.protocol) || (job.protocol === "acp" && job.engine === "claude");
    if (!supportedProtocol || job.adapter !== adapter || job.engine !== engine || !job.consumeEvents) {
      throw fail(400, "用户输入请求不属于当前智能体", -32602);
    }
    const params = req && req.params;
    const adapterTurnMatches = job.protocol === "pi-sdk"
      ? adapter.turnId === params?.turnId
      : job.protocol === "acp"
        ? Boolean(adapter.promptToken && adapter.promptToken.id === params?.turnId)
        : Boolean(adapter.activeTurn && adapter.activeTurn.id === params?.turnId);
    if (!record(params) || req.method !== "item/tool/requestUserInput"
      || (typeof req.id !== "string" && (typeof req.id !== "number" || !Number.isFinite(req.id)))
      || params.threadId !== job.nativeId || typeof params.turnId !== "string" || !params.turnId
      || (job.turnId ? params.turnId !== job.turnId : !adapterTurnMatches)) {
      throw fail(400, "用户输入请求与当前会话或轮次不匹配", -32602);
    }
    const itemId = text(params.itemId, "请求项目 ID", 200);
    const questions = questionsOf(params);
    const requestKey = `${typeof req.id}:${req.id}`;
    if (job.userInputRequestIds.has(requestKey)) throw fail(400, "用户输入请求 ID 重复", -32602);
    const session = relay.store.state.sessions[sessionId];
    const message = session && session.messages.find((m) => m.id === job.agentMsgId);
    if (!message || message.status !== "streaming" || (bridge && !bridge.valid())) return Promise.resolve({ answers: {} });
    const card = {
      id: newId("ui"), requestId: req.id, itemId, turnId: params.turnId,
      questions, isBlocking: params.isBlocking !== false, status: "pending", createdAt: relay.now(),
    };
    job.turnId = job.turnId || params.turnId;
    job.userInputRequestIds.add(requestKey);
    return new Promise((resolve) => {
      const pending = {
        card, adapter, threadId: params.threadId, turnId: params.turnId, bridge, expire,
        resolve(result) {
          if (!job.pendingUserInputs.delete(card.id)) return;
          bridge?.signal.removeEventListener("abort", expire);
          resolve(result);
        },
      };
      function expire() {
        if (job.pendingUserInputs.get(card.id) !== pending) return;
        card.status = "expired";
        card.decisionReason = bridge.signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
        card.finishedAt = relay.now();
        pending.resolve({ answers: {} });
        publish(session, true);
      }
      job.pendingUserInputs.set(card.id, pending);
      bridge?.signal.addEventListener("abort", expire, { once: true });
      if (!Array.isArray(message.userInputs)) message.userInputs = [];
      message.userInputs.push(card);
      try { publish(session); }
      catch (err) {
        job.pendingUserInputs.delete(card.id);
        bridge?.signal.removeEventListener("abort", expire);
        card.status = "expired";
        card.decisionReason = "publish-failed";
        card.finishedAt = relay.now();
        throw err;
      }
    });
  };

  function resolveTargetSessionId(sessionId, inputId) {
    const directJob = relay.getJob(sessionId);
    if (directJob && directJob.pendingUserInputs && directJob.pendingUserInputs.has(inputId)) {
      return sessionId;
    }
    const session = relay.getSession(sessionId);
    const lanes = session && session.groupLanes && typeof session.groupLanes === "object"
      ? Object.values(session.groupLanes)
      : [];
    for (const laneId of lanes) {
      if (typeof laneId !== "string" || !laneId || laneId === sessionId) continue;
      const lane = relay.store && relay.store.state && relay.store.state.sessions && relay.store.state.sessions[laneId];
      if (!lane || !lane.groupLane || lane.groupLane.parentSessionId !== session.id) continue;
      const laneJob = relay.getJob(laneId);
      if (laneJob && laneJob.pendingUserInputs && laneJob.pendingUserInputs.has(inputId)) {
        return laneId;
      }
    }
    return sessionId;
  }

  relay.respondUserInput = function respondUserInput(sessionId, inputId, body) {
    const targetSessionId = resolveTargetSessionId(sessionId, inputId);
    const session = relay.getSession(targetSessionId);
    const job = relay.getJob(targetSessionId);
    const pending = job && job.pendingUserInputs && job.pendingUserInputs.get(inputId);
    const supportedProtocol = Boolean(job && (["codex", "pi-sdk"].includes(job.protocol) || (job.protocol === "acp" && job.engine === "claude")));
    if (pending?.bridge && !pending.bridge.valid()) pending.expire();
    if (!job || job.stopRequested || relay.closing || !pending || pending.card.status !== "pending"
      || job.adapter !== pending.adapter || !supportedProtocol
      || job.nativeId !== pending.threadId || job.turnId !== pending.turnId
      || pending.adapter.closed || (pending.adapter.client && pending.adapter.client.closed)) {
      throw fail(409, "该问题已回答或失效，请等待新的问题");
    }
    // Cancellation is a separate decision. Never reinterpret an empty or
    // malformed answer as consent to discard a pending question.
    const cancel = record(body) && Object.hasOwn(body, "action");
    if (cancel && (body.action !== "cancel" || Object.keys(body).length !== 1)) {
      throw fail(400, "取消提问时只能提交取消操作");
    }
    const answers = cancel ? {} : answersOf(body, pending.card.questions);
    // At most 5 answers, even six-byte JSON escapes fit in the 64 KiB bridge.
    // Validate before consuming the card so the user can shorten and resubmit.
    if (pending.bridge && Object.values(answers).some(value => value.answers[0].length > 2000))
      throw fail(400, "每题回答请控制在 2000 字以内");
    // Commit only metadata before releasing the RPC. A failed write must
    // leave the same request available for retry, including its deadline.
    const { card } = pending;
    const { rev, updatedAt } = session;
    card.status = cancel ? "expired" : "answered";
    card.decisionReason = cancel ? "cancelled" : "user";
    card.finishedAt = relay.now();
    try {
      relay.touchSession(session);
      relay.saveNow();
    } catch (error) {
      session.rev = rev;
      session.updatedAt = updatedAt;
      card.status = "pending";
      delete card.decisionReason;
      delete card.finishedAt;
      throw error;
    }
    pending.resolve(cancel && pending.bridge ? { answers, cancelled: true } : { answers });
    try { relay.emitSession(session); }
    catch {
      if (relay.recordRuntimeWarning) relay.recordRuntimeWarning(session.id, "USER_INPUT_BROADCAST_FAILED");
      else process.emitWarning("USER_INPUT_BROADCAST_FAILED");
    }
    return card;
  };
}

module.exports = { attachUserInputs, projectAsyncQuestions };
