'use strict';
// Self-contained synthetic HTTP acceptance utility; loads Relay/HTTP from this app tree.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict'), child = require('node:child_process');
const http = require('node:http'), https = require('node:https'), net = require('node:net');
const { randomUUID, createHash } = require('node:crypto');
const root = path.resolve(__dirname, '../../..');
const evidenceRoot = path.join(root, '.artifacts/library-acceptance-20261028');
const backend = root;
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) { for (let i = 0; i < 180; i++) { const result = await check(); if (result) return result; await pause(100); } throw Error('WAIT_' + label); }
function fixture(dir) {
  const home = path.join(dir, 'synthetic-home'), dataDir = path.join(dir, 'data');
  const a = path.join(home, '.codex/skills'), b = path.join(home, '.claude/skills');
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
  const md = '---\nname: shared-review\ndescription: Synthetic bundle with supporting script\n---\nRead scripts/check.cjs.\n';
  for (const [target, script] of [[path.join(a, 'shared'), 'module.exports = 1;\n'], [path.join(b, 'shared'), 'module.exports = 1;\n'], [path.join(b, 'variant'), 'module.exports = 2;\n']]) {
    write(path.join(target, 'SKILL.md'), md); write(path.join(target, 'scripts/check.cjs'), script);
  }
  write(path.join(a, 'unique/SKILL.md'), '---\nname: unique-helper\ndescription: Synthetic isolated helper\n---\nFixture only.\n');
  const escaped = path.join(dir, 'outside-registered-roots');
  write(path.join(escaped, 'SKILL.md'), '---\nname: escaped-helper\n---\nMust remain unavailable.\n');
  fs.symlinkSync(escaped, path.join(a, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const secret = 'SYNTHETIC_LIBRARY_TOKEN_28_ONLY';
  const ca = path.join(home, 'configs/codex.json'), cb = path.join(home, 'configs/claude.json');
  const shared = { url: 'https://synthetic.invalid/shared', type: 'http' };
  write(ca, JSON.stringify({ mcpServers: { common: shared, shadow: { url: 'https://synthetic.invalid/first' }, authenticated: { url: 'https://synthetic.invalid/private?token=' + secret, headers: { Authorization: 'Bearer ' + secret } } } }, null, 2));
  write(cb, JSON.stringify({ mcpServers: { common: shared, shadow: { url: 'https://synthetic.invalid/second' }, authenticated: { url: 'https://synthetic.invalid/private?token=' + secret, headers: { Authorization: 'Bearer ' + secret } } } }, null, 2));
  write(path.join(home, 'source-sentinel.txt'), 'SYNTHETIC_SOURCE_BYTES_MUST_NOT_CHANGE\n');
  const skillRoots = [{ source: 'codex', label: 'Codex fixture', dir: () => a }, { source: 'claude', label: 'Claude fixture', dir: () => b }];
  const mcpSources = [{ source: 'codex', label: 'Codex fixture', kind: 'json', file: () => ca }, { source: 'claude', label: 'Claude fixture', kind: 'json', file: () => cb }];
  const sourceFiles = [path.join(home, 'source-sentinel.txt'), ca, cb, path.join(escaped, 'SKILL.md')];
  for (const base of [path.join(a, 'shared'), path.join(b, 'shared'), path.join(b, 'variant')]) sourceFiles.push(path.join(base, 'SKILL.md'), path.join(base, 'scripts/check.cjs'));
  sourceFiles.push(path.join(a, 'unique/SKILL.md'));
  const sourceHashes = () => Object.fromEntries(sourceFiles.map(file => [file, hash(file)]));
  return { home, dataDir, a, b, ca, cb, secret, skillRoots, mcpSources, sourceFiles, sourceHashes, baseline: sourceHashes(), escapeLink: path.join(a, 'escape') };
}
async function start(f) {
  const { createRelay } = require(path.join(backend, 'app/lib/relay'));
  const { createAppServer } = require(path.join(backend, 'app/lib/http'));
  const { createMemoryVault } = require(path.join(backend, 'app/lib/model-sources'));
  const counts = { factories: 0, vaultGets: 0, scannerCalls: 0 };
  const scanner = { peek: () => [], scan: async () => { counts.scannerCalls++; return []; }, scanHarnessesAsync: async () => { counts.scannerCalls++; return []; }, subscribe: () => () => {}, status: () => ({ scanning: false }), close: async () => {} };
  const factory = () => { counts.factories++; throw Error('NO_ENGINE_IN_LIBRARY_ACCEPTANCE'); };
  const vault = createMemoryVault(); vault.get = async () => { counts.vaultGets++; throw Error('NO_CREDENTIAL_READ_IN_LIBRARY_ACCEPTANCE'); };
  const options = { dataDir: f.dataDir, noModelCalls: true, skillRoots: f.skillRoots, mcpSources: f.mcpSources, libraryHome: f.home, integrationEnv: {}, nativeHistory: { roots: { codex: [], grok: [], claude: [], kimi: [], pi: [] }, home: f.home }, engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => [], createCodex: factory, createGrok: factory, createPi: factory, modelSourceVault: vault, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false }, git: { run: async () => ({ ok: false, stderr: 'synthetic' }) } };
  const relay = createRelay(options), server = createAppServer({ relay, publicDir: f.home, port: 0, noModelCalls: true });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port; assert.ok(![8787, 8809].includes(port));
  const origin = 'http://127.0.0.1:' + port;
  const call = async (route, method = 'GET', body, requestOrigin = origin, host) => {
    const headers = { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(requestOrigin == null ? {} : { origin: requestOrigin }), ...(host ? { host } : {}) };
    // Fetch implementations may normalize Host. Raw HTTP preserves the exact
    // malicious header so a green assertion proves the server rejected it.
    const response = host ? await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: route, method, headers }, res => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, text: async () => Buffer.concat(chunks).toString('utf8') })); });
      req.once('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
    }) : await fetch(origin + route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text(); assert.ok(!text.includes(f.secret), 'Response must never leak synthetic credential');
    let json; try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, text, json };
  };
  const close = async () => { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); await relay.close(); assert.equal(counts.factories, 0); assert.equal(counts.vaultGets, 0); assert.equal(relay.jobs.size, 0); assert.equal(relay.runtimes.size, 0); const managedAdapters = relay.registry.temporaryAdapterStatus(); assert.equal(managedAdapters.remaining, 0); return { serverClosed: !server.listening, relayClosed: true, counts, jobs: relay.jobs.size, runtimes: relay.runtimes.size, managedAdapters, unobservedProcessSubtrees: 'unknown; no claim of zero' }; };
  return { relay, server, origin, call, close, counts, options };
}
function registrySnapshot(f) {
  return Object.fromEntries(['skills-imported.json', 'mcp-imported.json'].map(name => { const file = path.join(f.dataDir, name); return [name, fs.existsSync(file) ? { sha256: hash(file), mtimeMs: fs.statSync(file).mtimeMs } : null]; }));
}
function assertCatalog(catalog) {
  assert.ok(catalog.scannedAt); assert.equal(catalog.partial, true, 'Symlink escape must be flagged as partial');
  for (const kind of ['skills', 'mcp']) {
    const groups = catalog[kind].groups; assert.equal(new Set(groups.map(g => g.id)).size, groups.length); assert.equal(new Set(groups.map(g => g.name)).size, groups.length);
    for (const g of groups) for (const field of ['id', 'name', 'displayName', 'description', 'enabled', 'available', 'conflict', 'comparison', 'sources', 'fingerprint', 'reason']) assert.ok(Object.hasOwn(g, field), kind + ':' + field);
  }
  const skills = catalog.skills.groups.filter(g => g.displayName === 'shared-review');
  assert.equal(skills.length, 2); assert.ok(skills.every(g => g.conflict)); assert.deepEqual(skills.map(g => g.sources.length).sort(), [1, 2]); assert.notEqual(skills[0].fingerprint, skills[1].fingerprint);
  const escaped = catalog.skills.groups.find(g => g.sources.some(s => s.path.endsWith(path.sep + 'escape'))); assert.ok(escaped); assert.equal(escaped.available, false);
  const common = catalog.mcp.groups.filter(g => g.displayName === 'common'); assert.equal(common.length, 1); assert.equal(common[0].sources.length, 2);
  const shadow = catalog.mcp.groups.filter(g => g.displayName === 'shadow'); assert.equal(shadow.length, 2); assert.ok(shadow.every(g => g.conflict));
  const auth = catalog.mcp.groups.filter(g => g.displayName === 'authenticated'); assert.equal(auth.length, 2); assert.ok(auth.every(g => g.runtimeBlocked && g.comparison === 'unproven')); assert.notEqual(auth[0].fingerprint, auth[1].fingerprint);
  return { skills, common: common[0], escaped, shadow, auth };
}
async function exerciseHttp(f, service, checks = {}) {
  const { call } = service;
  const fresh = registrySnapshot(f), initial = await call('/api/library'); assert.equal(initial.status, 200); assert.equal(initial.json.scannedAt, null); assert.deepEqual(registrySnapshot(f), fresh); checks.getDoesNotScanOrWrite = true;
  for (const wrongOrigin of [null, 'https://foreign.invalid', 'http://127.0.0.1:1']) assert.equal((await call('/api/library/sync', 'POST', {}, wrongOrigin)).status, 403);
  assert.equal((await call('/api/library/sync', 'POST', {}, service.origin, '127.0.0.1:1')).status, 403);
  assert.equal((await call('/api/library', 'GET', undefined, null, '127.0.0.1:1')).status, 403);
  for (const body of [{ path: f.home }, { skillRoots: [] }, [], 'invalid']) assert.equal((await call('/api/library/sync', 'POST', body)).status, 400);
  assert.equal((await call('/api/library?path=synthetic')).status, 400); assert.deepEqual(registrySnapshot(f), fresh); checks.originHostAndExternalPathRejected = true;
  let sync = await call('/api/library/sync', 'POST', {}); assert.equal(sync.status, 200); const groups = assertCatalog(sync.json); checks.bundleAndMcpDedupAndUnsafeConfigIsolation = true;
  const identities = value => Object.fromEntries(['skills', 'mcp'].map(kind => [kind, value[kind].groups.map(g => [g.id, g.name, g.fingerprint, g.sources]).sort((a, b) => a[0].localeCompare(b[0]))]));
  const baseline = identities(sync.json); sync = await call('/api/library/sync', 'POST', {}); assert.equal(sync.status, 200); assert.deepEqual(identities(sync.json), baseline); checks.syncIsIdempotent = true;
  const registered = registrySnapshot(f); assert.equal((await call('/api/library')).status, 200); assert.equal((await call('/api/library')).status, 200); assert.deepEqual(registrySnapshot(f), registered); checks.registeredGetPreservesBytesAndMtime = true;
  const injected = await call('/api/library/skills/%2E%2E%2Fsource', 'PATCH', { enabled: false }); assert.equal(injected.status, 404); assert.deepEqual(registrySnapshot(f), registered); checks.encodedIdentifierCannotBecomeAPath = true;
  const skill = groups.skills.find(g => g.sources.length === 2), mcp = groups.common;
  for (const [kind, entry, legacy, field] of [['skills', skill, '/api/skills/imported', 'skills'], ['mcp', mcp, '/api/mcp', 'servers']]) {
    const route = '/api/library/' + kind + '/' + entry.id;
    assert.equal((await call(route, 'PATCH', { enabled: false }, null)).status, 403);
    assert.equal((await call(route, 'PATCH', { enabled: false, path: f.home })).status, 400);
    const off = await call(route, 'PATCH', { enabled: false }); assert.equal(off.status, 200); assert.equal(off.json[kind].groups.find(g => g.id === entry.id).enabled, false);
    assert.ok(!(await call(legacy)).json[field].some(g => g.name === entry.name));
    const unchanged = await call('/api/library/sync', 'POST', {}); assert.equal(unchanged.status, 200); assert.equal(unchanged.json[kind].groups.find(g => g.id === entry.id).enabled, false);
    assert.equal((await call(route, 'PATCH', { enabled: true })).status, 200); assert.ok((await call(legacy)).json[field].some(g => g.name === entry.name));
  }
  checks.enableDisablePersistsAndRefreshesLegacyMenus = true;
  for (const kind of ['skills', 'mcp']) assert.equal((await call('/api/library/' + kind + '/unknown', 'PATCH', { enabled: true })).status, 404);
  const unique = sync.json.skills.groups.find(g => g.displayName === 'unique-helper'); assert.ok(unique);
  const source = path.join(f.a, 'unique'), moved = path.join(f.home, 'temporarily-unregistered-unique'); fs.renameSync(source, moved);
  try {
    const missing = await call('/api/library/sync', 'POST', {}); assert.equal(missing.status, 200); const group = missing.json.skills.groups.find(g => g.id === unique.id); assert.ok(group); assert.equal(group.available, false); assert.equal(group.enabled, true); assert.ok(!(await call('/api/skills/imported')).json.skills.some(g => g.name === unique.name));
  } finally { fs.renameSync(moved, source); }
  const restored = await call('/api/library/sync', 'POST', {}); assert.equal(restored.status, 200); assert.equal(restored.json.skills.groups.find(g => g.id === unique.id).available, true); checks.missingSourceRetainsIdentityAndPreference = true;
  const mcpRoute = '/api/library/mcp/' + mcp.id; assert.equal((await call(mcpRoute, 'PATCH', { enabled: false })).status, 200);
  const moves = [f.ca, f.cb].map(file => [file, file + '.temporarily-absent']);
  for (const [from, to] of moves) fs.renameSync(from, to);
  try { const missing = await call('/api/library/sync', 'POST', {}); assert.equal(missing.status, 200); const entry = missing.json.mcp.groups.find(g => g.id === mcp.id); assert.ok(entry); assert.equal(entry.available, false); assert.equal(entry.enabled, false); assert.ok(!(await call('/api/mcp')).json.servers.some(g => g.name === mcp.name)); }
  finally { for (const [from, to] of moves) fs.renameSync(to, from); }
  const restoredMcp = await call('/api/library/sync', 'POST', {}); assert.equal(restoredMcp.status, 200); const restoredEntry = restoredMcp.json.mcp.groups.find(g => g.id === mcp.id); assert.equal(restoredEntry.available, true); assert.equal(restoredEntry.enabled, false); assert.equal((await call(mcpRoute, 'PATCH', { enabled: true })).status, 200); checks.missingMcpSourcesRetainDisabledPreference = true;
  const inspectPersisted = directory => { for (const entry of fs.readdirSync(directory, { withFileTypes: true })) { const file = path.join(directory, entry.name); if (entry.isDirectory()) inspectPersisted(file); else if (entry.isFile()) assert.ok(!fs.readFileSync(file).includes(Buffer.from(f.secret)), 'No persistent registry/state file may contain credential'); else assert.fail('Unexpected persisted link or special file'); } }; inspectPersisted(f.dataDir);
  assert.deepEqual(f.sourceHashes(), f.baseline); checks.noPlaintextCredentialPersistedAndSourceBytesUnchanged = true;
  return checks;
}
function installGuard(electronExe) {
  const counters = { blocked: {}, selfTests: {}, electronSpawns: 0, syntheticCatalogMisses: 0 }, processes = []; let expectedArgs, testing = false;
  const deny = kind => { const record = testing ? counters.selfTests : counters.blocked; record[kind] = (record[kind] || 0) + 1; throw Error('LIBRARY_GUARD_' + kind); };
  const local = host => ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(host || 'localhost').toLowerCase());
  const checkNetwork = input => { if (typeof input === 'string' || input instanceof URL) { if (!local(new URL(input).hostname)) deny('REMOTE_NETWORK'); } else if (input && !local(input.hostname || input.host)) deny('REMOTE_NETWORK'); };
  for (const mod of [http, https]) for (const name of ['request', 'get']) { const original = mod[name]; mod[name] = function(...args) { checkNetwork(args[0]); return original.apply(this, args); }; }
  const fetch = globalThis.fetch; globalThis.fetch = (input, opts) => { checkNetwork(input?.url || input); return fetch(input, opts); };
  const connect = net.Socket.prototype.connect; net.Socket.prototype.connect = function(...args) { const list = Array.isArray(args[0]) ? args[0] : args, first = list[0]; if (first && typeof first === 'object') { if (first.path || !local(first.host || first.hostname)) deny('REMOTE_NETWORK'); } else if (typeof first === 'string' && !/^\d+$/.test(first)) deny('REMOTE_NETWORK'); else if (typeof list[1] === 'string' && !local(list[1])) deny('REMOTE_NETWORK'); return connect.apply(this, args); };
  const spawn = child.spawn, allowed = electronExe && fs.realpathSync(electronExe).toLowerCase();
  child.spawn = function(command, args, options) {
    if (allowed && process.platform === 'win32' && options?.shell && expectedArgs) {
      const quoted = [electronExe, ...expectedArgs].map(v => '"' + v.replace(/"/g, '\\"') + '"').join(' ');
      if (command !== quoted || !Array.isArray(args) || args.length) return deny('OTHER_PROCESS');
      command = electronExe; args = expectedArgs.slice(); options = { ...options, shell: false, windowsHide: true };
    }
    let canonical = ''; try { canonical = fs.realpathSync(command).toLowerCase(); } catch {}
    if (!allowed || canonical !== allowed || !Array.isArray(args) || JSON.stringify(args) !== JSON.stringify(expectedArgs) || options?.shell) return deny('OTHER_PROCESS');
    counters.electronSpawns++; const proc = spawn.call(this, command, args, options); processes.push(proc); return proc;
  };
  for (const name of ['exec', 'execSync', 'execFile', 'execFileSync', 'spawnSync', 'fork']) child[name] = () => deny('OTHER_PROCESS');
  const realHome = os.homedir(), protectedRoots = ['.codex', '.grok', '.claude', '.kimi', '.pi', '.dsh', '.config', '.aws'].map(p => path.join(realHome, p).toLowerCase()).concat(path.join(root, '.mh-local-app').toLowerCase(), path.join(backend, '.artifacts/app-data').toLowerCase());
  const checkFile = file => { if (typeof file !== 'string' && !(file instanceof URL) && !Buffer.isBuffer(file)) return; const absolute = path.resolve(file instanceof URL ? require('node:url').fileURLToPath(file) : String(file)).toLowerCase(); if (protectedRoots.some(p => absolute === p || absolute.startsWith(p + path.sep))) deny('REAL_USER_DATA'); };
  for (const name of ['readFile', 'readFileSync', 'open', 'openSync', 'readdir', 'readdirSync', 'opendir', 'opendirSync', 'writeFile', 'writeFileSync', 'unlink', 'unlinkSync', 'rm', 'rmSync', 'stat', 'statSync', 'lstat', 'lstatSync', 'realpath', 'realpathSync']) { const original = fs[name]; fs[name] = Object.assign(function(...args) { checkFile(args[0]); return original.apply(this, args); }, original); if (typeof original.native === 'function') fs[name].native = function(...args) { checkFile(args[0]); return original.native.apply(this, args); }; }
  const realCatalog = path.join(process.env.CODEX_HOME || path.join(realHome, '.codex'), 'models_cache.json').toLowerCase();
  for (const name of ['readFile', 'open', 'readdir', 'opendir', 'writeFile', 'unlink', 'rm', 'stat', 'lstat', 'realpath']) { const original = fs.promises[name]; fs.promises[name] = function(...args) {
    // This unrelated public metadata probe gets a synthetic miss before any OS
    // access. All source discovery under test still reads real synthetic files.
    if (name === 'lstat' && typeof args[0] === 'string' && path.resolve(args[0]).toLowerCase() === realCatalog) { counters.syntheticCatalogMisses++; return Promise.reject(Object.assign(Error('Synthetic catalog unavailable'), { code: 'ENOENT' })); }
    checkFile(args[0]); return original.apply(this, args);
  }; }
  testing = true; assert.throws(() => child.spawn('claude.exe', ['--version']), /OTHER_PROCESS/); assert.throws(() => fs.readFileSync(path.join(realHome, '.claude/settings.json')), /REAL_USER_DATA/); assert.throws(() => https.get('https://synthetic.invalid'), /REMOTE_NETWORK/); testing = false;
  return { counters, processes, expectArgs: args => { expectedArgs = args; } };
}
module.exports = { fixture, start, exerciseHttp, assertCatalog, installGuard, evidenceRoot, hash, registrySnapshot, backend };
