'use strict';
// A detached, data-root-owned backend. Closing Electron never cancels a task.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');

const APPLICATION = 'mh-standalone';
const IDENTITY_PATH = '/_mh/standalone-identity';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function canonicalRoot(value) {
  const absolute = path.resolve(value);
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  return fs.realpathSync.native(absolute);
}
function isMacBundleContents(contents) {
  return path.basename(contents).toLowerCase() === 'contents' && /\.app$/i.test(path.dirname(contents));
}
function externalDataRoot(appRoot, value) {
  if (!path.isAbsolute(value)) throw new Error('MH_ABSOLUTE_DATA_ROOT_REQUIRED');
  const contents = fs.realpathSync.native(path.resolve(appRoot, '../..'));
  const macBundle = isMacBundleContents(contents);
  const packageRoot = macBundle ? path.dirname(contents) : contents;
  // APFS can be case insensitive and permits equivalent Unicode spellings.
  const key = name => macBundle ? name.normalize('NFC').toLowerCase() : name;
  const assertExternal = candidate => {
    const relative = path.relative(key(packageRoot), key(candidate));
    if (!relative || !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)) throw new Error('MH_DATA_ROOT_MUST_BE_OUTSIDE_PACKAGE');
  };
  assertExternal(path.resolve(value));
  // Resolve the closest existing ancestor before mkdir, including junctions.
  let ancestor = path.resolve(value);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error('HUIXIN_DATA_ROOT_UNAVAILABLE');
    ancestor = parent;
  }
  assertExternal(path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, path.resolve(value))));
  const dataRoot = canonicalRoot(value);
  assertExternal(dataRoot);
  return dataRoot;
}
function pipeFor(dataRoot) {
  const key = process.platform === 'win32' ? dataRoot.toLowerCase() : dataRoot;
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 40);
  if (process.platform === 'darwin') {
    // A Finder-provided TMPDIR can already consume most of sun_path's 103 bytes.
    const uid = process.getuid();
    const dir = '/private/tmp/huixin-' + uid;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(dir);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) throw new Error('HUIXIN_UNSAFE_SOCKET_DIRECTORY');
    return path.posix.join(dir, hash + '.sock');
  }
  return process.platform === 'win32' ? `\\\\.\\pipe\\mh-standalone-${hash}` : path.join(os.tmpdir(), `mh-standalone-${hash}.sock`);
}
function acquireMacLock(dataRoot) {
  // Darwin <sys/fcntl.h> O_EXLOCK is not exported by Node. Unlike a PID file,
  // the kernel releases this lease even on SIGKILL. Never unlink the lockfile.
  const O_EXLOCK = 0x20;
  const { O_RDWR, O_CREAT, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  let fd;
  try {
    fd = fs.openSync(path.join(dataRoot, 'standalone.lock'), O_RDWR | O_CREAT | O_EXLOCK | O_NONBLOCK | O_NOFOLLOW, 0o600);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1) throw new Error('HUIXIN_UNSAFE_INSTANCE_LOCK');
    return fd;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') error.code = 'EADDRINUSE';
    throw error;
  }
}
async function recoverMacSocket(pipe) {
  // Only the exclusive lease holder may reclaim a crashed process's socket.
  const before = fs.lstatSync(pipe, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isSocket() || before.uid !== process.getuid()) throw new Error('HUIXIN_UNSAFE_INSTANCE_SOCKET');
  try {
    await queryPipe(pipe, 1000);
    // Already answering even though we hold the lease. Do not replace a live peer.
    throw Object.assign(new Error('MH_INSTANCE_OCCUPIED'), { code: 'EADDRINUSE' });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    if (error.code !== 'ECONNREFUSED') throw error;
  }
  const now = fs.lstatSync(pipe, { throwIfNoEntry: false });
  if (!now) return;
  if (!now.isSocket() || now.uid !== before.uid || now.dev !== before.dev || now.ino !== before.ino) {
    throw new Error('HUIXIN_INSTANCE_SOCKET_CHANGED');
  }
  fs.unlinkSync(pipe);
}
function validIdentity(value) {
  return value && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535
    && typeof value.owner === 'string' && /^[a-f0-9]{64}$/.test(value.owner);
}
function readRecord(dataRoot) {
  try { return JSON.parse(fs.readFileSync(path.join(dataRoot, 'standalone-instance.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function queryPipe(pipe, timeoutMs) {
  return new Promise((resolve, reject) => {
    const nonce = crypto.randomBytes(24).toString('hex');
    const socket = net.createConnection(pipe);
    let buffer = '';
    const done = (error, identity) => { socket.destroy(); error ? reject(error) : resolve(identity); };
    socket.setTimeout(timeoutMs, () => done(new Error('MH_INSTANCE_TIMEOUT')));
    socket.once('error', error => done(error));
    socket.once('connect', () => socket.write(JSON.stringify({ application: APPLICATION, nonce }) + '\n'));
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 2048) return done(new Error('MH_INSTANCE_RESPONSE_TOO_LARGE'));
      if (!buffer.includes('\n')) return;
      try {
        const reply = JSON.parse(buffer.split('\n')[0]);
        if (reply.application !== APPLICATION || reply.nonce !== nonce || !validIdentity(reply)) throw new Error('MH_INSTANCE_IDENTITY_MISMATCH');
        done(null, { port: reply.port, owner: reply.owner });
      } catch (error) { done(error); }
    });
    socket.once('end', () => { if (!buffer.includes('\n')) done(new Error('MH_INSTANCE_DISCONNECTED')); });
  });
}
async function verifyIdentity(identity, timeoutMs = 3000) {
  if (!validIdentity(identity)) throw new Error('MH_INSTANCE_IDENTITY_MISMATCH');
  const response = await new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port: identity.port, path: IDENTITY_PATH,
      headers: { 'X-MH-Owner': identity.owner }, timeout: timeoutMs }, res => {
      let buffer = '';
      res.on('data', chunk => { buffer += chunk; if (buffer.length > 2048) request.destroy(new Error('MH_INSTANCE_RESPONSE_TOO_LARGE')); });
      res.once('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buffer) }); } catch (error) { reject(error); } });
      res.once('error', reject);
    });
    request.once('timeout', () => request.destroy(new Error('MH_INSTANCE_TIMEOUT')));
    request.once('error', reject);
  });
  if (response.status !== 200 || response.body.application !== APPLICATION || response.body.owner !== identity.owner || response.body.port !== identity.port) {
    throw new Error('MH_INSTANCE_IDENTITY_MISMATCH');
  }
  return identity;
}
async function existingHost(dataRoot, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  do {
    try {
      const identity = await queryPipe(pipeFor(dataRoot), Math.max(1, deadline - Date.now()));
      const saved = readRecord(dataRoot);
      if (saved?.application !== APPLICATION || saved.owner !== identity.owner || saved.port !== identity.port) throw new Error('MH_INSTANCE_RECORD_MISMATCH');
      return await verifyIdentity(identity, Math.min(3000, Math.max(1, deadline - Date.now())));
    } catch (error) { lastError = error; if (Date.now() < deadline) await sleep(100); }
  } while (Date.now() < deadline);
  throw lastError || new Error('MH_INSTANCE_UNAVAILABLE');
}

function idleShutdown(relay, close) {
  // Packaged builds expose only an explicit, idle shutdown. No file monitor,
  // source update checks or restart hooks run against the application bundle.
  const status = Object.freeze({
    bootId: crypto.randomUUID(), supported: false, canRestart: false, canRelaunchDesktop: false,
    canShutdown: true, canForceShutdown: false, available: false, restarting: false,
  });
  return {
    ...status, status: () => status, checkNow: () => status, subscribe: () => () => {},
    triggerShutdown({ force } = {}) {
      // HTTP blocks new work before sending 202. Recheck after the response
      // has flushed, in case an earlier admission finished in the meantime.
      if (force || relay.closing || relay.store?.state?.restartRecovery || relay.cliUpdateSummary?.().runningCount ||
          relay.runningTasks?.().length || Object.values(relay.store?.state?.tasks || {}).some(task =>
            ['queued', 'starting', 'running', 'stopping'].includes(task?.status))) {
        throw new Error('HUIXIN_STANDALONE_BUSY');
      }
      return close();
    },
  };
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function resolveAuthToken(options = {}) {
  if (options.requireAuthToken === false || process.env.HUIXIN_REQUIRE_API_AUTH === '0') {
    return null;
  }
  if (typeof options.authToken === 'string' && options.authToken.trim()) {
    return options.authToken.trim();
  }
  const envToken = typeof process.env.HUIXIN_API_TOKEN === 'string' ? process.env.HUIXIN_API_TOKEN.trim() : '';
  return envToken || crypto.randomBytes(32).toString('hex');
}
async function fetchHostAuth(identity, { nextPath = '/', timeoutMs = 3000 } = {}) {
  if (!validIdentity(identity)) throw new Error('MH_INSTANCE_IDENTITY_MISMATCH');
  const safeNext = typeof nextPath === 'string' && nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/';
  const route = safeNext === '/' ? IDENTITY_PATH : `${IDENTITY_PATH}?next=${encodeURIComponent(safeNext)}`;
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      hostname: '127.0.0.1',
      port: identity.port,
      path: route,
      method: 'POST',
      headers: {
        'X-MH-Owner': identity.owner,
        'X-MH-Auth-Bootstrap': '1',
        'Content-Length': '0',
      },
      timeout: timeoutMs,
    }, res => {
      let buffer = '';
      res.on('data', chunk => { buffer += chunk; if (buffer.length > 4096) request.destroy(new Error('MH_INSTANCE_RESPONSE_TOO_LARGE')); });
      res.once('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(buffer) }); } catch (error) { reject(error); } });
      res.once('error', reject);
    });
    request.once('timeout', () => request.destroy(new Error('MH_INSTANCE_TIMEOUT')));
    request.once('error', reject);
    request.end();
  });
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error('MH_INSTANCE_AUTH_BOOTSTRAP_FAILED');
  }
  return {
    authToken: typeof response.body.authToken === 'string' ? response.body.authToken : null,
    bootstrapPath: typeof response.body.bootstrapPath === 'string' ? response.body.bootstrapPath : null,
  };
}

async function createBundledService(appRoot, dataRoot, close, serviceOptions = {}) {
  const { createRelay } = require(path.join(appRoot, 'backend/app/lib/relay.js'));
  const { createAppServer } = require(path.join(appRoot, 'backend/app/lib/http.js'));
  const dataDir = path.join(dataRoot, 'data');
  const fresh = !fs.existsSync(path.join(dataDir, 'state.json')) && !fs.existsSync(path.join(dataDir, 'state.json.last-good'));
  const authToken = resolveAuthToken(serviceOptions);
  const relay = createRelay({ dataDir, usePersonalResourceDefaults: true, noModelCalls: false, deferPersistenceUntilReady: true,
    piRuntimePath: path.join(appRoot, 'runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js'),
    harnessOptions: { readLocalAuth: false },
    engineOptions: { resolverOptions: { readLoginStatus: false } },
  });
  try {
  // Do not invoke server.js: its prewarm probes login files and native CLIs.
  const server = createAppServer({ relay, publicDir: path.join(appRoot, 'v05'), port: 0, noModelCalls: false,
    ...(authToken ? { authToken } : {}),
    appUpdater: close ? idleShutdown(relay, close) : undefined });
  return { server, ...(authToken ? { authToken } : {}), activate() {
    relay.activatePersistence();
    if (fresh) relay.patchSettings({ defaultEngine: 'pi' });
  }, async close(options = {}) {
    let failure;
    if (options.discardWrites) {
      try { relay.store.discardPendingWrites(); } catch (error) { failure = error; }
    }
    const remoteClose = (async () => {
      try { await server.closeRemoteControl(); } catch (error) { failure ||= error; }
    })();
    try {
      await relay.close({ discardWrites: options.discardWrites === true,
        resumeAfterRestart: options.resumeAfterRestart === true && !options.discardWrites });
    } catch (error) { failure ||= error; }
    await remoteClose;
    if (failure) throw failure;
  } };
  } catch (error) {
    try { relay.store.discardPendingWrites(); await relay.close({ discardWrites: true }); }
    catch (cleanupError) { error.cleanupCode = cleanupError.code || 'START_CLEANUP_FAILED'; }
    throw error;
  }
}

async function startHost(options) {
  const dataRoot = options.appRoot ? externalDataRoot(options.appRoot, options.dataRoot) : canonicalRoot(options.dataRoot);
  const pipe = pipeFor(dataRoot);
  const owner = crypto.randomBytes(32).toString('hex');
  let identity, service, closed = false, closing, completeReady, macLock;
  const ready = new Promise(resolve => { completeReady = resolve; });
  const sockets = new Set();
  const lock = net.createServer(socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(22000, () => socket.destroy());
    let buffer = '';
    socket.on('error', () => {}); // Broken UI connections do not own the backend.
    socket.on('data', async chunk => {
      buffer += chunk;
      if (buffer.length > 2048) return socket.destroy();
      if (!buffer.includes('\n')) return;
      socket.removeAllListeners('data');
      let request;
      try { request = JSON.parse(buffer.split('\n')[0]); } catch { return socket.destroy(); }
      if (request.application !== APPLICATION || !/^[a-f0-9]{48}$/.test(request.nonce || '')) return socket.destroy();
      await ready;
      if (!identity || closed) return socket.destroy();
      socket.end(JSON.stringify({ application: APPLICATION, nonce: request.nonce, ...identity }) + '\n');
    });
  });
  try {
    if (process.platform === 'darwin') {
      macLock = acquireMacLock(dataRoot);
      await recoverMacSocket(pipe);
    }
    await new Promise((resolve, reject) => { lock.once('error', reject); lock.listen(pipe, resolve); });
  } catch (error) {
    if (macLock !== undefined) fs.closeSync(macLock);
    completeReady();
    if (error.code !== 'EADDRINUSE') throw error;
    // Never remove a lock or kill a PID based on an old instance file.
    return { identity: await existingHost(dataRoot, options.timeoutMs), reused: true, close: async () => {} };
  }
  const recordPath = path.join(dataRoot, 'standalone-instance.json');
  function close(closeOptions = {}) {
    if (closed) return Promise.resolve();
    if (closing) return closing;
    closing = (async () => {
      // A failed runtime cleanup retains its identity and lock for a retry.
      // Releasing the pipe here would permit a second data writer.
      await service?.close?.(closeOptions);
      closed = true; completeReady();
      if (service?.server) {
        service.server.closeAllConnections();
        if (service.server.listening) await new Promise(resolve => service.server.close(resolve));
      }
      for (const socket of sockets) socket.destroy();
      try {
        if (readRecord(dataRoot)?.owner === owner) fs.unlinkSync(recordPath);
      } finally {
        if (lock.listening) await new Promise(resolve => lock.close(resolve));
        if (macLock !== undefined) fs.closeSync(macLock);
      }
    })().catch(error => { closing = null; throw error; });
    return closing;
  }
  try {
    const resolvedAuthToken = resolveAuthToken(options);
    const serviceOpts = resolvedAuthToken ? { authToken: resolvedAuthToken } : { requireAuthToken: false };
    service = await (options.createService || createBundledService)(options.appRoot, dataRoot, close, serviceOpts);
    const activeAuthToken = service.authToken || resolvedAuthToken || null;
    const handlers = service.server.listeners('request');
    service.server.removeAllListeners('request');
    service.server.on('request', (req, res) => {
      const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${identity?.port || 1}`);
      if (reqUrl.pathname === IDENTITY_PATH) {
        const ownerOk = typeof req.headers['x-mh-owner'] === 'string' && safeEqual(req.headers['x-mh-owner'], owner);
        const hostOk = req.headers.host === `127.0.0.1:${identity?.port}`;
        const headers = {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        };
        if (req.method === 'POST') {
          const peer = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
          const noBrowserHeaders = !['origin', 'referer', 'cookie', 'sec-fetch-site'].some(h => Object.hasOwn(req.headers, h));
          const allowed = ownerOk && hostOk && peer === '127.0.0.1' && noBrowserHeaders && req.headers['x-mh-auth-bootstrap'] === '1';
          if (!allowed) {
            res.writeHead(403, headers);
            return res.end(JSON.stringify({ error: 'forbidden' }));
          }
          const nextPath = reqUrl.searchParams.get('next') || '/';
          const boot = typeof service.server.issueAuthBootstrapCode === 'function'
            ? service.server.issueAuthBootstrapCode(nextPath)
            : null;
          res.writeHead(200, headers);
          return res.end(JSON.stringify({
            ok: true,
            authToken: activeAuthToken,
            bootstrapPath: boot?.path || null,
          }));
        }
        const correct = req.method === 'GET' && ownerOk && hostOk;
        res.writeHead(correct ? 200 : 403, headers);
        return res.end(JSON.stringify(correct ? { application: APPLICATION, ...identity } : { error: 'forbidden' }));
      }
      for (const handler of handlers) handler.call(service.server, req, res);
    });
    await new Promise((resolve, reject) => { service.server.once('error', reject); service.server.listen(0, '127.0.0.1', resolve); });
    service.activate?.();
    identity = { port: service.server.address().port, owner };
    const temporary = `${recordPath}.${owner}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ application: APPLICATION, ...identity, pid: process.pid, startedAt: new Date().toISOString() }) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, recordPath);
    completeReady();
    return {
      identity,
      reused: false,
      close,
      ...(activeAuthToken ? { authToken: activeAuthToken } : {}),
      ...(typeof service.server.issueAuthBootstrapCode === 'function'
        ? { issueAuthBootstrapCode: (nextPath) => service.server.issueAuthBootstrapCode(nextPath) }
        : {}),
    };
  } catch (error) { completeReady(); await close({ discardWrites: true }); throw error; }
}

async function run() {
  const dataRoot = process.argv.find(item => item.startsWith('--data-root='))?.slice(12);
  if (!dataRoot || !path.isAbsolute(dataRoot)) throw new Error('MH_ABSOLUTE_DATA_ROOT_REQUIRED');
  const instance = await startHost({ dataRoot, appRoot: path.resolve(__dirname, '..') });
  if (process.send && process.connected) process.send(instance.identity, () => {});
  if (instance.reused) { if (process.connected) process.disconnect(); return; }
  let closing;
  const shutdown = () => {
    closing ||= instance.close({ resumeAfterRestart: true }).then(() => { process.exitCode = 0; }).catch(() => {
      closing = null; process.exitCode = 1;
      process.stderr.write('MH_RESOURCE_CLEANUP_UNCONFIRMED_RETRY_REQUIRED\n');
    });
    return closing;
  };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  if (process.platform === 'win32') {
    process.on('SIGHUP', shutdown); process.on('SIGBREAK', shutdown);
  }
  // Parent disconnect intentionally has no shutdown handler.
}
module.exports = { APPLICATION, IDENTITY_PATH, canonicalRoot, externalDataRoot, isMacBundleContents, pipeFor, validIdentity, verifyIdentity, fetchHostAuth, existingHost, startHost, createBundledService };
if (require.main === module) run().catch(error => {
  process.stderr.write(`MH_STANDALONE_START_FAILED ${error.code || error.message}\n`);
  if (process.send && process.connected) process.send({ error: 'MH_STANDALONE_START_FAILED' }, () => process.disconnect());
  process.exitCode = 1;
});
