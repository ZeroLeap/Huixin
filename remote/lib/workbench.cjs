'use strict';

// Shared by the desktop, the outbound bridge and the relay. Keep this projection
// idempotent. There are no free-form labels, paths, prompts, errors or identities.
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const percent = value => Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
const instant = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
const choice = (value, allowed) => allowed.includes(value) ? value : null;

function quotaSummary(quota) {
  if (!Array.isArray(quota?.accounts)) return null;
  const accounts = quota.accounts.filter(a => ['codex','antigravity','grok'].includes(a?.engine)).slice(0, 3);
  if (!accounts.length && !instant(quota.fetchedAt)) return null;
  return {
    fetchedAt: instant(quota.fetchedAt),
    accounts: accounts.map(a => ({
      engine: a.engine, available: a.available === true, fetchedAt: instant(a.fetchedAt),
      windows: a.available === true && Array.isArray(a.windows) ? a.windows.filter(record).slice(0, 32).map(w => ({
        kind: choice(w.kind, ['primary','secondary','period']),
        usedPercent: percent(w.usedPercent), remainingPercent: percent(w.remainingPercent),
        windowDurationMins: count(w.windowDurationMins), resetsAtIso: instant(w.resetsAtIso),
      })) : [],
    })),
  };
}

function scheduleSummary(row) {
  const spec = row.schedule;
  return {
    id: typeof row.id === 'string' && /^sch_[a-z0-9]{7,10}_[a-f0-9]{6}$/.test(row.id) ? row.id : null,
    enabled: row.enabled === true,
    schedule: record(spec) ? {
      kind: choice(spec.kind, ['daily','weekdays','weekly','interval']),
      time: typeof spec.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(spec.time) ? spec.time : null,
      days: Array.isArray(spec.days) ? spec.days.filter(day => Number.isInteger(day) && day >= 0 && day <= 6).slice(0, 7) : [],
      everyMinutes: count(spec.everyMinutes),
    } : null,
    nextRunAt: instant(row.nextRunAt),
    lastRun: record(row.lastRun) ? {
      at: instant(row.lastRun.at), finishedAt: instant(row.lastRun.finishedAt),
      status: choice(row.lastRun.status, ['running','completed','failed','skipped','paused','interrupted','cancelled']),
    } : null,
  };
}

function resourceCounts(value) {
  if (!record(value)) return null;
  return {
    total: count(value.total), enabled: count(value.enabled), missing: count(value.missing),
    blocked: count(value.blocked), conflicts: count(value.conflicts),
  };
}

function projectWorkbench(value) {
  return {
    quota: quotaSummary(value?.quota),
    schedules: Array.isArray(value?.schedules) ? value.schedules.filter(record).slice(0, 100).map(scheduleSummary) : null,
    memory: record(value?.memory) ? {
      pendingCount: count(value.memory.pendingCount), approvedCount: count(value.memory.approvedCount),
    } : null,
    skills: resourceCounts(value?.skills),
    mcp: resourceCounts(value?.mcp),
  };
}

module.exports = {projectWorkbench};
