'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = (file) => fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8');
const esc = (s) => String(s == null ? '' : s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
function fixture() {
  const MH = { esc, icon: () => '', tile: () => '', sym: () => '', engineName: String, effortLabel: String, modeLabel: String, rich: esc, tokens: String, basename: String,
    model: { settings: {}, task: () => null, modelInfo: () => null, modelSource: () => null } };
  const env = { window: { MH }, console };
  vm.runInNewContext(read('api.js'), env);
  vm.runInNewContext(read('agent-view.js'), env);
  return { MH, env, render: (message) => MH.msg.agentHtml(message, { session: { id: 'synthetic' }, ui: {} }) };
}
test('protected API Key read failure shows fixed safe stage text and no raw diagnostics or retry prompt', () => {
  const f = fixture(); const html = f.render({ id: 'm', engine: 'pi', status: 'failed', error: 'protected_store_unavailable', errorCode: 'protected_store_unavailable',
    credentialFailure: { operation: 'unprotect', reason: 'timeout', stderr: 'SYNTHETIC_SECRET_SENTINEL' } });
  assert.match(html, /无法读取本机保存的 API Key/); assert.match(html, /超时/); assert.match(html, /未发送到模型/);
  assert.doesNotMatch(html, /SYNTHETIC_SECRET_SENTINEL|protected_store_unavailable|重试|重新添加|切换模型/);
});
test('APIError preserves backend error code and renders only whitelisted credential-stage text', async () => {
  const f = fixture(); f.env.fetch = async () => ({ ok: false, status: 503, headers: { get: () => 'application/json' }, json: async () => ({ error: 'protected_store_unavailable', credentialFailure: { operation: 'unprotect', reason: 'untrusted-secret-sentinel' } }) });
  await assert.rejects(f.MH.api.get('/synthetic'), (error) => {
    assert.equal(error.body.error, 'protected_store_unavailable');
    assert.match(error.message, /无法读取本机保存的 API Key/);
    assert.match(error.message, /未发送到模型/);
    assert.doesNotMatch(error.message, /untrusted-secret-sentinel/); return true;
  });
});
test('missing or partial snapshot states explicitly keep file coverage unknown', () => {
  const f = fixture();
  for (const baselineStatus of ['missing', 'partial', 'mismatched']) {
    const html = f.render({ id: 'm', engine: 'codex', status: 'completed', artifacts: [], artifactCapture: { basis: 'turn-workspace-snapshot', baselineStatus } });
    // 没有任何改动记录时不再向用户展示快照覆盖细节，也不能谎称“改动了 0 个文件”
    assert.doesNotMatch(html, /改动范围未确认|文件变更覆盖未确认/); assert.doesNotMatch(html, /改动了 0 个文件/); assert.doesNotMatch(html, /am-error/);
  }
  // 有执行记录时：保留变更卡片，只挂一个「可能不全」小标签，不再额外插一张橙色警示卡
  const withChanges = f.render({ id: 'm', engine: 'codex', status: 'completed', artifacts: [], artifactCapture: { basis: 'turn-workspace-snapshot', baselineStatus: 'partial' },
    execution: { items: [{ type: 'fileChange', status: 'completed', files: [{ path: 'a.txt', kind: 'modify', diff: '+x' }] }] } });
  assert.match(withChanges, /改动了 1 个文件/); assert.match(withChanges, /可能不全/); assert.doesNotMatch(withChanges, /am-error|已观测到/);
});
test('ended message render signature changes when coverage or credential stage changes', () => {
  const { MH } = fixture(); const m = { id: 'm', engine: 'codex', status: 'completed', artifactCapture: { baselineStatus: 'partial' } };
  const before = MH.msg.sig(m); m.artifactCapture.baselineStatus = 'complete'; assert.notEqual(MH.msg.sig(m), before);
  m.status = 'failed'; m.error = 'protected_store_unavailable'; m.credentialFailure = { operation: 'unprotect', reason: 'timeout' };
  const first = MH.msg.sig(m); m.credentialFailure.reason = 'process_failed'; assert.notEqual(MH.msg.sig(m), first);
});
test('complete zero-net-change snapshot overrides cumulative tool change records', () => {
  const f = fixture(); const html = f.render({ id: 'm', engine: 'codex', status: 'completed', artifacts: [],
    artifactCapture: { basis: 'turn-workspace-snapshot', baselineStatus: 'complete', ids: [], truncated: false },
    execution: { items: [{ type: 'fileChange', status: 'completed', files: [{ path: 'synthetic.txt', kind: 'modify', diff: '+temporary change' }] }] } });
  assert.doesNotMatch(html, /am-changes-title|查看变更：改动了|改动范围未确认/);
});
