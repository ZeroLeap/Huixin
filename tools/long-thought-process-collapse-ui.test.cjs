'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture(options = {}) {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const MH = {
    esc,
    rich: esc,
    icon: (name, cls) => '<i class="ic' + (cls ? ' ' + cls : '') + '" data-ic="' + esc(name) + '"></i>',
    sym: () => '',
    tile: () => '',
    engineName: String,
    effortLabel: String,
    modeLabel: String,
    tokens: String,
    basename: (p) => String(p || '').split(/[\\/]/).pop() || String(p || ''),
    model: {
      settings: { autoCollapse: options.autoCollapse !== false },
      task: () => null,
      modelInfo: () => null,
      modelSource: () => null,
    },
  };
  const context = vm.createContext({ window: { MH }, CSS: { escape: String } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js/agent-view.js'), 'utf8'), context);
  return {
    MH,
    render: (m, ui = {}, extra = {}) => MH.msg.agentHtml(m, { session: { id: 's-ui', engine: m.engine || 'antigravity', project: 'D:/proj' }, ui, ...extra }),
  };
}

function makeLongThought() {
  const lines = [];
  for (let i = 1; i <= 16; i++) {
    lines.push(`Step ${i}: inspecting module_${i}.js and verifying visual contrast and layout metrics for turn verification.`);
  }
  return lines.join('\n');
}

function makeToolItems(count, runningIndex = -1) {
  const out = [];
  for (let i = 1; i <= count; i++) {
    out.push({
      id: `tool-${i}`,
      type: 'commandExecution',
      command: `echo run-tool-${i}`,
      output: `out-${i}`,
      status: i === runningIndex ? 'running' : 'completed',
    });
  }
  return out;
}

test('long thinking chain auto-collapses to the latest tail and expands cleanly on click', () => {
  const f = fixture();
  const m = {
    id: 'm1',
    role: 'agent',
    engine: 'antigravity',
    status: 'streaming',
    text: '',
    execution: { thoughts: [{ id: 'thought', text: makeLongThought() }], items: [] },
  };
  const tailHtml = f.render(m, {});
  assert.match(tailHtml, /am-thought-body is-tail/);
  assert.match(tailHtml, /已自动收起较早思考/);
  assert.match(tailHtml, /展开完整思考/);
  assert.match(tailHtml, /data-action="th-toggle" data-key="m1:thoughts:full" aria-expanded="false"/);
  assert.doesNotMatch(tailHtml, /Step 1: inspecting module_1\.js/);
  assert.match(tailHtml, /Step 16: inspecting module_16\.js/);

  const fullHtml = f.render(m, { 'm1:thoughts:full': true });
  assert.match(fullHtml, /am-thought-body is-expanded/);
  assert.match(fullHtml, /Step 1: inspecting module_1\.js/);
  assert.match(fullHtml, /Step 16: inspecting module_16\.js/);
  assert.match(fullHtml, /data-action="th-toggle" data-key="m1:thoughts:full" aria-expanded="true"/);
  assert.match(fullHtml, /只看最新部分/);
});

test('short thinking chain renders directly without tail-collapse toggle', () => {
  const f = fixture();
  const m = {
    id: 'm-short',
    role: 'agent',
    engine: 'antigravity',
    status: 'streaming',
    text: '',
    execution: { thoughts: [{ id: 'thought', text: 'Quick check on composer styles.' }], items: [] },
  };
  const html = f.render(m, {});
  assert.match(html, /Quick check on composer styles\./);
  assert.doesNotMatch(html, /am-tail-toggle/);
});

test('long tool list auto-collapses older completed items, keeps latest 5 plus active/expanded items, and expands on click', () => {
  const f = fixture();
  const m = {
    id: 'm2',
    role: 'agent',
    engine: 'antigravity',
    status: 'streaming',
    text: '',
    execution: { thoughts: [], items: makeToolItems(12, 2) },
  };
  const tailHtml = f.render(m, {});
  assert.match(tailHtml, /pr-list-wrap is-tail/);
  assert.match(tailHtml, /已自动收起较早的 6 项调用，仅显示最新 6 项/);
  assert.match(tailHtml, /展开全部 12 项/);
  assert.match(tailHtml, /data-action="th-toggle" data-key="m2:process:all" aria-expanded="false"/);
  // Older completed item 1 & 3 hidden; running item 2 + latest 5 items (8..12) visible
  assert.doesNotMatch(tailHtml, /run-tool-1\b/);
  assert.match(tailHtml, /run-tool-2\b/);
  assert.doesNotMatch(tailHtml, /run-tool-3\b/);
  assert.match(tailHtml, /run-tool-8\b/);
  assert.match(tailHtml, /run-tool-12\b/);

  const fullHtml = f.render(m, { 'm2:process:all': true });
  assert.match(fullHtml, /pr-list-wrap is-expanded/);
  assert.match(fullHtml, /run-tool-1\b/);
  assert.match(fullHtml, /run-tool-3\b/);
  assert.match(fullHtml, /run-tool-12\b/);
  assert.match(fullHtml, /data-action="th-toggle" data-key="m2:process:all" aria-expanded="true"/);
  assert.match(fullHtml, /只看最新 5 项/);
});

test('canonical Pi activity path also auto-collapses long thought blocks and long tool groups', () => {
  const f = fixture({ autoCollapse: false });
  const tools = makeToolItems(9);
  const activity = [
    { id: 'th-1', type: 'thought', text: makeLongThought(), sequence: 1 },
    ...tools.map((it, idx) => ({ id: `act-${idx + 1}`, type: 'tool', itemId: it.id, sequence: idx + 2 })),
  ];
  const m = {
    id: 'm-pi',
    role: 'agent',
    engine: 'pi',
    status: 'streaming',
    text: '',
    execution: { thoughts: [{ text: makeLongThought() }], items: tools, activity },
  };
  const collapsed = f.render(m, {});
  assert.match(collapsed, /data-key="m-pi:activity:th-1:thoughts:full" aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /Step 1: inspecting module_1\.js/);
  assert.match(collapsed, /Step 16: inspecting module_16\.js/);
  assert.match(collapsed, /data-key="m-pi:activity:act-1:process:all" aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /run-tool-1\b/);
  assert.match(collapsed, /run-tool-5\b/);
  assert.match(collapsed, /run-tool-9\b/);

  const expanded = f.render(m, {
    'm-pi:activity:th-1:thoughts:full': true,
    'm-pi:activity:act-1:process:all': true,
  });
  assert.match(expanded, /Step 1: inspecting module_1\.js/);
  assert.match(expanded, /run-tool-1\b/);
  assert.match(expanded, /run-tool-9\b/);
});
