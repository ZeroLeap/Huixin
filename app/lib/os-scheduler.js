"use strict";

/*
 * Windows 系统级定时任务同步器（基于系统自带 schtasks.exe，无需管理员权限）：
 * - 按 dataDir 哈希隔离命名：\Huixin-Schedules\huixin_<hash8>_<scheduleId>，兼容旧目录并在同步时迁移。
 * - 通过轻量级 WScript 静默包装（huixin-schedule-runner.vbs）启动 node app/run-schedule.js，执行过程完全隐藏、零黑框弹窗。
 * - 生成标准 UTF-16LE 任务计划程序 XML，原生支持 daily / weekdays / weekly / interval 以及错过自动补跑（StartWhenAvailable）。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const TASK_FOLDER = "\\Huixin-Schedules";
const DAY_TAGS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function xmlEscape(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatLocalBoundary(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:00`;
}

function dataDirHash(dataDir) {
  const norm = path.resolve(String(dataDir || ".")).toLowerCase();
  return crypto.createHash("sha256").update(norm).digest("hex").slice(0, 8);
}

function safeId(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
}

function taskPrefixFor(dataDir) {
  return `${TASK_FOLDER}\\huixin_${dataDirHash(dataDir)}_`;
}

function taskNameFor(dataDir, scheduleId) {
  return `${taskPrefixFor(dataDir)}${safeId(scheduleId)}`;
}

function quoteArg(value) {
  return `"${String(value || "").replace(/"/g, '""')}"`;
}

function vbsPathFor(dataDir) {
  return path.join(path.resolve(String(dataDir)), "huixin-schedule-runner.vbs");
}

function ensureSilentLauncher(dataDir) {
  const dir = path.resolve(String(dataDir));
  fs.mkdirSync(dir, { recursive: true });
  const fp = vbsPathFor(dir);
  const vbs = [
    "' Huixin headless schedule silent launcher (auto-generated)",
    "Option Explicit",
    "Dim shell, i, cmd, arg",
    "Set shell = CreateObject(\"WScript.Shell\")",
    "cmd = \"\"",
    "For i = 0 To WScript.Arguments.Count - 1",
    "  arg = WScript.Arguments(i)",
    "  If InStr(arg, \" \") > 0 Or InStr(arg, Chr(9)) > 0 Then",
    "    arg = Chr(34) & Replace(arg, Chr(34), Chr(34) & Chr(34)) & Chr(34)",
    "  End If",
    "  If i > 0 Then cmd = cmd & \" \"",
    "  cmd = cmd & arg",
    "Next",
    "If Len(cmd) > 0 Then shell.Run cmd, 0, False",
    "",
  ].join("\r\n");
  fs.writeFileSync(fp, vbs, "utf8");
  return fp;
}

function buildTriggerXml(rec, nowMs) {
  const spec = rec.schedule || {};
  const nextMs = Date.parse(rec.nextRunAt || "");
  const baseMs = Number.isFinite(nextMs) ? nextMs : (Number.isFinite(nowMs) ? nowMs + 60_000 : Date.now() + 60_000);
  const boundary = formatLocalBoundary(baseMs);

  if (spec.kind === "interval") {
    const mins = Math.max(10, Math.min(43_200, Math.round(Number(spec.everyMinutes) || 60)));
    return [
      "    <TimeTrigger>",
      `      <StartBoundary>${boundary}</StartBoundary>`,
      "      <Enabled>true</Enabled>",
      "      <Repetition>",
      `        <Interval>PT${mins}M</Interval>`,
      "        <StopAtDurationEnd>false</StopAtDurationEnd>",
      "      </Repetition>",
      "    </TimeTrigger>",
    ].join("\r\n");
  }

  const time = String(spec.time || "09:00");
  const [h, m] = time.split(":").map((x) => Number(x) || 0);
  const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  const calBoundary = formatLocalBoundary(start.getTime());

  if (spec.kind === "daily") {
    return [
      "    <CalendarTrigger>",
      `      <StartBoundary>${calBoundary}</StartBoundary>`,
      "      <Enabled>true</Enabled>",
      "      <ScheduleByDay>",
      "        <DaysInterval>1</DaysInterval>",
      "      </ScheduleByDay>",
      "    </CalendarTrigger>",
    ].join("\r\n");
  }

  const days = spec.kind === "weekdays"
    ? [1, 2, 3, 4, 5]
    : (Array.isArray(spec.days) && spec.days.length ? spec.days : [1]);
  const dayNodes = days
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    .map((d) => `          <${DAY_TAGS[d]} />`)
    .join("\r\n");
  return [
    "    <CalendarTrigger>",
    `      <StartBoundary>${calBoundary}</StartBoundary>`,
    "      <Enabled>true</Enabled>",
    "      <ScheduleByWeek>",
    "        <WeeksInterval>1</WeeksInterval>",
    "        <DaysOfWeek>",
    dayNodes,
    "        </DaysOfWeek>",
    "      </ScheduleByWeek>",
    "    </CalendarTrigger>",
  ].join("\r\n");
}

function buildTaskXml(opts) {
  const { rec, dataDir, nodePath, runnerPath, vbsPath, piRuntimePath, nowMs } = opts;
  const triggerXml = buildTriggerXml(rec, nowMs);
  const startWhenAvailable = rec.catchUp !== false ? "true" : "false";
  const argParts = [
    "//B",
    "//Nologo",
    quoteArg(vbsPath),
    quoteArg(nodePath),
    quoteArg(runnerPath),
    "--schedule-id",
    quoteArg(rec.id),
    "--data-dir",
    quoteArg(path.resolve(dataDir)),
  ];
  if (piRuntimePath) argParts.push("--pi-runtime", quoteArg(path.resolve(piRuntimePath)));
  const workDir = path.dirname(runnerPath);
  const desc = `彗心定时任务：${rec.name || rec.id}（无头自动执行，关闭应用后仍可按时唤醒）`;

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${xmlEscape(desc)}</Description>`,
    "    <Author>Huixin</Author>",
    "  </RegistrationInfo>",
    "  <Triggers>",
    triggerXml,
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    `    <StartWhenAvailable>${startWhenAvailable}</StartWhenAvailable>`,
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    "      <Command>wscript.exe</Command>",
    `      <Arguments>${xmlEscape(argParts.join(" "))}</Arguments>`,
    `      <WorkingDirectory>${xmlEscape(workDir)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

function parseCsvTasks(stdout, prefix) {
  const out = [];
  const prefixLower = prefix.toLowerCase();
  const lines = String(stdout || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cols = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === '"') {
        if (inQuotes && trimmed[i + 1] === '"') { cur += '"'; i += 1; }
        else inQuotes = !inQuotes;
      } else if (ch === "," && !inQuotes) {
        cols.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    cols.push(cur);
    if (inQuotes) continue;
    const name = String(cols[0] || "");
    if (!name.toLowerCase().startsWith(prefixLower)) continue;
    out.push({
      taskName: name,
      scheduleId: name.slice(prefix.length),
      nextRunTime: String(cols[1] || "").trim(),
      status: String(cols[2] || "").trim(),
    });
  }
  return out;
}

function createOsScheduler(options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  const dataDir = path.resolve(String(opts.dataDir || "."));
  const nodePath = opts.nodePath || process.execPath;
  const runnerPath = opts.runnerPath || path.resolve(__dirname, "..", "run-schedule.js");
  const piRuntimePath = opts.piRuntimePath || null;
  const exec = typeof opts.exec === "function"
    ? opts.exec
    : (file, args) => execFileSync(file, args, { encoding: "utf8", windowsHide: true, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  const supported = platform === "win32";
  const prefix = taskPrefixFor(dataDir);
  const legacyPrefix = `\\MH-Schedules\\mh_${dataDirHash(dataDir)}_`;

  function listRegistered() {
    if (!supported) return [];
    try {
      const stdout = exec("schtasks.exe", ["/Query", "/FO", "CSV", "/NH"]);
      // Only exact task names are ours. Never sanitize a foreign name into
      // another task's name before deleting it.
      return [...parseCsvTasks(stdout, prefix), ...parseCsvTasks(stdout, legacyPrefix)]
        .filter(({ scheduleId }) => scheduleId && safeId(scheduleId) === scheduleId);
    } catch (err) {
      throw new Error("无法查询 Windows 任务计划程序，请检查服务和权限", { cause: err });
    }
  }

  function removeTask(tn) {
    try {
      exec("schtasks.exe", ["/Delete", "/TN", tn, "/F"]);
      return { ok: true, taskName: tn };
    } catch (err) {
      // A timeout can occur after deletion. Verify the result instead of
      // guessing from localized stderr and rolling back the last valid task.
      const error = String(err?.stderr || err?.message || "").trim() || "删除系统定时任务失败";
      try {
        if (!listRegistered().some((item) => item.taskName.toLowerCase() === tn.toLowerCase())) {
          return { ok: true, taskName: tn, missing: true };
        }
      } catch (queryError) {
        return { ok: false, taskName: tn, unknown: true, error: `${error}。${queryError.message}` };
      }
      return { ok: false, taskName: tn, error };
    }
  }

  function register(rec, existing) {
    const tn = taskNameFor(dataDir, rec.id);
    const legacyName = (legacyPrefix + rec.id).toLowerCase();
    const legacy = existing.find((item) => item.taskName.toLowerCase() === legacyName);
    const isCurrent = (item) => item.taskName.toLowerCase() === tn.toLowerCase();
    const wasRegistered = existing.some(isCurrent);
    function rollbackReplacement(error) {
      const rollback = removeTask(tn);
      error += rollback.ok ? "。已回退至旧版任务" : `。新任务回退失败，可能重复运行（${rollback.error}）`;
      return { ok: false, taskName: tn, error };
    }
    const tmpXml = path.join(os.tmpdir(), `huixin-sch-${crypto.randomUUID()}.xml`);
    let written = false;
    try {
      const vbsPath = ensureSilentLauncher(dataDir);
      const xml = buildTaskXml({ rec, dataDir, nodePath, runnerPath, vbsPath, piRuntimePath });
      fs.writeFileSync(tmpXml, Buffer.from("\uFEFF" + xml, "utf16le"), { flag: "wx" });
      written = true;
      exec("schtasks.exe", ["/Create", "/TN", tn, "/XML", tmpXml, "/F"]);
    } catch (err) {
      let error = String(err?.stderr || err?.message || "").trim() || "注册系统定时任务失败";
      // schtasks may time out after applying /Create. Never remove the only
      // known task, or one that was already present before this operation.
      if (written && legacy && !wasRegistered) {
        try {
          const after = listRegistered();
          if (after.some(isCurrent) && after.some((item) => item.taskName.toLowerCase() === legacyName)) {
            return rollbackReplacement(error);
          }
        } catch (queryError) {
          error += `。${queryError.message}，请重新同步`;
        }
      }
      return { ok: false, taskName: tn, error };
    } finally {
      if (written) {
        try { fs.unlinkSync(tmpXml); }
        catch (err) { if (err.code !== "ENOENT") process.emitWarning(`临时任务文件清理失败（${err.code}）`); }
      }
    }
    // Keep the old runner and task usable on registration failure. Roll back
    // only a newly created replacement if the old task could not be retired.
    if (legacy) {
      const retired = removeTask(legacy.taskName);
      if (!retired.ok) {
        let error = `旧版系统任务清理失败（${retired.error}）`;
        if (retired.unknown) {
          error += "。旧任务状态未知，保留新任务，请重新同步";
        } else if (!wasRegistered) {
          return rollbackReplacement(error);
        } else {
          error += "。新旧任务同时存在，可能重复运行";
        }
        return { ok: false, taskName: tn, error };
      }
    }
    return { ok: true, taskName: tn };
  }

  function removeTasks(items) {
    const removed = [];
    const errors = [];
    for (const item of items) {
      const result = removeTask(item.taskName);
      if (result.ok) removed.push(item.scheduleId);
      else errors.push(`${item.scheduleId}: ${result.error}`);
    }
    return { ok: errors.length === 0, removedCount: removed.length, removed, errors };
  }

  function syncOne(rec) {
    if (!supported) return { ok: false, unsupported: true };
    if (!rec || !rec.id || safeId(rec.id) !== rec.id) return { ok: false, error: "无效定时任务" };
    let existing;
    try { existing = listRegistered(); }
    catch (err) { return { ok: false, error: err.message }; }
    if (rec.enabled) return register(rec, existing);
    const matches = existing.filter((item) => item.scheduleId.toLowerCase() === rec.id.toLowerCase());
    const result = removeTasks(matches);
    return { ok: result.ok, taskName: taskNameFor(dataDir, rec.id), missing: matches.length === 0, error: result.errors.join("。") };
  }

  function removeOne(scheduleId) {
    return syncOne({ id: scheduleId, enabled: false });
  }

  function syncAll(schedulesList) {
    if (!supported) return { ok: false, unsupported: true, registered: [], removed: [], errors: ["当前系统暂不支持 Windows 任务计划程序同步"] };
    const failed = (error) => ({ ok: false, synced: 0, registered: [], removedCount: 0, removed: [], errors: [error] });
    if (!Array.isArray(schedulesList)) return failed("无效定时任务列表");
    const wanted = new Map();
    for (const rec of schedulesList) {
      if (!rec || !rec.id || safeId(rec.id) !== rec.id || wanted.has(rec.id.toLowerCase())) return failed("定时任务标识无效或重复");
      wanted.set(rec.id.toLowerCase(), rec);
    }
    let existing;
    try { existing = listRegistered(); }
    catch (err) { return failed(err.message); }
    const registered = [];
    const errors = [];
    for (const rec of wanted.values()) {
      if (!rec.enabled) continue;
      const r = register(rec, existing);
      if (r.ok) registered.push(rec.id);
      else errors.push(`${rec.name || rec.id}: ${r.error}`);
    }
    const stale = removeTasks(existing.filter((item) => !wanted.get(item.scheduleId.toLowerCase())?.enabled));
    errors.push(...stale.errors);
    return {
      ok: errors.length === 0,
      synced: registered.length,
      registered,
      removedCount: stale.removedCount,
      removed: stale.removed,
      errors,
      syncedAt: new Date().toISOString(),
    };
  }

  function uninstallAll() {
    if (!supported) return { ok: true, removedCount: 0, removed: [], errors: [] };
    try { return removeTasks(listRegistered()); }
    catch (err) { return { ok: false, removedCount: 0, removed: [], errors: [err.message] }; }
  }

  return {
    supported,
    platform,
    prefix,
    listRegistered,
    syncOne,
    removeOne,
    syncAll,
    uninstallAll,
  };
}

module.exports = {
  TASK_FOLDER,
  dataDirHash,
  taskPrefixFor,
  taskNameFor,
  vbsPathFor,
  ensureSilentLauncher,
  buildTriggerXml,
  buildTaskXml,
  parseCsvTasks,
  createOsScheduler,
};
