'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(storage = new Map(), teams = []) {
  const state = { writes: teams.slice(), workflowCalls: [], errors: [] };
  const source = { id: 'source-a', name: 'Source A', revision: 3, models: [{ id: 'enabled-model' }] };
  const model = {
    models: {}, modelSources: [source], modelSource: (id) => id === source.id ? source : null,
    loadModelSources: async () => { state.sourceLoads = (state.sourceLoads || 0) + 1; },
    capabilities: () => ({ executionModes: ['read-only', 'project'] }),
    agents: () => [{ id: 'pi', state: 'ok' }], teams: () => state.writes,
    createWorkflow: async (body) => { state.workflowCalls.push(body); return { id: 'wf', status: 'paused' }; }
  };
  const esc = (v) => String(v == null ? '' : v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const MH = { esc, model, actions: {}, state: { route: { name: 'task', params: { id: 's' } } }, icon: () => '', tile: () => '', engineName: String,
    modeLabel: String, MODE_INFO: { 'read-only': { label: 'Read only' }, project: { label: 'Project' } },
    _teams: { TASK_LABEL: 'User task:', teamSourceProblem(p) {
      for (const step of p.steps) {
        if (!model.modelSource(step.sourceConnectionId)) return 'missing source';
        if (step.sourceConnectionRevision !== source.revision) return 'stale source';
        if (!source.models.some((m) => m.id === step.model)) return 'model not enabled';
      }
      return '';
    }, cleanTeam: (p) => p, newTeamId: () => 'team-test', upsertTeam: async (p) => { state.writes.push(p); } },
    go() {}, toast() {}, emit() {}, confirmFullAccess: () => { state.confirmation = true; }
  };
  const document = { addEventListener() {}, createElement() { return { set innerHTML(html) { this.html = html; this.firstChild = { html }; } }; } };
  // Keep proposal-only stubs, but execute the actual shared member-resolution
  // helpers introduced by view-teams; this fixture has no active team space.
  const teamsSource = fs.readFileSync(path.join(__dirname, '../v05/js/view-teams.js'), 'utf8');
  const helperStart = teamsSource.indexOf('  function currentSpace('), helperEnd = teamsSource.indexOf('  function stepModeProblem(', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  vm.runInNewContext(teamsSource.slice(helperStart, helperEnd) + '\nObject.assign(MH._teams, { currentSpace, spaceMember, effectiveSpaceStep, memberOptions });', { MH, M: model, esc });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/team-run.js'), 'utf8'), { MH, document,
    localStorage: { getItem: (key) => storage.get(key) || null, setItem: (key, value) => storage.set(key, value) } });
  function card(p) { const error = { hidden: true }; const c = { dataset: { proposal: JSON.stringify(p), state: 'new' }, querySelector: () => error,
    querySelectorAll: () => [], replaceWith: (n) => { state.replacement = n; } }; return { c, error, el: { closest: () => c } }; }
  return { MH, state, card, storage };
}
function proposal(overrides = {}) { return { name: 'Synthetic team', goal: 'No model test', steps: [{ engine: 'pi', role: 'Review', model: 'enabled-model', effort: null,
  instruction: 'Read synthetic input', executionMode: 'read-only', sourceConnectionId: 'source-a', sourceConnectionRevision: 3, group: 'parallel', ...overrides }] }; }

test('proposal parsing retains explicit Pi source version, permission mode, and group', () => {
  const env = setup(); const p = env.MH.teamRun.parse(JSON.stringify(proposal()));
  assert.equal(p.steps[0].sourceConnectionId, 'source-a');
  assert.equal(p.steps[0].sourceConnectionRevision, 3);
  assert.equal(p.steps[0].executionMode, 'read-only');
  assert.equal(p.steps[0].group, 'parallel');
});
test('proposal save uses existing team settings writer and confirms actual saved ID', async () => {
  const env = setup(); const { el } = env.card(proposal());
  await env.MH.actions['tp-save'](el);
  assert.equal(env.state.writes.length, 1);
  assert.equal(env.state.writes[0].steps[0].sourceConnectionRevision, 3);
  assert.match(env.state.replacement.html, /team-test/);
  assert.equal(env.state.workflowCalls.length, 0);
});
test('stale source and disabled model are rejected before saving or submitting workflow', async () => {
  for (const patch of [{ sourceConnectionRevision: 2 }, { model: 'not-enabled' }]) {
    const env = setup(); const { el, error } = env.card(proposal(patch));
    await env.MH.actions['tp-start'](el);
    assert.equal(env.state.writes.length, 0);
    assert.equal(env.state.workflowCalls.length, 0);
    assert.equal(error.hidden, false);
  }
});
test('full mode requires explicit confirmation before any mutation', async () => {
  const env = setup(); const { el } = env.card(proposal({ executionMode: 'full' }));
  await env.MH.actions['tp-start'](el);
  assert.equal(env.state.confirmation, true);
  assert.equal(env.state.writes.length, 0);
  assert.equal(env.state.workflowCalls.length, 0);
});
test('workflow submission carries frozen role steps instead of relying on mutable team template', async () => {
  const env = setup(); const { el } = env.card(proposal());
  await env.MH.actions['tp-start'](el);
  assert.equal(env.state.workflowCalls.length, 1);
  const step = env.state.workflowCalls[0].steps[0];
  assert.equal(step.sourceConnectionId, 'source-a');
  assert.equal(step.sourceConnectionRevision, 3);
  assert.equal(step.executionMode, 'read-only');
  assert.equal(step.group, 'parallel');
  assert.match(step.text, /Read synthetic input[\s\S]*No model test/);
  assert.ok(env.state.sourceLoads >= 1);
});

test('proposal submit sends explicit same-engine member mappings using member configuration once', async () => {
  const env = setup();
  const space = { id: 'sp_test', members: ['m_first', 'm_second'].map((id, index) => ({ id, name: id, engine: 'pi', model: 'enabled-model', sourceConnectionId: 'source-a', sourceConnectionRevision: 3, executionMode: 'read-only', effort: index ? 'low' : 'high', brief: 'MEMBER_BRIEF' })) };
  env.MH.spaces = { current: () => space, byId: id => id === space.id ? space : null };
  env.MH.model.session = id => ({ id, spaceId: space.id });
  const p = proposal();
  p.steps = [
    { ...p.steps[0], memberId: 'm_first', memberSpaceId: space.id, model: 'outdated-template-model', effort: 'wrong' },
    { ...p.steps[0], memberId: 'm_second', memberSpaceId: space.id, model: 'outdated-template-model', effort: 'wrong' }
  ];
  await env.MH.actions['tp-start'](env.card(p).el);
  assert.equal(env.state.workflowCalls.length, 1);
  const steps = env.state.workflowCalls[0].steps;
  assert.deepEqual(Array.from(steps, step => step.memberId), ['m_first', 'm_second']);
  assert.deepEqual(Array.from(steps, step => step.memberSpaceId), ['sp_test', 'sp_test']);
  assert.deepEqual(Array.from(steps, step => step.effort), ['high', 'low']);
  assert.ok(steps.every(step => step.model === 'enabled-model'));
  assert.doesNotMatch(steps.map(step => step.text).join('\n'), /MEMBER_BRIEF/);
});
test('proposal blocks both foreign and ambiguous member IDs before saving or running them', async () => {
  const env = setup(), id = 'm_shared';
  const spaces = ['sp_owner', 'sp_other'].map(spaceId => ({ id: spaceId, members: [{ id, name: 'Reviewer', engine: 'pi' }] }));
  env.MH.spaces = { current: () => spaces[1], byId: () => spaces[1], list: () => spaces };
  env.MH.model.session = () => ({ spaceId: spaces[1].id });
  for (const owner of [spaces[0].id, undefined]) {
    const p = env.MH.teamRun.parse(JSON.stringify(proposal({ memberId: id, memberSpaceId: owner })));
    assert.equal(p.steps[0].memberSpaceId, owner);
    const card = env.card(p);
    await env.MH.actions['tp-start'](card.el);
    assert.match(card.error.textContent, /成员/);
  }
  assert.equal(env.state.writes.length, 0);
  assert.equal(env.state.workflowCalls.length, 0);
});
test('recent section excludes tasks currently shown in expanded project tree', () => {
  const source = fs.readFileSync(path.join(__dirname, '../v05/js/shell.js'), 'utf8');
  const start = source.indexOf('  function recentHtml('), end = source.indexOf('  function sidebarApp()', start);
  assert.ok(start >= 0 && end > start);
  const context = { MH: {}, shownInTree: new Set(['a']), sessionRow: (s) => '<row>' + s.id + '</row>' };
  vm.runInNewContext(source.slice(start, end) + '\nthis.testRecent = recentHtml;', context);
  assert.equal(context.testRecent([{ id: 'a' }], 'a'), '');
  assert.match(context.testRecent([{ id: 'a' }, { id: 'b' }], 'a'), /<row>b<\/row>/);
  assert.doesNotMatch(context.testRecent([{ id: 'a' }, { id: 'b' }], 'a'), /<row>a<\/row>/);
  context.shownInTree.clear();
  assert.match(context.testRecent([{ id: 'a' }], 'a'), /<row>a<\/row>/);
});
test('task menu wires real manual unread via M.setSessionUnread, removes dead project stub, and ignores unknown items without patchSession', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../v05/js/shell.js'), 'utf8');
  const toggleStart = source.indexOf('  function toggleUnread('), toggleEnd = source.indexOf('  MH.sessionMenu =', toggleStart);
  const menuStart = source.indexOf('  async function sessionMenu('), menuEnd = source.indexOf('  /* 全局与当前任务快捷键', menuStart);
  assert.ok(toggleStart >= 0 && toggleEnd > toggleStart && menuStart >= 0 && menuEnd > menuStart);
  const state = { patches: 0, unreadCalls: [], renders: 0, toasts: [] };
  let isUnreadNow = false;
  const M = {
    loadRuntimes: async () => [],
    projects: [{ id: 'p2', path: 'another-project' }],
    normPath: String,
    isUnread: () => isUnreadNow,
    setSessionUnread: async (id, next) => { state.unreadCalls.push([id, next]); isUnreadNow = next; return next; },
    patchSession: () => { state.patches++; },
    markSeen: () => {},
  };
  const MH = {
    icon: () => '',
    basename: String,
    renderSidebar: () => { state.renders++; },
    toast: (s) => state.toasts.push(s),
    menu: { open: (anchor, options) => { state.menu = options; } },
  };
  const context = { MH, M, esc: String, chev: () => '', location: { origin: 'http://127.0.0.1', pathname: '/' } };
  vm.runInNewContext(source.slice(toggleStart, toggleEnd) + source.slice(menuStart, menuEnd) + '\nthis.testUnread = toggleUnread;this.testSessionMenu=sessionMenu;', context);
  const session = { id: 's', project: 'project', messages: [{ id: 'm1', role: 'user', text: 'hi' }] };
  await context.testSessionMenu({ isConnected: true }, session, {});
  const unread = state.menu.items.find((i) => i.id === 'unread');
  const project = state.menu.items.find((i) => i.id === 'project');
  const share = state.menu.items.find((i) => i.id === 'share');
  const fork = state.menu.items.find((i) => i.id === 'fork');
  assert.ok(unread && !unread.disabled, 'manual unread toggle must be enabled');
  assert.equal(project, undefined, 'dead disabled project stub must be removed');
  assert.ok(share && !share.disabled && share.sub === 'share');
  assert.ok(fork && !fork.disabled && fork.sub === 'fork');

  state.menu.onSelect(unread, null);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(state.unreadCalls, [['s', true]]);
  assert.equal(state.toasts.at(-1), '已标记为未读');

  context.testUnread(session);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(state.unreadCalls, [['s', true], ['s', false]]);
  assert.equal(state.toasts.at(-1), '已标记为已读');

  // Removed/unknown menu ids must never trigger unintended patchSession calls
  state.menu.onSelect({ id: 'project' }, null);
  state.menu.onSelect({ id: 'unknown-item' }, null);
  assert.equal(state.patches, 0);
  assert.equal(state.renders, 2);
});
test('edited proposal keeps confirmed saved binding across markdown repaint and browser reload; removed template does not stay saved', async () => {
  const env = setup(); const original = env.MH.teamRun.parse(JSON.stringify(proposal()));
  const first = env.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' });
  const body = /data-proposal="([^"]*)"/.exec(first)[1].replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&amp;', '&');
  const edited = JSON.parse(body); edited.steps[0].instruction = 'User edited instruction';
  const { el } = env.card(edited);
  await env.MH.actions['tp-save'](el);
  const repainted = env.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' });
  assert.match(repainted, /data-state="saved"/);
  assert.match(repainted, /User edited instruction/);
  assert.match(repainted, /team-test/);
  const reloaded = setup(env.storage, env.state.writes);
  assert.match(reloaded.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' }), /data-state="saved"/);
  reloaded.state.writes.length = 0;
  assert.doesNotMatch(reloaded.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' }), /data-state="saved"/);
});
test('identical JSON proposals in different cards do not share edits or saved identity', async () => {
  const env = setup(); const original = env.MH.teamRun.parse(JSON.stringify(proposal()));
  const first = env.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' });
  env.MH.teamRun.proposalHtml(original, { cardKey: 'message-b:code:0' });
  const edited = JSON.parse(/data-proposal="([^"]*)"/.exec(first)[1].replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&amp;', '&'));
  edited.steps[0].instruction = 'Edited only first card';
  await env.MH.actions['tp-save'](env.card(edited).el);
  assert.match(env.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' }), /Edited only first card/);
  const second = env.MH.teamRun.proposalHtml(original, { cardKey: 'message-b:code:0' });
  assert.doesNotMatch(second, /Edited only first card|data-state="saved"/);
  assert.match(second, /Read synthetic input/);
});
test('deleting confirmed template A does not silently bind a duplicate template B', async () => {
  const env = setup(); const original = env.MH.teamRun.parse(JSON.stringify(proposal()));
  const first = env.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' });
  const p = JSON.parse(/data-proposal="([^"]*)"/.exec(first)[1].replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&amp;', '&'));
  await env.MH.actions['tp-save'](env.card(p).el);
  env.state.writes[0] = { ...env.state.writes[0], id: 'duplicate-b' };
  const repainted = env.MH.teamRun.proposalHtml(original, { cardKey: 'message-a:code:0' });
  assert.doesNotMatch(repainted, /data-state="saved"|duplicate-b/);
});
