'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const commands = source.slice(source.indexOf('  const BASIC_COMMANDS ='), source.indexOf('  function supportsImage('));
const handlers = source.slice(source.indexOf('    let commandEpoch ='), source.indexOf('    /* / 菜单复用'));
function group() {
  const members = ['one', 'two'].map(id => ({ id, engine: 'codex' }));
  const parent = { id: 'group', project: 'sample', engine: 'codex', nativeId: 'parent-thread',
    groupLanes: { one: 'lane-one', two: 'lane-two' } };
  const lanes = new Map(members.map(member => [parent.groupLanes[member.id], {
    id: parent.groupLanes[member.id], parentSessionId: parent.id, memberId: member.id,
    _summary: true, engine: member.engine, project: parent.project
  }]));
  const st = { memberId: 'one', target: { kind: 'agent', id: 'codex' }, project: parent.project,
    files: [], refs: [], skillNames: [], mcpServerNames: [] };
  const calls = [], errors = [], dialogs = [];
  const input = { value: '' };
  const api = {
    async get(url) {
      const id = new URL(url, 'http://fixture').searchParams.get('sessionId');
      calls.push(['get', id]);
      return { sessionId: id, engine: 'codex', identity: 'connection', binding: { nativeSessionId: 'thread-' + id },
        commands: [
          { name: 'goal', kind: 'native', nativeRpc: true, supported: true, enabled: true },
          { name: 'compact', kind: 'native', supported: true, enabled: true }
        ] };
    },
    async post(url, body) {
      calls.push(['post', url, body]);
      return { command: { name: body.command, status: 'completed', text: 'goal <sample>' } };
    }
  };
  const noop = () => {};
  const env = { st, input, local: false, piSelectionEpoch: 0, el: { isConnected: true },
    MH: { api, modal: dialog => dialogs.push(dialog), toast: noop, panel: { open: id => calls.push(['panel', id]) } },
    M: { session: id => lanes.get(id), stop: async id => { calls.push(['stop', id]); return { confirmed: true }; } },
    getSession: () => parent, spaceOf: () => ({ id: 'space', members, mode: 'free' }), closeMention: noop,
    renderBar: noop, grow: noop, saveDraft: noop, setError: error => { if (error) errors.push(error); },
    enc: encodeURIComponent, esc: value => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;') };
  vm.runInNewContext(commands + handlers + 'this.parseNative=parseNativeSlash;this.runNative=runNativeSlash;this.runBasic=runBasicCommand;this.parseBasic=parseBasicCommand;', env);
  return { st, parent, lanes, calls, dialogs, errors, api, input, env, async run(raw) {
    input.value = raw;
    const basic = env.parseBasic(raw);
    return basic ? env.runBasic(basic) : env.runNative(env.parseNative(raw));
  } };
}

test('cold and hydrated group members use their own bound command directory and RPC', async () => {
  const f = group();
  f.lanes.delete('lane-one');
  await f.run('/goal');
  assert.deepEqual(f.calls[0], ['get', 'lane-one']);
  assert.equal(f.calls[1][1], '/api/sessions/lane-one/commands');
  assert.equal(f.calls[1][2].expectedBinding.nativeSessionId, 'thread-lane-one');
  assert.equal(f.calls[1][2].expectedCatalogIdentity, 'connection');
  assert.match(f.dialogs[0].body, /goal &lt;sample&gt;/);
  f.st.memberId = 'two';
  Object.assign(f.lanes.get('lane-two'), { _summary: false, nativeId: 'thread-lane-two' });
  await f.run('/compact');
  assert.deepEqual(f.calls[2], ['get', 'lane-two']);
  assert.equal(f.calls[3][1], '/api/sessions/lane-two/commands');
});

test('all recipients, missing member lanes and mismatched parent ownership never dispatch a native command', async () => {
  for (const change of [f => { f.st.groupAll = true; }, f => { f.st.mentionAll = true; },
    f => { f.st.mentionedMemberIds = ['one', 'two']; }, f => { delete f.parent.groupLanes.one; },
    f => { f.lanes.get('lane-one').parentSessionId = 'different-parent'; }]) {
    const f = group();
    change(f);
    await f.run('/goal a draft');
    assert.equal(f.input.value, '/goal a draft');
    assert.deepEqual(f.calls, []);
    assert.equal(f.errors.length, 1);
  }
});

test('switching members of the same engine or editing a goal during directory lookup retains the draft', async () => {
  for (const switchMember of [false, true]) {
    const f = group(), get = f.api.get;
    let finish;
    f.api.get = async url => {
      const row = await get(url);
      await new Promise(resolve => { finish = resolve; });
      return row;
    };
    const run = f.run('/goal initial');
    await new Promise(resolve => setImmediate(resolve));
    if (switchMember) f.st.memberId = 'two';
    else f.input.value = '/goal revised';
    finish();
    await run;
    assert.equal(f.calls.length, 1);
    assert.equal(f.input.value, switchMember ? '/goal initial' : '/goal revised');
  }
});

test('stop and changes stay on the visible group conversation when all recipients are selected', async () => {
  const f = group();
  f.st.groupAll = true;
  await f.run('/stop');
  await f.run('/diff');
  assert.deepEqual(f.calls, [['stop', 'group'], ['panel', 'group']]);
});

test('opening slash after an idle/busy change refreshes only the selected lane and shares its pending read', async () => {
  const f = group();
  const member = f.lanes.get('lane-one'), other = f.lanes.get('lane-two');
  const get = f.api.get;
  let finish, redraws = 0;
  f.env.refreshSlashMenu = () => { redraws++; };
  vm.runInContext('this.ensure=()=>ensureMenuCommandDirectory(commandSnapshot());this.option=compactOption;', f.env);
  f.api.get = async url => {
    const data = await get(url);
    await new Promise(resolve => { finish = resolve; });
    Object.assign(data.commands.find(c => c.name === 'compact'), { enabled: !member.busy, reason: member.busy ? '成员正在运行' : '' });
    return data;
  };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  other.busy = true;
  for (const busy of [false, true, false]) {
    member.busy = busy;
    f.env.ensure(); f.env.ensure();
    assert.equal(f.env.option().pending, true);
    await tick();
    finish();
    await tick();
    assert.equal(!!f.env.option().disabled, busy);
    if (busy) assert.equal(f.env.option().desc, '成员正在运行');
  }
  assert.equal(redraws, 3);
  assert.deepEqual(f.calls, Array.from({ length: 3 }, () => ['get', 'lane-one']));
});

test('named groups before the first lane only compact a legacy parent owned by the exact selected member', async () => {
  for (const owner of [null, 'two', 'one']) {
    const f = group(), space = f.env.spaceOf();
    f.env.spaceOf = () => ({ ...space, mode: 'mention' });
    delete f.parent.groupLanes;
    Object.assign(f.parent, { memberId: owner, nativeId: 'thread-group' });
    await f.run('/compact');
    if (owner === 'one') assert.equal(f.calls[1][1], '/api/sessions/group/commands');
    else { assert.deepEqual(f.calls, []); assert.equal(f.input.value, '/compact'); }
  }
});

test('native commands retain the explicit legacy owner after another member gets a lane and becomes selected', async () => {
  const f = group(), space = f.env.spaceOf();
  f.env.spaceOf = () => ({ ...space, mode: 'mention' });
  delete f.parent.groupLanes.one;
  Object.assign(f.parent, { groupParentMemberId: 'one', memberId: 'two', nativeId: 'thread-group' });
  await f.run('/compact');
  assert.equal(f.calls.at(-1)[1], '/api/sessions/group/commands');
  f.st.memberId = 'two';
  await f.run('/compact');
  assert.equal(f.calls.at(-1)[1], '/api/sessions/lane-two/commands');
});

test('directory timeout offers a read-only retry and preserves the command draft', async () => {
  const f = group(), get = f.api.get;
  f.input.value = '/compact';
  f.api.get = async (url, options) => {
    assert.ok(options.timeoutMs > 0);
    throw Object.assign(new Error('generic submission error'), { code: 'LOCAL_REQUEST_TIMEOUT' });
  };
  await vm.runInContext('loadCommandDirectory(false)', f.env);
  assert.match(vm.runInContext('compactOption().desc', f.env), /读取原生命令目录超时/);
  f.api.get = get;
  await vm.runInContext('loadCommandDirectory(true)', f.env);
  assert.equal(vm.runInContext('!!compactOption().disabled', f.env), false);
  assert.equal(f.input.value, '/compact');
  assert.deepEqual(f.calls, [['get', 'lane-one']]);
});

test('help displays the current directory reason for an unavailable command without executing it', async () => {
  const f = group(), get = f.api.get;
  f.api.get = async url => {
    const result = await get(url);
    result.commands.push({ name: 'review', kind: 'native', supported: false, enabled: false, reason: '引擎未提供审查' });
    return result;
  };
  await vm.runInContext('loadCommandDirectory(false)', f.env);
  await f.run('/help');
  assert.match(f.dialogs.at(-1).body, /\/review<\/b>　引擎未提供审查/);
  assert.equal(f.calls.length, 1);
});

test('status and its context alias distinguish an idle or unloaded selected member from the running group', async () => {
  const f = group();
  f.env.MH.engineName = String;
  f.env.M.sessionStatus = s => s.busy ? { key: 'running', label: '执行中' } : { key: 'idle', label: '空闲' };
  f.parent.busy = f.lanes.get('lane-two').busy = true;
  f.lanes.get('lane-one')._summary = false;
  await f.run('/context');
  assert.match(f.dialogs.at(-1).body, /成员状态（one）：空闲/);
  assert.match(f.dialogs.at(-1).body, /群聊状态：执行中/);
  f.lanes.delete('lane-one');
  await f.run('/status');
  assert.match(f.dialogs.at(-1).body, /成员状态（one）：尚未收到成员活动状态/);
  assert.deepEqual(f.calls, []);
});
