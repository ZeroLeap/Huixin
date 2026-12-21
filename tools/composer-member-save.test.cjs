'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const spacesHost = { MH: { groupAddress: require('../v05/js/group-address'), actions: {}, on() {} }, addEventListener() {} };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/spaces.js'), 'utf8'), {
  window: spacesHost, document: { addEventListener() {} },
});
function section(start, end) {
  const i = src.indexOf(start), j = src.indexOf(end, i);
  assert.ok(i >= 0 && j > i, start);
  return src.slice(i, j);
}
function fixture() {
  const space = { id: 'sp', revision: 1, members: [
    { id: 'a', engine: 'codex', name: 'A', model: 'before' },
    { id: 'b', engine: 'claude', name: 'B', model: 'other' },
  ] };
  const noop = () => {}, sent = [], writes = [], errors = [];
  const history = { id: 's', spaceId: 'sp' };
  const st = { files: [{ id: 'first', key: 'k1' }], refs: [{ id: 'r1' }], skillNames: ['skill1'], mcpServerNames: ['tool1'] };
  const ctx = {
    st, input: { value: 'original' }, el: { isConnected: true }, thread: true, opts: { sessionId: 's' },
    localDrafts: new Map(), failedSubmissions: new Map(), recoveryKey: 's', draftOwner: {},
    setError: m => errors.push(m), spaceOf: () => space, curMember: () => space.members.find(m => m.id === st.memberId),
    projectPathKey: String, getSession: () => history, imageProblem: noop, isImageAttachment: () => false,
    persistChoice: noop, rememberDraft: () => ({}), persistDraft: noop, renderBar: noop, renderAll: noop,
    grow: noop, closeMention: noop, steerable: () => false, saveDraft: noop,
    M: {
      session: () => history, normalizeExecutionMode: () => 'project', checkedExecutionMode: () => 'project',
      agents: () => [], send: async (id, body) => { sent.push(body); return {}; },
    },
    MH: { emit: noop, toast: noop },
    SP: {
      memberMentionPattern: spacesHost.MH.spaces.memberMentionPattern,
      addressPlan: spacesHost.MH.spaces.addressPlan,
      byId: () => space, member: (sp, id) => sp.members.find(m => m.id === id),
      patch: (_id, patch) => new Promise((resolve, reject) => writes.push({
        succeed() { space.members = patch.members; space.revision++; resolve(space); }, reject,
      })),
    },
  };
  vm.runInNewContext(section('    function applyMember(m)', '    function applyGroupAll(')
    + section('    let memberSaveTail = Promise.resolve()', '    /** 成员决定的设置')
    + section('    function submissionContextKey()', '    function applyRecoveryDraft(')
    + section('    async function submit(sendOptions)', '    /* ---------- 事件 ---------- */'), ctx);
  ctx.applyMember(space.members[0]);
  const save = model => { st.model = model; return ctx.persistMemberModel({ model }); };
  return { ctx, st, sent, writes, errors, space, save };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('rejected model patch cannot send on the previous model or discard the draft', async () => {
  const { ctx, sent, save, writes, errors } = fixture();
  const patch = save('chosen'), saveResult = ctx.waitMemberModelSave(), submit = ctx.submit();
  await tick();
  writes[0].reject(new Error('write failed'));
  const settled = await Promise.allSettled([patch, saveResult, submit]);
  assert.equal(sent.length, 0);
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[2].value, false);
  const original = ctx.input.value === 'original' ? ctx.st : [...ctx.failedSubmissions.values()][0].submitted;
  assert.equal(original.files[0].id, 'first');
  assert.ok(errors.some(e => e.includes('write failed')));
  assert.equal(ctx.hasPendingMemberModelSave(), false);
  const retry = save('next');
  await tick(); writes[1].succeed(); await retry;
  assert.equal(ctx.spaceOf().members[0].model, 'next');
});

test('delayed member save sends only the clicked draft and cannot clear a later draft for another member', async () => {
  const { ctx, st, sent, save, writes, space } = fixture();
  const patch = save('chosen'), submit = ctx.submit();
  await tick();
  ctx.applyMember(space.members[1]);
  ctx.input.value = 'later'; st.files = [{ id: 'second' }]; st.refs = [{ id: 'r2' }];
  st.skillNames = ['skill2']; st.mcpServerNames = ['tool2'];
  assert.equal(sent.length, 0);
  writes[0].succeed();
  await patch;
  assert.equal(await submit, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'original');
  assert.equal(sent[0].memberId, 'a');
  assert.equal(sent[0].model, 'chosen');
  assert.deepEqual([...sent[0].attachments], ['first', 'r1']);
  assert.deepEqual([...sent[0].skillNames], ['skill1']);
  assert.deepEqual([...sent[0].mcpServerNames], ['tool1']);
  assert.equal(ctx.input.value, 'later');
  assert.equal(st.memberId, 'b');
  assert.equal(st.files[0].id, 'second');
  assert.equal(st.refs[0].id, 'r2');
});

test('an explicit @B send need not wait for an unrelated save failure for A', async () => {
  const { ctx, st, sent, save, writes, errors } = fixture();
  const patch = save('unrelated');
  ctx.input.value = '@B original';
  const submit = ctx.submit();
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].memberId, 'b');
  assert.equal(sent[0].model, 'other');
  writes[0].reject(new Error('A failed'));
  await assert.rejects(patch, /A failed/);
  assert.equal(await submit, true);
  assert.equal(st.memberId, 'b');
  assert.equal(st.model, 'other');
  assert.ok(!errors.some(Boolean));
});

test('a newer group revision overriding the saved model blocks sending with an obsolete selection', async () => {
  const { ctx, sent, save, writes, space, errors } = fixture();
  const patch = save('chosen'), submit = ctx.submit();
  await tick();
  writes[0].succeed();
  space.members[0].model = 'externally-changed';
  await patch;
  assert.equal(await submit, false);
  assert.equal(sent.length, 0);
  assert.ok(errors.some(msg => msg.includes('成员设置已变更')));
  assert.equal(ctx.input.value, 'original');
});

test('a late failure cannot roll back the newer model or clear the newer draft', async () => {
  const { ctx, st, sent, save, writes } = fixture();
  const old = save('first'), submit = ctx.submit();
  ctx.input.value = 'next';
  const next = save('second');
  await tick(); writes[0].reject(new Error('old failed'));
  await assert.rejects(old, /old failed/);
  assert.equal(await submit, false);
  assert.equal(st.model, 'second');
  assert.equal(ctx.input.value, 'next');
  assert.equal(ctx.hasPendingMemberModelSave(), true);
  writes[1].succeed(); await next;
  assert.equal(await ctx.submit(), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'next');
  assert.equal(sent[0].model, 'second');
  assert.equal([...ctx.failedSubmissions.values()][0].submitted.rawText, 'original');
});

test('a model picker that settles after a draft change cannot combine the original text with later attachments', async () => {
  const { ctx, st, sent, space } = fixture();
  space.members[1].model = null;
  let complete;
  ctx.SP.pickMemberModels = () => new Promise(resolve => { complete = resolve; });
  ctx.input.value = '@B original';
  const submitted = ctx.submit();
  await tick();
  ctx.input.value = 'new draft'; st.files = [{ key: 'new', id: 'later' }];
  space.members[1].model = 'picked';
  complete({ ok: true, space });
  await submitted;
  assert.equal(sent.length, 0);
  assert.equal(ctx.input.value, 'new draft');
  assert.equal(st.files[0].id, 'later');
  const retained = [...ctx.failedSubmissions.values()][0].submitted;
  assert.equal(retained.rawText, '@B original');
  assert.equal(retained.files[0].id, 'first');
});

test('a one-off group @B does not consume the current selection or depend on an unrelated Codex model', async () => {
  const { ctx, st, sent, save, writes, space, errors } = fixture();
  space.mode = 'mention';
  const pending = save('unrelated');
  ctx.MH.msg = { lastCodexModelRefusal: () => ({ model: 'unrelated', key: 'old' }) };
  ctx.input.value = '@B original';
  const submitted = ctx.submit();
  await tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].memberId, 'b');
  assert.equal(sent[0].model, 'other');
  assert.equal(sent[0].groupDefaultMemberId, 'a');
  assert.equal(st.memberId, 'a');
  writes[0].reject(new Error('A failed'));
  await assert.rejects(pending, /A failed/);
  assert.equal(await submitted, true);
  assert.equal(st.model, 'before');
  assert.ok(errors.some(message => message.includes('A failed')));
  assert.equal(sent.length, 1);
});
