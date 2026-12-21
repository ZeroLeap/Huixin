"use strict";

const { execFile } = require("child_process");
const INVENTORY_TIMEOUT_MS = 10000;
const INVENTORY_RETRY_MS = 2000;
const BATCH_KILL_TIMEOUT_MS = 15000;

// Deliberately excludes CommandLine, executable paths, environment and credentials.
// Direct .NET ManagementObjectSearcher avoids CimCmdlets module load (~2s faster on Windows).
const SAMPLE_SCRIPT = `$ErrorActionPreference='Stop'; $s=New-Object System.Management.ManagementObjectSearcher('SELECT ProcessId,ParentProcessId,CreationDate,KernelModeTime,UserModeTime,WorkingSetSize,Name FROM Win32_Process'); $out=New-Object System.Collections.Generic.List[object]; foreach($p in $s.Get()){ $cd=$p['CreationDate']; if($cd){ $dt=[System.Management.ManagementDateTimeConverter]::ToDateTime($cd).ToUniversalTime(); $out.Add([pscustomobject]@{ pid=[int]$p['ProcessId']; ppid=[int]$p['ParentProcessId']; creationMs=[long][math]::Floor(($dt.Ticks-621355968000000000)/10000); cpuMs=([double]$p['KernelModeTime']+[double]$p['UserModeTime'])/10000; rssBytes=[double]$p['WorkingSetSize']; name=[string]$p['Name'] }) } }; ConvertTo-Json -InputObject $out -Compress`;

function powershell(script, timeout = INVENTORY_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) return reject(new Error("process_inventory_unavailable"));
        try { resolve(stdout.trim() ? JSON.parse(stdout) : []); }
        catch (_) { reject(new Error("process_inventory_invalid")); }
      });
  });
}

async function sampleWindowsProcesses(timeoutMs) {
  const value = await powershell(SAMPLE_SCRIPT, timeoutMs);
  return Array.isArray(value) ? value : [value];
}

async function killWindowsIdentity(row) {
  if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !Number.isSafeInteger(row.creationMs)) throw new Error("invalid_process_identity");
  // Opening and retaining the process HANDLE before checking StartTime prevents
  // PID reuse between the identity check and Kill from targeting a replacement.
  const script = `$ErrorActionPreference='Stop'; $p=$null; try { $p=[System.Diagnostics.Process]::GetProcessById(${row.pid}); $h=$p.Handle; $born=[long][math]::Floor(($p.StartTime.ToUniversalTime().Ticks-621355968000000000)/10000); if ($born -ne ${row.creationMs}) { @{status='identity_changed'} | ConvertTo-Json -Compress } else { $p.Kill(); try { [void]$p.WaitForExit(1500) } catch {}; @{status='kill_requested'} | ConvertTo-Json -Compress } } catch { @{status='unavailable'} | ConvertTo-Json -Compress } finally { if ($p) { $p.Dispose() } }`;
  return powershell(script, BATCH_KILL_TIMEOUT_MS);
}

async function killWindowsIdentities(rows) {
  if (!Array.isArray(rows) || !rows.length) return [];
  const pairs = rows.map((row) => {
    if (!Number.isSafeInteger(row.pid) || row.pid <= 0 || !Number.isSafeInteger(row.creationMs)) {
      throw new Error("invalid_process_identity");
    }
    return `@(${row.pid},${row.creationMs})`;
  });
  // Batch the entire depth group in a single PowerShell process so closing an
  // agent with 5-8 children (MCP helpers, conhost, node) never triggers a
  // PowerShell startup storm under CPU load, and wait briefly on the verified
  // kernel handles so descendants finish exiting before the post-kill sample.
  const script = `$ErrorActionPreference='Stop'; $targets=@(${pairs.join(",")}); $out=New-Object System.Collections.Generic.List[object]; $wait=New-Object System.Collections.Generic.List[System.Diagnostics.Process]; try { foreach($t in $targets){ $pid0=[int]$t[0]; $exp=[long]$t[1]; $p=$null; try { $p=[System.Diagnostics.Process]::GetProcessById($pid0); $h=$p.Handle; $born=[long][math]::Floor(($p.StartTime.ToUniversalTime().Ticks-621355968000000000)/10000); if($born -ne $exp){ $out.Add([pscustomobject]@{pid=$pid0;creationMs=$exp;status='identity_changed'}); $p.Dispose(); $p=$null } else { $p.Kill(); $out.Add([pscustomobject]@{pid=$pid0;creationMs=$exp;status='kill_requested'}); $wait.Add($p); $p=$null } } catch { $out.Add([pscustomobject]@{pid=$pid0;creationMs=$exp;status='unavailable'}); if($p){ $p.Dispose() } } }; $sw=[System.Diagnostics.Stopwatch]::StartNew(); foreach($wp in $wait){ $rem=2500-[int]$sw.ElapsedMilliseconds; if($rem -gt 0){ try { [void]$wp.WaitForExit([Math]::Min(1500,$rem)) } catch {} } } } finally { foreach($wp in $wait){ try { $wp.Dispose() } catch {} } }; ConvertTo-Json -InputObject $out -Compress`;
  const value = await powershell(script, BATCH_KILL_TIMEOUT_MS);
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  return rows.map((row, idx) => {
    const res = list.find(item => item && item.pid === row.pid && item.creationMs === row.creationMs) || list[idx];
    return { pid: row.pid, creationMs: row.creationMs, status: (res && res.status) || "kill_failed" };
  });
}

const identity = row => `${row.pid}:${row.creationMs}`;
const valid = row => row && Number.isSafeInteger(row.pid) && row.pid > 0 && Number.isSafeInteger(row.creationMs);

/** Best effort observed ownership, NOT a Windows Job Object containment boundary.
 * A descendant that detaches before any inventory sees it may be missed. Only
 * recorded identities are reclaimed; shared services are never discovered by name.
 */
class OwnedProcessRegistry {
  constructor(options = {}) {
    this.supported = options.supported === undefined ? process.platform === "win32" : options.supported;
    this.sampleProcesses = options.sampleProcesses || sampleWindowsProcesses;
    this.killIdentity = options.killIdentity || killWindowsIdentity;
    this.killIdentities = options.killIdentities || (!options.killIdentity ? killWindowsIdentities : null);
    this.intervalMs = options.intervalMs || 5000;
    this.settleDelaysMs = Array.isArray(options.settleDelaysMs) ? options.settleDelaysMs : [150, 300, 600, 1000];
    this.roots = new Set();
    this.timer = null;
    this.sampling = null;
  }

  track(proc, options = {}) {
    const record = { pid: proc.pid, startedAt: options.startedAt || Date.now(), proc,
      owned: new Map(), rootIdentity: null, lastSampleAt: null, error: null, released: false, cleanup: null };
    if (!this.supported || !Number.isInteger(proc.pid) || proc.pid <= 0) {
      return { snapshot: async () => ({ supported: false, containment: "unsupported", processes: [] }),
        cleanup: async () => ({ supported: false, observedReleased: false, containment: "unsupported" }) };
    }
    this.roots.add(record);
    if (!this.timer) {
      this.timer = setInterval(() => { void this.sample().catch(() => {}); }, this.intervalMs);
      this.timer.unref();
    }
    void this.sample().catch(() => {});
    return {
      snapshot: () => this.snapshot(record),
      cleanup: () => {
        if (!record.cleanup) {
          record.cleanup = this.cleanup(record).then(result => {
            if (!result.observedReleased && !result.terminalUnobservedExit) record.cleanup = null;
            return result;
          }, err => { record.cleanup = null; throw err; });
        }
        return record.cleanup;
      },
    };
  }

  async snapshot(root) {
    // A shared inventory can predate this spawn. Take one fresh sample before
    // shutdown while the original handle can still establish PID ownership.
    const deadline = performance.now() + INVENTORY_TIMEOUT_MS;
    let failure;
    try { await this.sample(); }
    catch (err) { failure = err; }
    const remaining = Math.floor(deadline - performance.now());
    if ((failure || !root.rootIdentity) && remaining > 0 && !root.released
      && root.proc.exitCode == null && root.proc.signalCode == null) {
      await this.sample(Math.min(INVENTORY_RETRY_MS, remaining));
    } else if (failure) {
      throw failure;
    }
    return this.summary(root);
  }

  sample(timeoutMs = INVENTORY_TIMEOUT_MS) {
    if (this.sampling) return this.sampling;
    this.sampling = (async () => {
      try {
        const rows = (await this.sampleProcesses(timeoutMs)).filter(valid);
        const byPid = new Map(rows.map(row => [row.pid, row]));
        for (const root of this.roots) {
          const current = byPid.get(root.pid);
          // Never adopt a PID after the child-process handle reports an exit.
          if (!root.rootIdentity && root.proc.exitCode == null && root.proc.signalCode == null && current
            && current.creationMs >= root.startedAt - 2000 && current.creationMs <= Date.now() + 1000) {
            root.rootIdentity = identity(current);
            root.owned.set(root.rootIdentity, { ...current, depth: 0 });
          }
          const live = new Map();
          for (const old of root.owned.values()) {
            const now = byPid.get(old.pid);
            if (now && identity(now) === identity(old)) live.set(now.pid, { ...now, depth: old.depth });
          }
          let added;
          do {
            added = false;
            for (const row of rows) {
              if (live.has(row.pid)) continue;
              const parent = live.get(row.ppid);
              if (!parent || row.creationMs < parent.creationMs) continue;
              const owned = { ...row, depth: parent.depth + 1 };
              live.set(row.pid, owned);
              root.owned.set(identity(row), owned);
              added = true;
            }
          } while (added);
          for (const row of live.values()) root.owned.set(identity(row), row);
          root.live = [...live.values()];
          root.lastSampleAt = Date.now();
          root.error = null;
        }
        return rows;
      } catch (err) {
        for (const root of this.roots) root.error = "process_inventory_unavailable";
        throw err;
      }
    })().finally(() => { this.sampling = null; });
    return this.sampling;
  }

  summary(root) {
    const processes = root.live || [];
    return { supported: true, containment: "observed_best_effort", rootIdentity: root.rootIdentity,
      sampledAt: root.lastSampleAt, error: root.error, processes,
      rssBytes: processes.reduce((n, p) => n + (Number(p.rssBytes) || 0), 0),
      cpuMs: processes.reduce((n, p) => n + (Number(p.cpuMs) || 0), 0) };
  }

  async cleanup(root) {
    const attempts = [];
    const attemptedIds = new Set();
    const failedIds = new Set();
    let error = null;
    const sampleWithRetry = async () => {
      try { return await this.sample(); }
      catch (firstErr) {
        if (this.sampleProcesses !== sampleWindowsProcesses) throw firstErr;
        await new Promise(resolve => setTimeout(resolve, 250));
        return await this.sample();
      }
    };
    const killGroup = async (group) => {
      if (this.killIdentities) {
        try { return await this.killIdentities(group); }
        catch (_) {
          // Fall back to per-PID kills if batch invocation failed.
        }
      }
      return Promise.all(group.map(async (row) => {
        try { return { pid: row.pid, creationMs: row.creationMs, ...(await this.killIdentity(row)) }; }
        catch (_) { return { pid: row.pid, creationMs: row.creationMs, status: "kill_failed" }; }
      }));
    };
    const killLiveRows = async (rows) => {
      const byDepth = new Map();
      for (const row of rows) {
        const list = byDepth.get(row.depth) || [];
        list.push(row);
        byDepth.set(row.depth, list);
      }
      const depths = [...byDepth.keys()].sort((a, b) => b - a);
      let count = 0;
      for (const depth of depths) {
        const group = byDepth.get(depth);
        count += group.length;
        for (const row of group) attemptedIds.add(identity(row));
        const results = await killGroup(group);
        for (const r of results) {
          if (r && (r.status === "kill_failed" || r.status === "identity_changed")) {
            failedIds.add(`${r.pid}:${r.creationMs}`);
          }
        }
        attempts.push(...results);
      }
      return count;
    };
    try {
      await sampleWithRetry();
      let candidateCount = await killLiveRows(root.live || []);
      if (candidateCount > 0) {
        await sampleWithRetry();
        // Reclaim any newly appeared descendants spawned mid-teardown (e.g. grandchildren/conhost).
        const newlyLive = (root.live || []).filter(p => !attemptedIds.has(identity(p)) && !failedIds.has(identity(p)));
        if (newlyLive.length > 0) {
          await killLiveRows(newlyLive);
          await sampleWithRetry();
        }
        const settlingIds = new Set(
          attempts
            .filter(a => a && (a.status === "kill_requested" || a.status === "unavailable"))
            .map(a => `${a.pid}:${a.creationMs}`)
        );
        for (const delayMs of this.settleDelaysMs) {
          const liveNow = root.live || [];
          if (!liveNow.length || !liveNow.some(p => settlingIds.has(identity(p)))) break;
          if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
          await sampleWithRetry();
        }
      }
    } catch (_) { error = "process_inventory_unavailable"; }
    const remaining = (root.live || []).map(p => ({ pid: p.pid, creationMs: p.creationMs }));
    const observedReleased = Boolean(root.rootIdentity) && !error && remaining.length === 0;
    // If the root exited before the first successful inventory there is no
    // trustworthy identity from which retries could ever establish ancestry.
    // End this observer explicitly, without claiming its tree was reclaimed.
    const terminalUnobservedExit = !error && !root.rootIdentity && root.owned.size === 0
      && (root.proc.exitCode != null || root.proc.signalCode != null);
    if (observedReleased || terminalUnobservedExit) {
      this.roots.delete(root);
      if (!this.roots.size && this.timer) { clearInterval(this.timer); this.timer = null; }
      root.released = true;
    }
    return { supported: true, containment: "observed_best_effort", observedReleased, terminalUnobservedExit,
      coverageIncomplete: terminalUnobservedExit,
      rootObserved: Boolean(root.rootIdentity), remaining, attempts, error,
      limitation: "Detached descendants missed between samples are not guaranteed to be discovered." };
  }
}

const ownedProcesses = new OwnedProcessRegistry();
module.exports = { OwnedProcessRegistry, ownedProcesses, sampleWindowsProcesses, killWindowsIdentity, killWindowsIdentities };
