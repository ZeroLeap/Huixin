"use strict";

const { randomUUID } = require("node:crypto");

// Only the Codex session bridge advertises this tool. The caller may choose
// the questions but never a destination, request id, permission or default.
const ASK_USER = {
  name: "huixin_ask_user",
  description: "Ask the user 1–5 questions and wait for explicit answers in this turn. Use when the next step depends on their answer. Each question allows free text. Answers use q_1, q_2 etc. Never request secrets or substitute this for an approval. If interrupted, do not infer consent.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["questions"],
    properties: { questions: { type: "array", minItems: 1, maxItems: 5, items: {
      type: "object", additionalProperties: false, required: ["title"],
      properties: {
        title: { type: "string", minLength: 1, maxLength: 1000 },
        options: { type: "array", maxItems: 10, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 200 } },
      },
    } } },
  },
};

const fail = (statusCode, message) => Object.assign(Error(message), { statusCode });
function validateAskUser(args) {
  const invalid = () => { throw fail(400, "提问内容或选项无效"); };
  const shape = (v, keys) => v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).every(key => keys.includes(key));
  const text = (v, limit) => typeof v === "string" && v.trim() && v.length <= limit;
  if (!shape(args, ["questions"]) || !Array.isArray(args.questions) || !args.questions.length || args.questions.length > 5) invalid();
  for (const q of args.questions) {
    if (!shape(q, ["title", "options"]) || !text(q.title, 1000)) invalid();
    if (q.options !== undefined && (!Array.isArray(q.options) || q.options.length > 10 ||
        q.options.some(v => !text(v, 200)) || new Set(q.options.map(v => v.trim())).size !== q.options.length)) invalid();
  }
  if (Buffer.byteLength(JSON.stringify(args)) > 48000) invalid();
  return args;
}

async function askUserForTurn(relay, session, job, args, signal, current) {
  const { nativeId: threadId, turnId, adapter } = job;
  const { project, groupLane } = session;
  const parentId = groupLane?.parentSessionId, memberId = groupLane?.memberId;
  const requestId = "huixin-ask-" + randomUUID();
  // Expire on the server before the transport's five-minute timeout.
  const ending = AbortSignal.any([signal, AbortSignal.timeout(280000)].filter(Boolean));
  function valid() {
    const runtime = relay.runtimes.get(session.id);
    if (parentId) {
      const parent = relay.store.state.sessions[parentId];
      if (!parent || parent.archived || parent.groupLanes?.[memberId] !== session.id ||
          session.parentSessionId !== parentId || session.groupLane?.memberId !== memberId) return false;
    }
    return !ending.aborted && !relay.closing && !session.archived && session.project === project &&
      relay.store.state.sessions[session.id] === session && job.protocol === "codex" && job.ranTurn && job.consumeEvents &&
      !job.closed && !job.finalizing && !job.awaitingConfirmation && !job.stopRequested &&
      !!threadId && !!turnId && job.nativeId === threadId && job.turnId === turnId &&
      job.closingTurnId !== turnId && job.adapter === adapter && !adapter.closed && !adapter.client?.closed &&
      relay.getJob(session.id) === job && runtime?.adapter === adapter && !runtime.releasing;
  }
  if (!valid() || job.pendingUserInputs.size) throw fail(409, "当前轮次不可提问或已有待回答的问题");
  const questions = validateAskUser(args).questions.map(({ title, options = [] }, index) => ({
    id: "q_" + (index + 1), question: title, isOther: true, options: options.map(label => ({ label })),
  }));
  const blocker = { id: requestId, threadId, turnId, blocking: true };
  // Keep human wait time out of this turn's deadline, as for native user input.
  const pending = adapter.pendingUserInputs instanceof Set ? adapter.pendingUserInputs : null;
  pending?.add(blocker);
  try {
    if (pending) adapter._checkWaiters?.();
    const result = await relay._waitUserInput(session.id, job.engine, {
      method: "item/tool/requestUserInput", id: requestId,
      params: { threadId, turnId, itemId: requestId, questions, isBlocking: true },
    }, adapter, { signal: ending, valid });
    if (result.cancelled) throw fail(499, "提问已取消，请勿推断用户选择");
    if (!valid() || current(ending).job !== job || Object.keys(result.answers).length !== questions.length)
      throw fail(409, "本次提问已失效");
    return result;
  } finally {
    if (pending?.delete(blocker)) adapter._checkWaiters?.();
  }
}

module.exports = { ASK_USER, validateAskUser, askUserForTurn };
