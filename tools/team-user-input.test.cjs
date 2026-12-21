'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  const parent = { id: 'parent', title: 'Team task', messages: [] };
  const child = { id: 'child', parentSessionId: parent.id, messages: [] };
  const sibling = { id: 'sibling', parentSessionId: parent.id, messages: [] };
  const tasks = [
    { id: 't1', status: 'running', sessionId: child.id },
    { id: 't2', status: 'running', sessionId: sibling.id }
  ];
  const steps = tasks.map((task, i) => ({ id: 'step' + i, taskId: task.id, status: 'running', engine: i ? 'claude' : 'codex', group: 'review' }));
  const wf = { id: 'wf', sessionId: parent.id, status: 'running', currentStep: 0, steps };
  const inputs = [], approvals = [];
  const sessions = [parent, child, sibling];
  const esc = (value) => String(value == null ? '' : value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const MH = {
    actions: {}, views: {}, state: {}, esc,
    engineName: (engine) => engine,
    icon: () => '', sym: () => '',
    on: () => () => {},
    model: {
      task: (id) => tasks.find((task) => task.id === id),
      session: (id) => sessions.find((session) => session.id === id),
      pendingApprovals: (session) => approvals.filter((x) => x.session === session),
      pendingUserInputs: (session) => inputs.filter((x) => x.session === session && x.request.status === 'pending')
    }
  };
  const file = path.join(__dirname, '..', 'v05', 'js', 'view-teams.js');
  const source = fs.readFileSync(file, 'utf8');
  // Expose private renderers only inside the test VM; production exports stay unchanged.
  const anchor = '  T.refreshRun = function ()';
  assert.equal(source.split(anchor).length, 2);
  const instrumented = source.replace(anchor, `
    T.testRenderWait = function (workflow, step) {
      run = workflow;
      return { body: bodyHtml(step, workflow.steps.indexOf(step), T.kindIn(workflow, step, workflow.steps.indexOf(step)), null), state: wfStateHtml() };
    };
${anchor}`);
  vm.runInNewContext(instrumented, { window: { MH }, document: { addEventListener() {} }, console }, { filename: file });
  const input = (task = tasks[0], session = child) => {
    const entry = { session, message: { taskId: task.id }, request: { id: 'q-' + task.id, status: 'pending', isBlocking: true } };
    inputs.push(entry);
    return entry;
  };
  return { T: MH._teams, wf, steps, tasks, inputs, approvals, parent, child, sibling, input };
}

test('blocking input is an ask state with answer-specific labels', () => {
  const f = fixture();
  f.input();
  assert.equal(f.T.stepAsk(f.wf, f.steps[0]), true);
  assert.equal(f.T.kindIn(f.wf, f.steps[0], 0), 'ask');
  assert.equal(f.T.wordIn(f.wf, f.steps[0], 0), '等你回答');
  assert.equal(f.T.stepWaitDetails(f.wf, f.steps[0]).sessionId, f.child.id);
  assert.match(f.T.runPill(f.wf), /等你回答/);
  assert.doesNotMatch(f.T.runPill(f.wf), /等你审批/);
});

test('permission approval takes priority, and answering becomes visible after approval clears', () => {
  const f = fixture();
  f.input();
  f.approvals.push({ session: f.child, message: { taskId: 't1' } });
  assert.equal(f.T.stepWaitDetails(f.wf, f.steps[0]).kind, 'approval');
  assert.equal(f.T.wordIn(f.wf, f.steps[0], 0), '等你审批');
  f.approvals.length = 0;
  assert.equal(f.T.wordIn(f.wf, f.steps[0], 0), '等你回答');
});

test('answered, unrelated, nonblocking and finished-task inputs do not block a step', () => {
  const f = fixture();
  const entry = f.input();
  entry.request.status = 'answered';
  assert.equal(f.T.stepAsk(f.wf, f.steps[0]), false);
  entry.request.status = 'pending';
  entry.request.isBlocking = false;
  assert.equal(f.T.stepAsk(f.wf, f.steps[0]), false);
  entry.request.isBlocking = true;
  entry.message.taskId = 'earlier-task';
  assert.equal(f.T.stepAsk(f.wf, f.steps[0]), false);
  entry.message.taskId = 't1';
  f.tasks[0].status = 'completed';
  assert.equal(f.T.stepAsk(f.wf, f.steps[0]), false);
});

test('parallel summary distinguishes answering and approval, preserving approval priority', () => {
  const f = fixture();
  f.input();
  f.approvals.push({ session: f.sibling, message: { taskId: 't2' } });
  const group = f.T.segAt(f.wf.steps, 0);
  assert.equal(f.T.groupWaitLabel(f.wf, group), '等你审批');
  assert.match(f.T.groupNote(f.wf, group), /codex 在等你回答/);
  assert.match(f.T.groupNote(f.wf, group), /claude 在等你审批/);
  f.approvals.length = 0;
  assert.equal(f.T.groupWaitLabel(f.wf, group), '等你回答');
});

test('nonblocking pending input stays running throughout the team monitor', () => {
  const f = fixture();
  const entry = f.input();
  entry.request.isBlocking = false;
  assert.equal(f.T.stepWaitDetails(f.wf, f.steps[0]), null);
  assert.equal(f.T.kindIn(f.wf, f.steps[0], 0), 'live');
  assert.match(f.T.runPill(f.wf), /运行中/);
  const result = f.T.testRenderWait(f.wf, f.steps[0]);
  assert.doesNotMatch(result.body + result.state, /等你回答|去回答|回答问题后|等你审批/);
  entry.request.isBlocking = true;
  assert.equal(f.T.kindIn(f.wf, f.steps[0], 0), 'ask');
  assert.match(f.T.runPill(f.wf), /等你回答/);
  assert.match(f.T.testRenderWait(f.wf, f.steps[0]).body, /去回答/);
});

test('monitor links to the requesting child without permission actions or instructions', () => {
  const f = fixture();
  f.input();
  const result = f.T.testRenderWait(f.wf, f.steps[0]);
  assert.match(result.body, /href="#\/task\/child"/);
  assert.match(result.body, /去回答/);
  assert.match(result.body, /回答问题后它会接着工作/);
  assert.match(result.state, /等你回答/);
  assert.doesNotMatch(result.body + result.state, /去审批|允许或拒绝|data-decision/);
  f.inputs.length = 0;
  assert.equal(f.T.kindIn(f.wf, f.steps[0], 0), 'live');
});
