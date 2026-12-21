'use strict';
// Used by the development Electron shell only. The PowerShell launcher writes
// processCreatedAtUtc after its own PID, workspace, and health checks succeed.
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { setTimeout: sleep } = require('node:timers/promises');

const PORT = 8809;
function running(pid) {
  // Signal zero checks process existence without delivering any signal.
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function readInstance(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 65536) throw new Error('HUIXIN_INVALID_INSTANCE_FILE');
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    // Both Node and PowerShell publish this small record. A read can cross
    // the file creation or an in-progress rewrite.
    if (error.code === 'ENOENT' || error.code === 'EBUSY' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function health(signal) {
  return new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port: PORT, path: '/api/health',
      agent: false, signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) }, response => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(new Error('HUIXIN_HEALTH_REJECTED'));
        return;
      }
      let body = '';
      response.setEncoding('utf8');
      response.on('data', part => {
        body += part;
        if (body.length > 1024 * 1024) response.destroy(new Error('HUIXIN_HEALTH_TOO_LARGE'));
      });
      response.once('error', reject);
      response.once('end', () => {
        try { resolve(JSON.parse(body)); }
        catch { reject(new Error('HUIXIN_INVALID_HEALTH')); }
      });
    });
    request.once('error', reject);
  });
}

function matchesWorkspace(root, record) {
  return record?.application === 'mh-local-app' && record.port === PORT
    && Number.isInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff
    && typeof record.instanceId === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(record.instanceId)
    && typeof record.workspace === 'string' && path.isAbsolute(record.workspace)
    && path.relative(root, path.resolve(record.workspace)) === '';
}

async function verifyHost(root, record, signal, expected) {
  if (!matchesWorkspace(root, record) || !expected(record)) throw new Error('HUIXIN_INSTANCE_IDENTITY_MISMATCH');
  if (!running(record.pid)) throw new Error('HUIXIN_HOST_EXITED');
  const reply = await health(signal);
  const latest = await readInstance(path.join(root, '.mh-local-app', 'instance.json'));
  signal.throwIfAborted();
  if (reply?.ok !== true || reply.noModelCalls !== false || reply.bootId !== record.instanceId ||
      !matchesWorkspace(root, latest) || !expected(latest) || latest.instanceId !== record.instanceId || !running(record.pid)) {
    throw new Error('HUIXIN_INSTANCE_IDENTITY_MISMATCH');
  }
  return { port: PORT };
}

// In-app updates start a replacement Node process without the original
// PowerShell launcher. Pin the verified successor across the shell restart.
async function relaunchHostFlag(root) {
  const record = await readInstance(path.join(root, '.mh-local-app', 'instance.json'));
  await verifyHost(root, record, AbortSignal.timeout(3000), current => current.pid === record.pid);
  return `--pending-host=${record.pid},relaunch,${record.instanceId}`;
}

async function waitForDevelopmentHost(root, argv, signal) {
  const flags = argv.filter(value => /^--pending-host(?:=|$)/.test(value));
  if (flags.length !== 1 || argv.some(value => /^--(?:url|shot)(?:=|$)/.test(value))) {
    throw new Error('HUIXIN_INVALID_LAUNCH');
  }
  const file = path.join(root, '.mh-local-app', 'instance.json');
  const relaunch = /^--pending-host=([1-9]\d{0,9}),relaunch,([a-zA-Z0-9_-]{1,64})$/.exec(flags[0]);
  if (relaunch) {
    return verifyHost(root, await readInstance(file), signal,
      record => record.pid === Number(relaunch[1]) && record.instanceId === relaunch[2]);
  }
  const match = /^--pending-host=([1-9]\d{0,9}),(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z),([1-9]\d{0,9})$/.exec(flags[0]);
  if (!match || Number(match[1]) > 0x7fffffff || Number(match[3]) > 0x7fffffff || !Number.isFinite(Date.parse(match[2]))) {
    throw new Error('HUIXIN_INVALID_LAUNCH');
  }
  const pid = Number(match[1]), stamp = match[2], launcher = Number(match[3]);
  const expected = record => record?.pid === pid && record.processCreatedAtUtc === stamp;
  const deadline = Date.now() + 80000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (!running(pid)) throw new Error('HUIXIN_HOST_EXITED');
    const launching = running(launcher);
    const record = await readInstance(file);
    if (expected(record)) return verifyHost(root, record, signal, expected);
    if (!launching) throw new Error('HUIXIN_LAUNCHER_EXITED');
    await sleep(80, undefined, { signal });
  }
  throw new Error('HUIXIN_START_TIMEOUT');
}

module.exports = { waitForDevelopmentHost, relaunchHostFlag };
