"use strict";

// Desktop releases install the protocol alongside publicDir. The development
// tree and isolated tests can use the source-relative default.
async function readRemoteWorkbench(relay, projectWorkbench = require("../../remote/lib/workbench.cjs").projectWorkbench) {
  // Sections fail independently. null means unavailable, including an unreadable
  // registry. Never convert a read error to zero or forward a local error string.
  const [memory, library] = await Promise.allSettled([
    Promise.resolve().then(() => relay.agentMemory?.summary?.()),
    Promise.resolve().then(() => relay.librarySummary?.()),
  ]);
  // getAccountQuota may contact providers. listSchedules can reconcile and
  // persist state. A remote read should do neither.
  const schedules = relay.store?.state?.schedules;
  return projectWorkbench({
    quota: relay._quotaCache?.data,
    schedules: schedules && typeof schedules === "object" ? Object.values(schedules) : null,
    memory: memory.value,
    skills: library.value?.skills,
    mcp: library.value?.mcp,
  });
}

module.exports = { readRemoteWorkbench };
