'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { randomUUID } = require('node:crypto');
const utility = require('./helpers/library-acceptance.cjs');

test('library actual HTTP: bounded synthetic sources, dedup, security, persistence and missing sources', async t => {
  const runDir = path.join(utility.evidenceRoot, 'http-' + randomUUID()); fs.mkdirSync(runDir, { recursive: true });
  const guard = utility.installGuard(null), f = utility.fixture(runDir);
  const report = { passed: false, checks: {}, fixtureSourceHashes: f.baseline, scriptSha256: utility.hash(__filename), helperSha256: utility.hash(require.resolve('./helpers/library-acceptance.cjs')), backendRoot: utility.backend, guard: guard.counters, cleanup: {} };
  const sourceHashes = () => Object.fromEntries(['library-sources.js', 'skills-mcp.js', 'http.js', 'relay.js', 'integration-runtime.js'].map(name => [name, utility.hash(path.join(__dirname, '../lib', name))])); report.backendSourceHashes = sourceHashes();
  let service;
  t.after(async () => {
    try { if (service) report.cleanup = await service.close(); } catch (error) { report.cleanup.error = error.message; report.passed = false; }
    fs.writeFileSync(path.join(runDir, 'result.json'), JSON.stringify(report, null, 2));
    assert.ok(!report.cleanup.error); console.log('Synthetic library HTTP evidence: ' + path.join(runDir, 'result.json'));
  });
  try {
    service = await utility.start(f); report.origin = service.origin;
    await utility.exerciseHttp(f, service, report.checks);
    // Recreate Relay over the same isolated registry to test actual disk persistence.
    const skill = service.relay.listLibrary().skills.groups.find(g => g.displayName === 'unique-helper');
    assert.equal((await service.call('/api/library/skills/' + skill.id, 'PATCH', { enabled: false })).status, 200);
    await service.close(); service = await utility.start(f);
    assert.equal((await service.call('/api/library')).json.skills.groups.find(g => g.id === skill.id).enabled, false);
    assert.equal((await service.call('/api/library/sync', 'POST', {})).json.skills.groups.find(g => g.id === skill.id).enabled, false);
    report.checks.relayRecreationPreservesDisabledPreference = true;
    assert.deepEqual(f.sourceHashes(), f.baseline); assert.deepEqual(guard.counters.blocked, {}); assert.deepEqual(sourceHashes(), report.backendSourceHashes); report.checks.backendSourcesUnchangedDuringRun = true; report.passed = true;
  } catch (error) { report.error = { message: error.message, stack: error.stack }; throw error; }
});
