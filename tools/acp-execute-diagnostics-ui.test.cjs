'use strict';
// Offline production projection -> production renderer, synthetic ACP events.
// Chrome/HTTP interaction is coordinated separately by the integration tester.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { executionFromEvents } = require('../app/lib/turn-view');
function fixture() {
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MH = { esc, rich: esc, icon: () => '', tile: () => '', sym: () => '', engineName: String,
    effortLabel: String, modeLabel: String, tokens: String, basename: String,
    model: { settings: { autoCollapse: true }, task: () => null, modelInfo: () => null, modelSource: () => null } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/agent-view.js'), 'utf8'), { window: { MH } });
  return { MH, render: execution => MH.msg.agentHtml({ id: 'm', engine: 'grok', status: 'failed', text: 'PARTIAL_RECEIVED_TEXT', error: 'SYNTHETIC_ENGINE_FAILURE', execution }, { session: { id: 'owner', project: 'D:/fixture' }, ui: { 'm:process': true, 'm:it:cmd': true } }) };
}
test('ACP failed execute output survives protocol projection and the expanded command renderer', () => {
  const { render } = fixture();
  const events = [{ type: 'notification', method: 'session/update', params: { sessionId: 'native', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'cmd', kind: 'execute', title: 'Synthetic command', status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'SYNTHETIC_FAILURE_DETAIL code=E_ACP_731' } }] } } }];
  const execution = executionFromEvents('grok', events, { sessionId: 'native' }, 'acp');
  const html = render(execution);
  assert.match(html, /SYNTHETIC_FAILURE_DETAIL code=E_ACP_731/); assert.match(html, /PARTIAL_RECEIVED_TEXT/);
  assert.doesNotMatch(html, /没有输出/); assert.match(html, /pr-row is-fail is-open/);
});
test('legacy persisted execute texts remain readable without replay or data migration', () => {
  const { render } = fixture();
  const html = render({ items: [{ id: 'cmd', type: 'execute', status: 'failed', title: 'Synthetic command', output: '', texts: ['LEGACY_FAILURE first', 'code=E_LEGACY_732'] }] });
  assert.match(html, /LEGACY_FAILURE first\ncode=E_LEGACY_732/); assert.doesNotMatch(html, /没有输出/);
});
test('an actually empty command remains empty instead of inventing command text as tool output', () => {
  const { render } = fixture();
  const html = render({ items: [{ id: 'cmd', type: 'commandExecution', status: 'completed', command: 'fixture-command', output: '', detail: 'COMMAND_METADATA_ONLY' }] });
  assert.match(html, /没有输出/); assert.doesNotMatch(html, /<pre class="pr-out">COMMAND_METADATA_ONLY/);
});
