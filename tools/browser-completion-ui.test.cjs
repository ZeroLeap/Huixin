'use strict';
// Render synthetic records only, with no browser, model or persisted workspace.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const MH = {
    icon: () => '', sym: () => '', tile: () => '', engineName: String, effortLabel: String,
    modeLabel: String, tokens: String, basename: String,
    model: { settings: { autoCollapse: false }, task: () => null, modelInfo: () => null, modelSource: () => null }
  };
  const context = vm.createContext({ window: { MH }, CSS: { escape: String } });
  const load = file => vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js', file), 'utf8'), context);
  load('markdown.js');
  MH.esc = MH.rich = MH.md._esc;
  load('agent-view.js');
  const ctx = { session: { id: 'synthetic', engine: 'codex' }, ui: {}, streamActive: true };
  return { MH, ctx, render: m => MH.msg.agentHtml(m, ctx) };
}

const notice = '::browser-complete{title="检测到浏览器连接不可用"}';
const other = '::browser-complete{title="确认本机浏览器仍未连接"}';
const message = text => ({ id: 'm', role: 'agent', engine: 'codex', status: 'completed', text });
const row = (text, sequence = 1) => ({ id: 'r' + sequence, sequence, type: 'text', phase: 'commentary', text });

test('merged Codex progress preserves both failure titles, surrounding prose and original copy source', () => {
  const { MH, render } = fixture();
  const original = '先核对。' + notice + '已查到。' + other + '继续核对。';
  const m = message(original);
  const html = render(m);
  assert.doesNotMatch(html, /browser-complete|已使用浏览器/);
  assert.match(html, /先核对。<\/p>\s*<p>检测到浏览器连接不可用<\/p>\s*<p>已查到。<\/p>\s*<p>确认本机浏览器仍未连接<\/p>\s*<p>继续核对。/);
  assert.equal(MH.msg.replyText(m), original);
  assert.equal(m.text, original);
});

test('ordered activity, live status and both Markdown streaming patches agree', () => {
  const { MH, ctx, render } = fixture();
  const m = { ...message(other), status: 'streaming', execution: { activity: [row(notice), row(other, 2)] } };
  const html = render(m);
  assert.doesNotMatch(html, /browser-complete/);
  assert.match(html, /检测到浏览器连接不可用[\s\S]*确认本机浏览器仍未连接/);
  assert.equal(MH.msg.liveActivityText(m), '阶段说明：确认本机浏览器仍未连接');
  const patched = [];
  MH.md.patchDom = (_, text) => patched.push(text);
  const box = { dataset: { activityPhase: 'commentary' }, hasAttribute: () => false, classList: { toggle() {} } };
  for (const record of [m, { ...m, execution: {} }]) {
    assert.equal(MH.msg.patchStreamText({ querySelector: () => box }, record, ctx), true);
  }
  assert.deepEqual(patched, ['确认本机浏览器仍未连接', '确认本机浏览器仍未连接']);
  assert.equal(m.execution.activity[1].text, other);
});

test('code, non-Codex messages and malformed directives remain literal', () => {
  const { render } = fixture();
  const code = ['`' + notice + '`', '```text', notice, '```', '~~~', notice, '~~~', '', '    ' + notice, '', other];
  for (const newline of ['\n', '\r\n']) {
    const html = render(message(code.join(newline)));
    assert.equal((html.match(/::browser-complete/g) || []).length, 4);
    assert.match(html, /<p>确认本机浏览器仍未连接<\/p>/);
  }
  for (const m of [{ ...message(notice), engine: 'pi' }, { ...message(notice), role: 'user' },
    message('::browser-complete{title="未闭合'), message('::browser-complete{title="未连接" extra="1"}')]) {
    assert.match(render(m), /::browser-complete/);
  }
});

test('adjacent notices stay separate from each other and from the following answer', () => {
  const { render } = fixture();
  const html = render(message(notice + other + '\n接下来。'));
  assert.doesNotMatch(html, /browser-complete/);
  assert.match(html, /<p>检测到浏览器连接不可用<\/p>\s*<p>确认本机浏览器仍未连接<\/p>\s*<p>接下来。<\/p>/);
});

test('coordinate browser actions have concrete labels and preserve supplied descriptions', () => {
  const { MH, render } = fixture();
  for (const [op, expected] of [['clickAt', '点击页面元素'], ['hoverAt', '悬停查看'], ['dragAt', '拖动元素']]) {
    const item = { id: 'i', type: 'mcpToolCall', tool: 'mh_browse', browserAction: { op }, status: 'completed' };
    const m = { ...message(''), execution: { items: [item], activity: [{ id: 'r', sequence: 1, type: 'tool', itemId: 'i' }] } };
    assert.ok(render(m).includes(expected), op);
    assert.ok(MH.msg.liveActivityText(m).includes(expected), op);
    item.browserAction.label = '查看详情';
    assert.ok(render(m).includes('查看详情'));
  }
});

test('Computer Use host failures stay distinguishable from managed browser actions, also when folded', () => {
  const { MH, render } = fixture();
  MH.model.settings.autoCollapse = true;
  for (const [issue, label] of [['browser_unavailable', '原生浏览器未连接'], ['desktop_unavailable', '桌面服务未连接']]) {
    const item = { id: 'native', type: 'mcpToolCall', status: 'failed', title: 'Computer Use',
      computerUse: { op: 'js', issue } };
    const m = { ...message(''), execution: { items: [item], activity: [{ id: 'r', sequence: 1, type: 'tool', itemId: item.id }] } };
    const html = render(m);
    assert.ok(html.includes('Computer Use') && html.includes(label), html);
    assert.ok(MH.msg.liveActivityText(m).includes(label));
    assert.doesNotMatch(html, /已使用浏览器|正在使用浏览器|th-open-browser/);
    const legacy = render({ ...message(''), status: 'streaming', tools: [{ ...item, kind: item.type, summary: item.title }] });
    assert.ok(legacy.includes(label));
    assert.doesNotMatch(legacy, /am-process am-fold[^"]*is-live|正在执行/);
    const unordered = render({ ...message(''), status: 'streaming', execution: { items: [item] } });
    assert.doesNotMatch(unordered, /am-process am-fold[^"]*is-live|正在执行/);
    item.status = 'inProgress';
    delete item.computerUse.issue;
    assert.match(MH.msg.liveActivityText(m), /Computer Use/);
    assert.ok(!render(m).includes(label));
  }
});

test('a late Computer Use failure reason invalidates the original activity for streaming and finished replies', () => {
  const { MH } = fixture();
  for (const status of ['streaming', 'completed']) for (const legacy of [false, true]) {
    const item = { id: 'native', type: 'mcpToolCall', status: 'failed', title: 'Computer Use', computerUse: { op: 'js' } };
    const m = { ...message(''), status, ...(legacy ? { tools: [item] } : { execution: { items: [item] } }) };
    const before = MH.msg.sig(m);
    item.computerUse.issue = 'desktop_unavailable';
    assert.notEqual(MH.msg.sig(m), before, status + (legacy ? ' legacy' : ' ordered'));
  }
});
