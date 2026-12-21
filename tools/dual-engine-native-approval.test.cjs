'use strict';
// Harness-only safety regression; no native adapter, credentials or model call.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { nativeApprovalHandler, isExpectedNativeReadApproval, isArtifactReadCommand } = require('./dual-engine-approval.cjs');

test('only exact reads match the synthetic shell fixture', () => {
  assert.equal(isArtifactReadCommand('Get-Content -LiteralPath initial.txt -Raw'), true);
  assert.equal(isArtifactReadCommand('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command "Get-Content -LiteralPath initial.txt -Raw"'), true);
  assert.equal(isArtifactReadCommand('echo Get-Content -LiteralPath initial.txt -Raw'), false);
  assert.equal(isArtifactReadCommand('Get-Content -LiteralPath initial.txt -Raw; echo forged'), false);
});

test('native requests reach 彗心 unchanged and wait for its actual decision', async () => {
  const scopes = new Map(), cwd = path.resolve('synthetic-isolated-project');
  let resolveDecision, seen;
  const pending = new Promise(resolve => { resolveDecision = resolve; });
  const handler = nativeApprovalHandler(req => { seen = req; return pending; }, cwd, scopes);
  const req = { id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-test', cwd } };
  const result = handler(req);
  assert.equal(seen, req); assert.equal(result, pending);
  let settled = false; result.then(() => { settled = true; });
  await Promise.resolve(); assert.equal(settled, false);
  assert.deepEqual(scopes.get('native-test:7'), { commandRequest: true, cwdMatchesProject: true });
  resolveDecision('accept'); assert.equal(await result, 'accept');
});

test('only a bound command request in this project can authorize the exact one-time read', () => {
  const card = { protocol: 'codex', action: '执行命令', command: 'Get-Content -LiteralPath initial.txt -Raw', decisions: ['allow_once', 'reject'] };
  const scope = { commandRequest: true, cwdMatchesProject: true };
  assert.equal(isExpectedNativeReadApproval(card, scope), true);
  for (const patch of [{ protocol: 'acp' }, { action: '修改文件' }, { decisions: ['allow_session', 'reject'] },
    { command: 'echo Get-Content -LiteralPath initial.txt -Raw' }, { command: 'Get-Content -LiteralPath other.txt -Raw' },
    { command: 'Get-Content -LiteralPath initial.txt -Raw; echo forged' },
    { command: '"C:\\untrusted\\powershell.exe" -Command "Get-Content -LiteralPath initial.txt -Raw"' },
    { command: 'powershell.exe -Command "Get-Content -LiteralPath initial.txt -Raw"' },
    { command: '"C:\\$(echo injected)\\pwsh.exe" -Command "Get-Content -LiteralPath initial.txt -Raw"' }]) {
    assert.equal(isExpectedNativeReadApproval({ ...card, ...patch }, scope), false);
  }
  assert.equal(isArtifactReadCommand('"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command \'Get-Content -LiteralPath initial.txt -Raw\''), true);
  assert.equal(isArtifactReadCommand('"C:\\Users\\fixture\\.cache\\codex-runtimes\\codex-primary-runtime\\dependencies\\native\\powershell\\pwsh.exe" -NoProfile -Command \'Get-Content -LiteralPath initial.txt -Raw\''), true);
  for (const badScope of [undefined, { ...scope, cwdMatchesProject: false }, { ...scope, commandRequest: false }]) {
    assert.equal(isExpectedNativeReadApproval(card, badScope), false);
  }
});

test('missing or foreign cwd and file-change requests remain unapproved while still reaching 彗心', () => {
  const cwd = path.resolve('synthetic-isolated-project'), scopes = new Map();
  let forwarded = 0;
  const handler = nativeApprovalHandler(() => { forwarded++; return 'decline'; }, cwd, scopes);
  const requests = [{ id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-test' } },
    { id: 2, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-test', cwd: path.resolve('other-project') } },
    { id: 3, method: 'item/fileChange/requestApproval', params: { threadId: 'native-test', cwd } }];
  for (const req of requests) assert.equal(handler(req), 'decline');
  assert.equal(forwarded, 3);
  assert.equal(scopes.get('native-test:1').cwdMatchesProject, false);
  assert.equal(scopes.get('native-test:2').cwdMatchesProject, false);
  assert.equal(scopes.get('native-test:3').commandRequest, false);
});
