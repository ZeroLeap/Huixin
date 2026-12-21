'use strict';
// Offline regression: real renderer, synthetic public diagnostic records only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function fixture() {
  let task = null;
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MH = { esc, rich: esc, icon: () => '', tile: () => '', sym: () => '', engineName: String,
    effortLabel: String, modeLabel: String, tokens: String, basename: String,
    model: { settings: { autoCollapse: true }, task: () => task, modelInfo: () => null, modelSource: () => null } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/agent-view.js'), 'utf8'), { window: { MH } });
  return { MH, task: value => { task = value; }, render: (m, ui = {}) => MH.msg.agentHtml(m, { session: { id: 'owner', engine: 'codex' }, ui }) };
}
const message = extra => ({ id: 'm', role: 'agent', engine: 'codex', status: 'failed', text: 'received output', error: 'PUBLIC_FAILURE',
  execution: { thoughts: [{ text: 'received reasoning' }], items: [{ id: 'tool-1', type: 'mcpToolCall', status: 'failed', server: 'fixture', tool: 'inspect', error: { message: 'TOOL_FAILURE', code: 'E_FIXTURE', httpStatus: 502 } }] }, ...extra });
test('failed and interrupted records expose received process and reasoning while honoring explicit collapse', () => {
  for (const status of ['failed', 'interrupted']) {
    const f = fixture(), html = f.render(message({ status }));
    assert.match(html, /am-thought am-fold is-open/);
    assert.match(html, /am-process am-fold is-open/);
    assert.match(html, /pr-row is-fail is-open/);
    assert.match(html, /TOOL_FAILURE/);
    assert.match(html, /received reasoning/);
    const closed = fixture().render(message({ status }), { 'm:thoughts': false, 'm:process': false });
    assert.doesNotMatch(closed, /am-process am-fold is-open|am-thought am-fold is-open/);
  }
});
test('interrupted history preserves its own reason without a task record', () => {
  const html = fixture().render(message({ status: 'interrupted', error: 'MESSAGE_OWN_REASON' }));
  assert.match(html, /MESSAGE_OWN_REASON/);
  assert.doesNotMatch(html, /class="am-endnote"/);
});
test('diagnostics copy only explicit fields and redact credentials, never tool input or result objects', () => {
  const { MH } = fixture();
  const text = MH.msg.diagnosticText({ error: { message: 'Bearer synthetic-secret api_key=fixture-key', code: 'E_TEST' },
    input: { text: 'PRIVATE_INPUT' }, headers: { secret: 'PRIVATE_HEADER' }, result: { content: 'PRIVATE_RESULT' },
    errorInfo: { httpStatus: 502, phase: 'response_body', executionEnded: false, retries: 2, attempts: 154 } }, { sessionId: 'owner', toolId: 'call-1' });
  assert.match(text, /HTTP：502/); assert.match(text, /请求次数：154/); assert.match(text, /自动重试次数：2/);
  assert.match(text, /工具调用：call-1/); assert.match(text, /会话：owner/);
  assert.doesNotMatch(text, /synthetic-secret|fixture-key|PRIVATE_/);
});
test('message-only and late tool diagnostics change both streaming and ended signatures', () => {
  const { MH } = fixture();
  for (const status of ['streaming', 'failed', 'interrupted']) {
    const m = message({ status }), before = MH.msg.sig(m);
    m.errorInfo = { category: 'rate_limit', httpStatus: 429, attempts: 2 };
    assert.notEqual(MH.msg.sig(m), before);
    const previous = MH.msg.sig(m); m.execution.items[0].error.message = 'LATE_TOOL_REASON';
    assert.notEqual(MH.msg.sig(m), previous);
  }
});
test('executionErrorInfo preserves response_no_content abortSource across UI boundary', () => {
  const { MH } = fixture();
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/api.js'), 'utf8'), { window: { MH } });
  const info = MH.executionErrorInfo({ category: 'timeout', abortSource: 'response_no_content', phase: 'response_body', streamState: 'interrupted' });
  assert.equal(info.abortSource, 'response_no_content');
  assert.equal(info.category, 'timeout');
});
