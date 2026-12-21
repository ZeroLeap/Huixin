'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function render(reason, held = null, others = []) {
  const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-thread.js'), 'utf8');
  const start = source.indexOf('  function statusHtml(');
  const helper = source.indexOf('  function queueWaitText(');
  const end = source.indexOf('  /* ================= 挂载与刷新', start);
  assert.ok(start > 0 && end > start);
  const row = { id: 'queued-fixture', sessionId: 'fixture', status: 'queued', queueReason: reason };
  const context = { M: { sessionStatus: () => ({ key: 'queued' }), workflowProgress: () => null, lastAgent: () => null,
    sessionTasks: () => [row], queuedTasks: () => [...others, row], activeTask: () => null, unconfirmedBlock: () => held },
    MH: { sym: () => '' }, esc: value => String(value).replace(/[&<>"']/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x])),
    firstUserInput: () => null, firstInteraction: () => null, firstApproval: () => null, ctx: null, replyQuestionFor: () => null };
  vm.runInNewContext((helper > 0 ? source.slice(helper, start) : '') + source.slice(start, end) + '\nglobalThis.rendered=statusHtml({id:"fixture"});', context);
  return context.rendered;
}
test('ordinary backend capacity waiting has no conversation banner', () => {
  const html = render({ code: 'global-limit', limit: 3 });
  assert.equal(html, '');
});
test('engine, source, account and session constraints stay distinct', () => {
  for (const reason of [{ code: 'engine-limit', limit: 2 }, { code: 'source-limit', limit: 1 }, { code: 'account-limit', limit: 1 }, { code: 'session-busy' }]) assert.equal(render(reason), '');
});
test('missing queue metadata says waiting for scheduling without guessing a cause', () => {
  const html = render(null); assert.equal(html, '');
  const crossEngine = render(null, null, [{ id: 'other', sessionId: 'other', input: { engine: 'codex' } }]);
  assert.equal(crossEngine, '');
});
test('an unconfirmed other session keeps its explicit confirmation action', () => {
  const html = render({ code: 'global-limit', unconfirmedSessionId: 'other' }, { own: false, sid: 'other', text: '上一轮结束待核对' });
  assert.match(html, /去确认/); assert.match(html, /#\/task\/other/); assert.doesNotMatch(html, /马上开始/);
});
