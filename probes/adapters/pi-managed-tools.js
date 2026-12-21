"use strict";

// Schemas are model-visible; the host closure owns MH sessions, policy and
// durable idempotency. Model arguments never select a parent, engine or source.
const fault = (message, code = "PI_MANAGED_INPUT_INVALID") => Object.assign(new Error(message), { code });
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const text = (maxLength, description) => ({ type: "string", minLength: 1, maxLength, ...(description ? { description } : {}) });
const MAX_MANAGED_CHILDREN = 32;
const ROLES = ["explore", "verify", "research", "implement", "worker"];
const MODES = ["inherit", "read-only", "project", "full"];
const TASK = schema({
  title: text(80, "Short task title shown on the main-thread subagent card and sidebar."),
  instruction: text(4000, "Self-contained task brief: state exact scope, files/modules to inspect or work on, questions to answer, and ask for structured findings (conclusion, file/line evidence references, concrete deliverables, unresolved items)."),
  role: { type: "string", enum: ROLES, description: "Optional subagent role ('explore', 'verify', 'research', 'implement', or 'worker'). Uses user-configured role/subagent model & effort if set; otherwise inherits this conversation's model and effort." },
  mode: { type: "string", enum: MODES, description: "Optional permission mode ('inherit', 'read-only', 'project', or 'full'). Default 'inherit' inherits this parent turn's current permission mode (including full read/write/command access when authorized); explicit 'read-only' narrows a child to read-only inspection. Never exceeds parent's permission ceiling." },
  inheritCurrentImages: { type: "boolean", description: "Default true: pass only the images explicitly attached to this parent turn, copied under the child's ownership after exact model capability validation. Never includes images from previous turns or arbitrary paths. Set false when this task should not receive the current images. Image failure is explicit; no silent text-only fallback." },
}, ["title", "instruction"]);
const READ_RESULT = schema({
  sessionId: text(200, "Owned child sessionId returned by mh_delegate_tasks or mh_spawn_agent."),
  offset: { type: "integer", minimum: 0, description: "0-based character offset into the child's full final text (default 0)." },
  limit: { type: "integer", minimum: 1, maximum: 12000, description: "Maximum characters to read in this page (default 4000, max 12000)." },
  includeTools: { type: "boolean", description: "When true, include a compact summary of the child's tool steps." },
}, ["sessionId"]);
const STEP = schema({ id: text(80), step: text(400), status: { type: "string", enum: ["pending", "in_progress", "completed"] } }, ["step", "status"]);

function object(value, allowed, required = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))
    || required.some(key => !Object.hasOwn(value, key))) throw fault("Invalid managed tool parameters");
}
function string(value, limit) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0")) throw fault("Expected a nonempty bounded string");
}
function task(value) {
  object(value, ["title", "instruction", "role", "mode", "inheritCurrentImages"], ["title", "instruction"]);
  string(value.title, 80); string(value.instruction, 4000);
  if (value.role !== undefined && (typeof value.role !== "string" || !ROLES.includes(value.role))) throw fault("Invalid subagent role");
  if (value.mode !== undefined && (typeof value.mode !== "string" || !MODES.includes(value.mode))) throw fault("Invalid subagent mode");
  if (value.inheritCurrentImages !== undefined && typeof value.inheritCurrentImages !== "boolean") throw fault("inheritCurrentImages must be a boolean");
}
function readAgentResult(value) {
  object(value, ["sessionId", "offset", "limit", "includeTools"], ["sessionId"]);
  string(value.sessionId, 200);
  if (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || value.offset < 0)) throw fault("Invalid offset");
  if (value.limit !== undefined && (!Number.isSafeInteger(value.limit) || value.limit < 1 || value.limit > 12000)) throw fault("Invalid limit");
  if (value.includeTools !== undefined && typeof value.includeTools !== "boolean") throw fault("includeTools must be a boolean");
}
function plan(value) {
  object(value, ["steps", "explanation", "expectedRevision"], ["steps"]);
  if (!Array.isArray(value.steps) || value.steps.length > 32) throw fault("Plans support up to 32 steps; use [] to clear the current plan");
  for (const step of value.steps) {
    object(step, ["id", "step", "status"], ["step", "status"]);
    string(step.step, 400);
    if (step.id !== undefined) string(step.id, 80);
    if (!["pending", "in_progress", "completed"].includes(step.status)) throw fault("Invalid plan step status");
  }
  if (value.explanation !== undefined && (typeof value.explanation !== "string" || value.explanation.length > 2000 || value.explanation.includes("\0"))) throw fault("Invalid plan explanation");
  if (value.expectedRevision !== undefined && (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0)) throw fault("Invalid plan revision");
}
function wait(value) {
  object(value, ["sessionIds"], ["sessionIds"]);
  if (!Array.isArray(value.sessionIds) || !value.sessionIds.length || value.sessionIds.length > MAX_MANAGED_CHILDREN || new Set(value.sessionIds).size !== value.sessionIds.length) throw fault(`Wait requires 1 to ${MAX_MANAGED_CHILDREN} distinct child session IDs`);
  value.sessionIds.forEach(id => string(id, 200));
}
function batch(value) {
  object(value, ["tasks"], ["tasks"]);
  if (!Array.isArray(value.tasks) || !value.tasks.length || value.tasks.length > MAX_MANAGED_CHILDREN) throw fault(`Delegate 1 to ${MAX_MANAGED_CHILDREN} independent tasks`);
  value.tasks.forEach(task);
}
function checkAbort(signal) {
  if (signal?.aborted) throw fault("Managed tool cancelled", "ABORT_ERR");
}
function result(value) {
  if (!value || typeof value !== "object") throw fault("Managed host returned no structured result", "PI_MANAGED_HOST_INVALID");
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
}

function createManagedTools({ host, getContext, onPlan = () => {} } = {}) {
  if (!host || typeof getContext !== "function") return [];
  const tools = [];
  const register = (name, label, description, parameters, validate, handler, planUpdate = false) => {
    tools.push({ name, label, description, parameters,
      async execute(id, params, signal) {
        checkAbort(signal); validate(params);
        if (typeof id !== "string" || !id || id.length > 512 || id.includes("\0")) throw fault("Managed tools require a valid tool call identity", "PI_MANAGED_SCOPE_INVALID");
        const context = getContext(id);
        if (!context || typeof context !== "object" || !context.nativeSessionId || !context.turnId || context.toolCallId !== id) throw fault("Managed tool requires the current owned turn", "PI_MANAGED_SCOPE_INVALID");
        const value = await host[handler](context, params, signal);
        if (planUpdate) onPlan(value);
        return result(value);
      },
    });
  };
  if (typeof host.readPlan === "function" && typeof host.writePlan === "function") {
    register("mh_plan_read", "Read plan", "Read the model's persisted work plan for this conversation, including its revision. This is separate from the user's message queue.", schema({}),
      value => object(value, []), "readPlan");
    register("mh_plan_write", "Update plan", "Replace the complete structured work plan as your work progresses. Preserve unfinished steps; mark only actual finished work completed. Use steps:[] to clear the plan. expectedRevision provides compare-and-swap protection; a stale revision fails without overwriting the plan. Plans do not create, reorder or execute user messages.",
      schema({ steps: { type: "array", maxItems: 32, items: STEP }, explanation: { type: "string", maxLength: 2000 }, expectedRevision: { type: "integer", minimum: 0 } }, ["steps"]), plan, "writePlan", true);
  }
  if (host.allowDelegate === false) return tools;
  if (typeof host.spawnAgent === "function") register("mh_spawn_agent", "Start managed agent", "Start one independent child agent when you also have independent parent work to run before calling mh_wait_agents. Returns its owned Huixin session/task IDs and accepted status. Wait for completion before reporting results. Up to 32 children per turn, depth one. By default children inherit parent project, permission mode (read-only / project / full), model, effort and source (or user-configured subagent/role model). Pass mode:'read-only' to restrict a child to read-only inspection when appropriate. Current-turn image attachments are copied and capability-checked unless inheritCurrentImages:false.",
    TASK, task, "spawnAgent");
  if (typeof host.waitAgents === "function") register("mh_wait_agents", "Wait for managed agents", "Await terminal results for 1 to 32 child session IDs started in this turn. While waiting, the host yields your runnable execution slot and project lock so queued children can run without deadlock. Returns each child's real status, model, structured summary (conclusion, evidenceRefs, deliverables, unresolved) and bounded text; failed/interrupted/unknown children must be reported honestly.",
    schema({ sessionIds: { type: "array", minItems: 1, maxItems: MAX_MANAGED_CHILDREN, uniqueItems: true, items: text(200) } }, ["sessionIds"]), wait, "waitAgents");
  if (typeof host.delegateTasks === "function") register("mh_delegate_tasks", "Delegate subagent tasks", "Delegate 1 to 32 self-contained exploration, verification, research or disjoint module tasks and await their results in a single call. By default children inherit this conversation's permission mode (including write/command access when parent is in project or full mode; pass mode:'read-only' for pure exploration or ensure disjoint file scopes when delegating parallel writes). Do not spawn subagents for trivial 1-2 file lookups. Returns each child's real sessionId, model, status, structured summary (conclusion, evidenceRefs, deliverables, unresolved) and bounded output; if textTruncated is true and you need deeper detail, call mh_read_agent_result.",
    schema({ tasks: { type: "array", minItems: 1, maxItems: MAX_MANAGED_CHILDREN, items: TASK } }, ["tasks"]), batch, "delegateTasks");
  if (typeof host.readAgentResult === "function") register("mh_read_agent_result", "Read child agent output", "Read a bounded page of an owned child agent's full output (and optional tool step summary) on demand when mh_delegate_tasks or mh_wait_agents returned textTruncated:true.",
    READ_RESULT, readAgentResult, "readAgentResult");
  return tools;
}

module.exports = { createManagedTools };
