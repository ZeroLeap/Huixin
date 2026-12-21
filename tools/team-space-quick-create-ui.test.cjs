'use strict';
// Synthetic-only unit tests for simplified Team Space creation, collapsible sections,
// automatic model discovery, quick Agent picker, and direct per-member model switching.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const spacesSource = fs.readFileSync(path.join(root, 'v05/js/spaces.js'), 'utf8');
const composerSource = fs.readFileSync(path.join(root, 'v05/js/composer.js'), 'utf8');
const spaceCss = fs.readFileSync(path.join(root, 'v05/css/space.css'), 'utf8');
const componentsCss = fs.readFileSync(path.join(root, 'v05/css/components.css'), 'utf8');
const viewTeamsSource = fs.readFileSync(path.join(root, 'v05/js/view-teams.js'), 'utf8');

const copy = (v) => JSON.parse(JSON.stringify(v));
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function spacesFixture(initialSpaces = []) {
  const handlers = {}, calls = [], loads = [];
  let modalOpts = null, modalApi = null, closed = 0;
  const server = { list: copy(initialSpaces) };
  const M = {
    ready: true,
    projects: [{ path: 'C:/synthetic/proj-a', label: 'proj-a' }, { path: 'C:/synthetic/proj-b', label: 'proj-b' }],
    settings: { defaultProject: 'C:/synthetic/proj-a' },
    sessions: [],
    modelSources: [],
    agents: () => [
      { id: 'codex', name: 'Codex', state: 'ok' },
      { id: 'claude', name: 'Claude Code', state: 'ok' },
      { id: 'dsh', name: 'DSH', state: 'ok' }
    ],
    teams: () => [],
    projectByPath: (p) => M.projects.find((x) => x.path === p) || null,
    nativeFolderPath: (v) => String(v || '').replaceAll('\\', '/').toLowerCase(),
    refreshSessions: async () => {},
    capabilities: (id) => ({ restrictionGuarantee: id === 'dsh' ? 'none' : 'native_policy' }),
    executionModes: () => ['project', 'full'],
    selectableModeOptions: () => ['project', 'full'],
    normalizeExecutionMode: (_e, mode) => mode === 'full' ? 'full' : 'project',
    modelCatalog: () => ({ status: 'ready', models: [], discovery: { status: 'not_started', canDiscover: true } }),
    loadModels: async (engine, project, sourceId, opts) => { loads.push({ engine, project, sourceId, opts: opts || null }); return { status: 'ready', models: [] }; }
  };
  const api = {
    get: async (route) => route === '/api/capabilities'
      ? { spaces: { supported: true, enforced: ['folders', 'allowedModels'] } }
      : { spaces: copy(server.list) },
    post: async (route, body) => {
      calls.push(['POST', route, copy(body)]);
      const created = Object.assign({ id: 'sp_created', revision: 1, order: server.list.length, createdAt: '2026-12-02T00:00:00Z' }, copy(body));
      server.list.push(created);
      return { space: copy(created) };
    },
    patch: async (route, body) => {
      calls.push(['PATCH', route, copy(body)]);
      const item = server.list.find((s) => route.endsWith('/' + s.id));
      Object.assign(item, copy(body), { revision: item.revision + 1 });
      delete item.expectedRevision;
      return { space: copy(item) };
    },
    del: async () => ({ ok: true, detachedSessions: 0 })
  };

  const MH = {
    model: M, api, actions: {}, state: { space: null, route: { name: 'home', params: {} } },
    esc: String, icon: () => '', tile: () => '', engineName: (id) => ({ codex: 'Codex', claude: 'Claude Code' }[id] || id),
    modeLabel: (m) => m === 'full' ? '完全访问' : '请求批准', basename: (p) => String(p).split(/[\\/]/).pop(),
    save: () => {}, refreshShell: () => {}, views: {}, $: () => null, toast: () => {},
    on: (k, fn) => { (handlers[k] ||= []).push(fn); return () => { handlers[k] = handlers[k].filter((x) => x !== fn); }; },
    emit: (k, v) => { (handlers[k] || []).slice().forEach((fn) => fn(v)); },
    modal: (opts) => {
      modalOpts = opts;
      const edListeners = {}, saveListeners = {};
      const err = { textContent: '', hidden: true };
      const memberInputs = { name: '', role: '', brief: '', executionMode: 'project' };
      let currentHtml = opts.body;
      const editor = {
        get innerHTML() { return currentHtml; },
        set innerHTML(v) { currentHtml = v; },
        addEventListener: (k, fn) => { edListeners[k] = fn; },
        querySelector: (sel) => {
          if (sel === '[data-f="name"]' || sel === '#sp-mn') return { focus() {}, scrollIntoView() {} };
          if (sel.startsWith('[data-sec="')) return { replaceWith() {} };
          return null;
        },
        querySelectorAll: (sel) => sel === '[data-m]'
          ? Object.entries(memberInputs).map(([k, value]) => ({ dataset: { m: k }, value }))
          : [],
        contains: () => false
      };
      const saveBtn = { disabled: false, isConnected: true, addEventListener: (k, fn) => { saveListeners[k] = fn; } };
      const dlg = {
        isConnected: true,
        querySelector: (sel) => sel === '.sp-editor' ? editor : sel === '.field-error' ? err : sel === '[data-save]' ? saveBtn : null
      };
      const close = () => { closed++; dlg.isConnected = false; saveBtn.isConnected = false; opts.onClose(); };
      opts.onMount(dlg, close);
      const clickBtn = (attrs) => {
        const btn = {
          dataset: attrs.dataset || {},
          hasAttribute: (name) => Boolean(attrs.attrs && attrs.attrs.includes(name)),
          closest: () => btn
        };
        edListeners.click({ target: btn, preventDefault: () => {} });
      };
      modalApi = {
        opts, err, memberInputs,
        setName: (value) => edListeners.input({ target: { dataset: { f: 'name' }, value } }),
        clickQuickAgent: (engine) => clickBtn({ dataset: { quickAgent: engine } }),
        clickAddMember: () => clickBtn({ attrs: ['data-add-mem'] }),
        clickToggleSec: (n) => clickBtn({ dataset: { toggleSec: String(n) } }),
        save: () => saveListeners.click(),
        bodyHtml: () => modalOpts.body
      };
    }
  };
  const document = {
    hidden: false,
    addEventListener: () => {},
    createElement: () => ({ innerHTML: '', querySelector: () => null })
  };
  MH.groupAddress = require('../v05/js/group-address');
  vm.runInNewContext(spacesSource, {
    window: { MH, addEventListener: () => {} },
    document,
    setTimeout: () => 1,
    clearTimeout: () => {},
    AbortController,
    console
  });
  return { S: MH.spaces, MH, M, calls, loads, server, modal: () => modalApi, closed: () => closed, boot: async () => { MH.emit('model:ready'); await tick(); } };
}

test('new team modal collapses optional models section by default, auto-discovers models, and supports quick 2-agent creation', async () => {
  const f = spacesFixture();
  await f.boot();
  f.S.openEditor(null);

  // 1. Optional section 3 (可用模型) starts collapsed when no model allowlist is configured
  const html = f.modal().bodyHtml();
  assert.match(html, /class="sp-sec is-collapsed" data-sec="3"/);
  assert.match(html, /data-toggle-sec="3" aria-expanded="false"/);
  assert.match(html, /不限制（对话中随时切换）/);

  // 2. Quick-pick chips list eligible agents (Codex, Claude Code) and exclude DSH
  assert.match(html, /data-quick-agent="codex"/);
  assert.match(html, /data-quick-agent="claude"/);
  assert.doesNotMatch(html, /data-quick-agent="dsh"/);

  // 3. Opening editor automatically requests metadata discovery for eligible native engines
  assert.ok(f.loads.some((x) => x.engine === 'codex' && x.opts && x.opts.discover === true));
  assert.ok(f.loads.some((x) => x.engine === 'claude' && x.opts && x.opts.discover === true));

  // 4. Toggling section 3 open triggers discover again cleanly
  f.loads.length = 0;
  f.modal().clickToggleSec(3);
  assert.ok(f.loads.some((x) => x.engine === 'codex' && x.opts && x.opts.discover === true));

  // 5. Clicking two quick-pick agent chips adds both members and creates the space directly
  f.modal().setName('双人协作');
  f.modal().clickQuickAgent('codex');
  f.modal().clickQuickAgent('claude');
  await f.modal().save();
  await tick();

  assert.equal(f.closed(), 1);
  const post = f.calls.find(([m]) => m === 'POST');
  assert.ok(post);
  assert.equal(post[2].name, '双人协作');
  assert.deepEqual(post[2].members.map((m) => m.engine), ['codex', 'claude']);
  assert.deepEqual(post[2].members.map((m) => m.name), ['Codex', 'Claude Code']);
});

test('new quick and custom members use their own agent defaults, allowing a local permission change', async () => {
  const f = spacesFixture();
  await f.boot();
  f.M.settings.agentDefaults = { codex: { model: 'model-a', effort: 'high', executionMode: 'full' },
    claude: { model: 'model-b', effort: 'medium', executionMode: 'project' } };
  f.S.openEditor(null);
  const dlg = f.modal();
  dlg.setName('多引擎');
  dlg.clickQuickAgent('codex');
  dlg.clickQuickAgent('claude');
  dlg.clickAddMember();
  dlg.memberInputs.name = '单独配置';
  dlg.memberInputs.executionMode = 'project';
  await dlg.save();
  await tick();
  assert.deepEqual(f.calls[0][2].members.map(m => [m.model, m.effort, m.executionMode]), [
    ['model-a', 'high', 'full'], ['model-b', 'medium', 'project'], ['model-a', 'high', 'project']
  ]);
  assert.equal(f.M.settings.agentDefaults.codex.executionMode, 'full');
});

test('member defaults respect team allowlists, existing choices and project capability limits', async () => {
  const space = { id: 'sp_one', name: '有限团队', revision: 1, color: '#30b0c7', order: 0,
    folders: ['C:/synthetic/proj-a'], primaryFolder: 'C:/synthetic/proj-a',
    mode: 'free', allowedModels: [{ engine: 'codex', model: 'allowed' }, { engine: 'claude', model: 'fixed' }],
    members: [{ id: 'm_one', engine: 'claude', name: 'Alice', model: 'fixed', executionMode: 'project', effort: 'low' }] };
  const f = spacesFixture([space]);
  await f.boot();
  f.M.settings.agentDefaults = { codex: { model: 'outside', effort: 'high', executionMode: 'full' },
    claude: { model: 'another', effort: 'medium', executionMode: 'full' } };
  f.M.executionModes = () => ['project'];
  f.S.openEditor(space.id);
  f.modal().clickQuickAgent('codex');
  await f.modal().save();
  await tick();
  assert.deepEqual(f.calls[0][2].members.map(m => [m.model, m.effort, m.executionMode]),
    [['fixed', 'low', 'project'], ['allowed', null, 'project']]);
});

test('Pi member uses the configured source revision and never silently falls back on a stale revision', async () => {
  const f = spacesFixture();
  await f.boot();
  f.M.agents = () => [{ id: 'pi', name: 'Pi', state: 'ok' }];
  f.M.modelSources = ['other', 'chosen'].map(id => ({ id, revision: 7, models: [{ id: 'model-p', efforts: ['low'] }] }));
  f.M.modelSource = id => f.M.modelSources.find(x => x.id === id);
  f.M.settings.agentDefaults = { pi: { model: 'model-p', effort: 'low', sourceConnectionId: 'chosen', sourceConnectionRevision: 6 } };
  f.S.openEditor(null);
  f.modal().setName('Pi 来源');
  f.modal().clickQuickAgent('pi');
  assert.match(f.modal().err.textContent, /来源版本/);
  f.M.settings.agentDefaults.pi.sourceConnectionRevision = 7;
  f.modal().clickQuickAgent('pi');
  await f.modal().save();
  await tick();
  assert.deepEqual(f.calls[0][2].members.map(m => [m.model, m.effort, m.sourceConnectionId, m.sourceConnectionRevision]),
    [['model-p', 'low', 'chosen', 7]]);
});

test('leaving an empty custom member sub-form open does not block creating the team; filled valid member auto-commits', async () => {
  // Case A: empty sub-form auto-dismisses on save
  const f1 = spacesFixture();
  await f1.boot();
  f1.S.openEditor(null);
  f1.modal().setName('空白表单不拦人');
  f1.modal().clickAddMember();
  await f1.modal().save();
  await tick();
  assert.equal(f1.closed(), 1);
  assert.equal(f1.calls[0][2].members.length, 0);

  // Case B: filled valid member auto-commits when user clicks 创建团队 directly
  const f2 = spacesFixture();
  await f2.boot();
  f2.S.openEditor(null);
  f2.modal().setName('自动提交成员');
  f2.modal().clickAddMember();
  f2.modal().memberInputs.name = '小码';
  await f2.modal().save();
  await tick();
  assert.equal(f2.closed(), 1);
  assert.equal(f2.calls[0][2].members.length, 1);
  assert.equal(f2.calls[0][2].members[0].name, '小码');

  // Case C: partially filled member missing name surfaces clear error without closing
  const f3 = spacesFixture();
  await f3.boot();
  f3.S.openEditor(null);
  f3.modal().setName('缺名字拦截');
  f3.modal().clickAddMember();
  f3.modal().memberInputs.role = '审查';
  await f3.modal().save();
  await tick();
  assert.equal(f3.closed(), 0);
  assert.equal(f3.modal().err.hidden, false);
  assert.match(f3.modal().err.textContent, /起个名字/);
});

test('composer lets users switch each team member model directly and persists per-member updates', async () => {
  const space = {
    id: 'sp_pair',
    name: '双人组',
    revision: 1,
    folders: ['C:/synthetic/proj-a'],
    primaryFolder: 'C:/synthetic/proj-a',
    allowedModels: [],
    mode: 'mention',
    members: [
      { id: 'm_a', name: 'Codex', engine: 'codex', model: null, effort: null, executionMode: 'project' },
      { id: 'm_b', name: 'Claude Code', engine: 'claude', model: null, effort: null, executionMode: 'project' }
    ]
  };
  const patches = [], menus = [], errors = [];
  const catalogs = {
    codex: { status: 'ready', currentModel: 'gpt-6.2', models: [{ id: 'gpt-6.2', name: 'GPT-6.2' }, { id: 'o4-mini', name: 'o4-mini' }] },
    claude: { status: 'ready', currentModel: 'claude-sonnet-5', models: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }, { id: 'claude-opus-5', name: 'Claude Opus 5' }] }
  };
  const SP = {
    supported: () => true,
    current: () => space,
    byId: (id) => id === space.id ? space : null,
    member: (sp, id) => sp && sp.members.find((m) => m.id === id) || null,
    modelAllowed: () => true,
    engineInSpace: () => true,
    folderInSpace: () => true,
    modelLabel: (m) => m.model || '默认模型',
    patch: async (id, body) => {
      patches.push({ id, body: copy(body) });
      space.members = copy(body.members);
      space.revision += 1;
      return space;
    }
  };
  const st = {
    target: { kind: 'agent', id: 'codex' },
    memberId: 'm_a',
    model: null,
    effort: null,
    mode: 'project',
    project: 'C:/synthetic/proj-a',
    sourceConnectionId: null,
    sourceConnectionRevision: null,
    files: [], refs: [], skillNames: [], mcpServerNames: [], sending: false
  };
  const env = {
    SP, st, piSelectionEpoch: 0, local: null, thread: false,
    el: { isConnected: true }, input: { value: '', focus() {} },
    M: {
      modelCatalog: (e) => catalogs[e],
      modelCatalogEpoch: () => 0,
      modelInfo: (e, id) => (catalogs[e] && catalogs[e].models.find((m) => m.id === id)) || null,
      loadModels: async () => catalogs[st.target.id],
      loadModelSources: async () => [],
      modelSources: [],
      modelSource: () => null,
      normalizeExecutionMode: (_e, m) => m || 'project',
      agents: () => [{ id: 'codex', name: 'Codex', state: 'ok' }, { id: 'claude', name: 'Claude Code', state: 'ok' }],
      capabilities: () => ({}),
      piBindingLocked: () => false
    },
    MH: {
      spaces: SP,
      menu: { open: (_anchor, opts) => { menus.push(opts); return {}; }, isOpen: () => true, anchor: () => anchor, close() {} },
      icon: () => '', tile: () => '', engineName: (e) => e, effortLabel: (x) => x,
      emit() {}, on: () => () => {}
    },
    esc: String, liveChip: (a) => a, selectedCatalog: () => catalogs[st.target.id],
    effortsOf: () => [], modelName: (e, id) => (catalogs[e]?.models.find((m) => m.id === id)?.name) || id,
    getSession: () => null, sourceLocked: () => false, bindingNotice() {},
    persistChoice() {}, renderBar() {}, renderAll() {}, setError: (msg) => errors.push(msg),
    spaceOf: () => space,
    curMember: () => SP.member(space, st.memberId),
    spaceAllows: () => true,
    applyMember: (m) => { st.memberId = m.id; st.target = { kind: 'agent', id: m.engine }; st.model = m.model || null; st.effort = m.effort || null; }
  };
  const anchor = { isConnected: true };
  const pmStart = composerSource.indexOf('    let memberSaveTail = Promise.resolve()');
  const pmEnd = composerSource.indexOf('    /** 成员决定的设置', pmStart);
  const mmStart = composerSource.indexOf('    async function modelMenu(');
  const mmEnd = composerSource.indexOf('    function effortMenu(', mmStart);
  assert.ok(pmStart > 0 && pmEnd > pmStart && mmStart > 0 && mmEnd > mmStart);
  vm.runInNewContext(
    composerSource.slice(pmStart, pmEnd) + '\n' + composerSource.slice(mmStart, mmEnd) + '\nthis.openModel = modelMenu; this.waitSave = waitMemberModelSave;',
    env
  );

  // Switch Codex member model to o4-mini
  await env.openModel(anchor);
  assert.equal(menus[0].label, '切换「Codex」的模型');
  const o4 = menus[0].items.find((it) => it.id === 'o4-mini');
  assert.ok(o4);
  menus[0].onSelect(o4);
  await env.waitSave();
  assert.equal(space.members[0].model, 'o4-mini');
  assert.equal(space.members[1].model, null);

  // Switch to Claude Code member and set model to claude-opus-5
  env.applyMember(space.members[1]);
  await env.openModel(anchor);
  assert.equal(menus[1].label, '切换「Claude Code」的模型');
  const opus = menus[1].items.find((it) => it.id === 'claude-opus-5');
  assert.ok(opus);
  menus[1].onSelect(opus);
  await env.waitSave();
  assert.equal(space.members[0].model, 'o4-mini');
  assert.equal(space.members[1].model, 'claude-opus-5');
  assert.equal(patches.length, 2);
  assert.equal(errors.filter(Boolean).length, 0);
});

test('error banner CSS is globally visible and sticky in team space modal; workflow picker auto-discovers models', () => {
  assert.match(componentsCss, /\.field-error\s*\{[^}]*color:\s*var\(--err-text\)/);
  assert.match(spaceCss, /\.sp-modal \.field-error\s*\{[^}]*position:\s*sticky/);
  assert.match(composerSource, /else if \(k === 'model'\) modelMenu\(b\);/);
  assert.match(viewTeamsSource, /M\.loadModels\(engine, null, null, \{ discover: true \}\)/);
});

test('focused member and folder managers open scoped modals instead of full 5-section team settings', async () => {
  const existing = {
    id: 'sp_one', name: '示例开发小组', revision: 3, color: '#30b0c7', order: 0,
    folders: ['C:/synthetic/proj-a'], primaryFolder: 'C:/synthetic/proj-a',
    allowedModels: [], mode: 'mention', leadMemberId: null, relayTeamId: null,
    members: [{ id: 'm_a', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-6.2', effort: null, executionMode: 'project', brief: '', botId: null, color: '#ff375f', shape: 'circle' }],
    createdAt: '2026-12-02T00:00:00Z'
  };
  const f = spacesFixture([existing]);
  await f.boot();

  // Member manager shows only section 5 and exposes a link to full settings
  f.S.openMemberManager('sp_one');
  const memHtml = f.modal().bodyHtml();
  assert.match(memHtml, /data-sec="5"/);
  assert.doesNotMatch(memHtml, /data-sec="1"/);
  assert.doesNotMatch(memHtml, /data-sec="3"/);
  assert.match(f.modal().opts.foot, /data-open-full-settings/);
  f.modal().clickQuickAgent('claude');
  await f.modal().save();
  await tick();
  const memPatch = f.calls.find(([m]) => m === 'PATCH');
  assert.ok(memPatch);
  assert.equal(memPatch[2].members.length, 2);
  assert.equal(memPatch[2].folders, undefined);

  // Folder manager shows only section 2 and patches only folders
  f.calls.length = 0;
  f.S.openFolderManager('sp_one');
  const foldHtml = f.modal().bodyHtml();
  assert.match(foldHtml, /data-sec="2"/);
  assert.doesNotMatch(foldHtml, /data-sec="5"/);
  assert.match(f.modal().opts.foot, /data-open-full-settings/);
});

test('pickMemberModels blocks until models are chosen and persists selected models back to space', async () => {
  const existing = {
    id: 'sp_gate', name: '双人组', revision: 1, color: '#5e5ce6', order: 0,
    folders: ['C:/synthetic/proj-a'], primaryFolder: 'C:/synthetic/proj-a',
    allowedModels: [], mode: 'mention', leadMemberId: null, relayTeamId: null,
    members: [
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-6.2', effort: null, executionMode: 'project', brief: '', botId: null, color: '#ff375f', shape: 'circle' },
      { id: 'm_ag', name: 'Antigravity', role: '前端', engine: 'claude', model: null, effort: null, executionMode: 'project', brief: '', botId: null, color: '#0a84ff', shape: 'squircle' }
    ],
    createdAt: '2026-12-02T00:00:00Z'
  };
  const f = spacesFixture([existing]);
  f.M.modelCatalog = (e) => e === 'claude'
    ? { status: 'ready', currentModel: 'claude-sonnet-5', models: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5' }, { id: 'claude-opus-5', name: 'Claude Opus 5' }] }
    : { status: 'ready', models: [] };
  let confirmClick = null, changeHandler = null, pickedVal = JSON.stringify(['claude', 'claude-opus-5', null, null]);
  f.MH.modal = (opts) => {
    const err = { textContent: '', hidden: true };
    const listEl = {
      innerHTML: opts.body,
      addEventListener: (k, fn) => { if (k === 'change') changeHandler = fn; },
      querySelector: () => ({ value: pickedVal, focus() {} })
    };
    const confirmBtn = { disabled: false, isConnected: true, addEventListener: (_k, fn) => { confirmClick = fn; } };
    const dlg = {
      isConnected: true,
      querySelector: (sel) => sel === '.sp-mpick-list' ? listEl : sel === '.field-error' ? err : sel === '[data-confirm-models]' ? confirmBtn : null
    };
    opts.onMount(dlg, () => { dlg.isConnected = false; opts.onClose(); });
  };
  await f.boot();
  const pending = f.S.pickMemberModels('sp_gate', ['m_ag'], 'C:/synthetic/proj-a');
  assert.ok(confirmClick);
  changeHandler({ target: { dataset: { pickMem: 'm_ag' }, value: pickedVal } });
  await confirmClick();
  const res = await pending;
  assert.equal(res.ok, true);
  assert.equal(f.server.list[0].members[1].model, 'claude-opus-5');
});

test('streaming team reply keeps team member avatar, deduplicates engine name, and folds prepended brief in user bubble', () => {
  const agentViewSource = fs.readFileSync(path.join(root, 'v05/js/agent-view.js'), 'utf8');
  const space = {
    id: 'sp_1',
    members: [{ id: 'm_c', name: 'Codex', role: '后端 · 接口验证', engine: 'codex', color: '#ff375f', shape: 'circle', brief: '你是后端专家。' }]
  };
  const env = {
    esc: String,
    MH: {
      engineName: (e) => ({ codex: 'Codex' }[e] || e),
      tile: (e) => '<tile:' + e + '>',
      icon: (n) => '<ic:' + n + '>',
      spaces: {
        byId: (id) => id === 'sp_1' ? space : null,
        mentionHtml: spacesFixture().S.mentionHtml,
        member: (sp, id) => sp.members.find((m) => m.id === id) || null,
        avatar: (m, size, state) => '<av:' + m.color + ':' + size + ':' + (state || '') + '>'
      }
    },
    headTile: () => '<GENERIC_ENGINE_TILE>',
    liveHtml: () => '',
    STEP_STATE: {},
    whenLabel: () => '',
    attachmentsHtml: () => '',
    copyBtn: () => ''
  };
  const from = agentViewSource.indexOf('  function memberOf(');
  const to = agentViewSource.indexOf('  /** 一段标签在两个说法之间切换', from);
  const uFrom = agentViewSource.indexOf('  function splitMemberBrief(');
  const uTo = agentViewSource.indexOf('  /* 协作事件', uFrom);
  const mention = agentViewSource.match(/^  const mentionSpace = .*$/m);
  assert.ok(mention);
  assert.ok(from > 0 && to > from && uFrom > 0 && uTo > uFrom);
  vm.runInNewContext(
    mention[0] + '\n' + agentViewSource.slice(from, to) + '\n' + agentViewSource.slice(uFrom, uTo) + '\nthis.headHtml = headHtml; this.userHtml = userHtml;',
    env
  );

  // Streaming reply still shows pink team member avatar (with work state) and does not repeat "Codex Codex"
  const head = env.headHtml(
    { engine: 'codex', status: 'streaming', memberId: 'm_c' },
    { session: { spaceId: 'sp_1', memberId: 'm_c' }, ui: {} },
    { streaming: true }
  );
  assert.match(head, /<av:#ff375f:24:work>/);
  assert.doesNotMatch(head, /<GENERIC_ENGINE_TILE>/);
  assert.equal((head.match(/>Codex</g) || []).length, 1);

  // User bubble shows real prompt and folds member work brief cleanly
  const bubble = env.userHtml({ id: 'u1', text: '你是后端专家。\n\n找下当前项目还有哪些问题' }, { spaceId: 'sp_1' });
  assert.match(bubble, /<div class="um-bubble">找下当前项目还有哪些问题<\/div>/);
  assert.match(bubble, /<details class="um-brief"><summary>已附带成员工作说明<\/summary>/);
  const quoted = env.userHtml({ id: 'u2', text: '后续让@Codex 复查' }, { spaceId: 'sp_1' });
  assert.match(quoted, /data-mention-id="m_c"[^>]*>@Codex<\/span>/);
});

test('team sidebar uses distinct icons, card name stacks above role tag, and @mention supports @all and multiple members', () => {
  const shellSource = fs.readFileSync(path.join(root, 'v05/js/shell.js'), 'utf8');
  const teamModeSource = fs.readFileSync(path.join(root, 'v05/js/team-mode.js'), 'utf8');
  const viewThreadSource = fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8');
  const teamModeCss = fs.readFileSync(path.join(root, 'v05/css/team-mode.css'), 'utf8');
  const iconsSource = fs.readFileSync(path.join(root, 'v05/js/icons.js'), 'utf8');

  assert.match(iconsSource, /'user-plus':/);
  assert.match(iconsSource, /sliders:/);
  assert.match(shellSource, /data-action="space-settings"[\s\S]*MH\.icon\('sliders'/);
  assert.doesNotMatch(shellSource, /<div class="sb-section sp-roster">/);
  assert.match(teamModeSource, /data-action="space-add-member"[\s\S]*MH\.icon\('user-plus'/);
  assert.match(viewThreadSource, /MH\.msg\.stripMemberBrief/);
  assert.match(composerSource, /data-cmp="retry-rejected-model"/);
  assert.match(composerSource, /title: '管理工作文件夹', icon: MH\.icon\('folder-plus'\)/);
  assert.match(composerSource, /id: 'member-all'/);
  assert.match(composerSource, /SP\.pickMemberModels/);
  assert.match(teamModeCss, /\.ht-name\s*\{[^}]*flex-direction:\s*column/);
});

test('legacy non-chat modes preserve the leading recipient list and the rest of the message', () => {
  const sp = { members: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }, { id: 'c', name: '乙组' }] };
  const start = composerSource.indexOf('    const memberMentionPattern =');
  const end = composerSource.indexOf('    /** 成员决定的设置', start);
  assert.ok(start > 0 && end > start);
  const env = { SP: spacesFixture().S, st: { mentionedMemberIds: ['b'], mentionAll: true } };
  vm.runInNewContext(composerSource.slice(start, end), env);
  for (const [draft, expected, body] of [
    ['请＠乙检查服务', ['b'], '请检查服务'],
    ['@甲、＠乙组 交给@乙 复核', ['a', 'c'], '交给@乙 复核'],
    ['@甲 @乙 说明  保持排版\n    @甲 复查', ['a', 'b'], '说明  保持排版\n    @甲 复查'],
    ['@全体成员 一起了解@甲 的方案', ['a', 'b', 'c'], '一起了解@甲 的方案'],
    ['GPT 做完后让@乙 审查', []], ['请联系＠乙组 并抄送@全体成员', []],
    ['方案\n@乙 检查', []], ['\x60@甲\x60', []], ['user@乙.test', []], ['/swarm @甲 测试', []],
  ]) {
    const members = env.resolveMentionMembers(sp, draft);
    assert.deepEqual(Array.from(members, m => m.id), expected, draft);
    assert.equal(env.stripMentionTokens(draft, sp, members), body ?? draft);
  }
});

test('composer @all and @member mentions gate unselected models before dispatching parallel workflow or single-member send', async () => {
  const slice = (start, end) => {
    const from = composerSource.indexOf(start);
    const to = composerSource.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `missing slice ${start} .. ${end}`);
    return composerSource.slice(from, to);
  };
  const code = slice('    const confirmedDefaultMembers = new Set();', '    /** 成员决定的设置')
    + '\n' + slice('    async function ensureSession(o)', '    /* ---------- 来源设置改过之后')
    + '\n' + slice('    async function submit(sendOptions)', '    /* ---------- 事件 ---------- */');

  const space = {
    id: 'sp_team', name: '示例开发小组', primaryFolder: 'C:/synthetic/proj-a', folders: ['C:/synthetic/proj-a'],
    allowedModels: [], mode: 'mention',
    members: [
      { id: 'm_codex', name: 'Codex', role: '后端', engine: 'codex', model: 'gpt-6.2', effort: null, executionMode: 'project' },
      { id: 'm_ag', name: 'Antigravity', role: '前端', engine: 'claude', model: null, effort: null, executionMode: 'project' }
    ]
  };
  let pickCalls = [], nextPickResult = { ok: false }, createdSessions = [], patchedTitles = [], workflows = [], sends = [];
  const sessions = [];
  const noop = () => {};
  const env = {
    thread: false, opts: {}, el: { isConnected: true }, input: { value: '' },
    st: {
      local: false, project: 'C:/synthetic/proj-a', mode: 'project',
      target: { kind: 'agent', id: 'codex' }, memberId: 'm_codex', model: 'gpt-6.2', effort: null,
      sourceConnectionId: null, sourceConnectionRevision: null, collaborationMode: null,
      files: [], refs: [], skillNames: [], mcpServerNames: [], mentionedMemberIds: [], mentionAll: false,
      draftSession: null, _pendingQueue: []
    },
    esc: String, recoveryKey: 'home', failedSubmissions: new Map(), draftOwner: 'home', homeDraft: null, homeText: { draft: '' },
    getSession: () => null, spaceOf: () => space, projectPathKey: String, teamById: () => null,
    curMember: () => space.members.find((m) => m.id === env.st.memberId) || null,
    applyMember: (m) => {
      env.st.memberId = m.id; env.st.target = { kind: 'agent', id: m.engine };
      env.st.model = m.model || null; env.st.effort = m.effort || null; env.st.mode = m.executionMode || 'project';
    },
    isImageAttachment: () => false, imageProblem: () => '', steerable: () => false,
    spaceAllows: () => true, firstUsableAgent: () => 'codex',
    setError: noop, renderAll: noop, renderBar: noop, renderFiles: noop, renderFoot: noop, renderHistoryNotice: noop,
    grow: noop, rememberDraft: () => ({}), persistChoice: noop, persistDraft: noop, saveDraft: noop, closeMention: noop,
    clearTimeout, draftTimer: null, threadChoices: new Map(),
    SP: {
      memberMentionPattern: spacesFixture().S.memberMentionPattern,
      addressPlan: spacesFixture().S.addressPlan,
      byId: (id) => id === space.id ? space : null,
      member: (sp, id) => (sp && sp.members || []).find((m) => m.id === id) || null,
      engineInSpace: () => true,
      folderInSpace: () => true,
      pickMemberModels: async (sid, mids, proj) => {
        pickCalls.push({ sid, mids, proj });
        if (typeof nextPickResult === 'function') return nextPickResult(sid, mids, proj);
        return nextPickResult;
      }
    },
    M: {
      sessions,
      agents: () => [{ id: 'codex', state: 'ok' }, { id: 'claude', state: 'ok' }],
      session: (id) => sessions.find((x) => x.id === id) || null,
      sessionTasks: () => [],
      sessionWorkflows: () => [],
      checkedExecutionMode: (_e, mode) => mode || 'project',
      normalizeExecutionMode: (_e, mode) => mode || 'project',
      createSession: async (body) => {
        const s = Object.assign({ id: 'sess_' + (sessions.length + 1), messages: [] }, body);
        sessions.push(s); createdSessions.push(body); return s;
      },
      patchSession: async (id, patch) => {
        const s = sessions.find((x) => x.id === id);
        if (s && patch.title) s.title = patch.title;
        patchedTitles.push({ id, patch });
      },
      createWorkflow: async (body) => { workflows.push(body); return { id: 'wf_1' }; },
      send: async (sid, body) => { sends.push({ sid, body }); return { id: 't_1' }; }
    },
    MH: { emit: noop, toast: noop, save: noop, go: noop, engineName: (e) => e }
  };
  vm.runInNewContext(code + '\nthis.submit = submit;', env);

  // 1. Cancel model gate -> preserves draft and sends nothing
  env.input.value = '@全体成员 一起审查接口和页面';
  nextPickResult = { ok: false };
  await env.submit();
  assert.deepEqual(pickCalls, [{ sid: 'sp_team', mids: ['m_ag'], proj: 'C:/synthetic/proj-a' }]);
  assert.equal(env.input.value, '@全体成员 一起审查接口和页面');
  assert.equal(workflows.length, 0);
  assert.equal(sends.length, 0);

  // 2. The full draft is visible and only the assigned text goes to each lane.
  pickCalls = [];
  nextPickResult = async () => {
    space.members[1].model = 'claude-opus-5';
    return { ok: true, space };
  };
  const okAll = await env.submit();
  assert.equal(okAll, true);
  assert.equal(pickCalls.length, 1);
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0].title, '一起审查接口和页面');
  assert.equal(createdSessions[0].spaceId, 'sp_team');
  assert.equal(createdSessions[0].memberId, 'm_codex');
  assert.equal(workflows.length, 0, '@全体成员 must stay in normal single-thread group chat instead of parallel workflow cards');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].sid, createdSessions[0] ? 'sess_1' : 'sess_1');
  assert.equal(sends[0].body.text, '@全体成员 一起审查接口和页面');
  assert.equal(sends[0].body.memberId, 'm_codex');
  const resolve = body => require('../app/lib/group-chat').resolveGroupTargets(space, body);
  assert.deepEqual([...resolve(sends[0].body).memberTexts], [['m_codex', '一起审查接口和页面'], ['m_ag', '一起审查接口和页面']]);
  assert.equal(sends[0].body.model, 'gpt-6.2');

  // 3. Single @ addresses the reviewer once without changing the selected member.
  const draftSess = {
    id: 'sess_draft', project: 'C:/synthetic/proj-a', engine: 'codex', model: 'gpt-6.2',
    effort: null, executionMode: 'project', spaceId: 'sp_team', memberId: 'm_codex', title: '新会话', messages: []
  };
  sessions.push(draftSess);
  env.st.draftSession = 'sess_draft';
  env.st.memberId = 'm_codex';
  env.st.target = { kind: 'agent', id: 'codex' };
  env.st.model = 'gpt-6.2';
  env.input.value = '@Antigravity 检查按钮布局';
  pickCalls = [];
  const okSingle = await env.submit();
  assert.equal(okSingle, true);
  assert.equal(pickCalls.length, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(patchedTitles)), [{ id: 'sess_draft', patch: { title: '检查按钮布局' } }]);
  assert.equal(sends.length, 2);
  assert.equal(sends[1].sid, 'sess_draft');
  assert.equal(sends[1].body.memberId, 'm_ag');
  assert.equal(sends[1].body.engine, 'claude');
  assert.equal(sends[1].body.model, 'claude-opus-5');
  assert.equal(sends[1].body.text, '@Antigravity 检查按钮布局');
  assert.deepEqual([...resolve(sends[1].body).memberTexts], [['m_ag', '检查按钮布局']]);
  assert.equal(env.st.memberId, 'm_codex');

  // 4. Choosing a model in the bottom bar never triggers pickMemberModels again even if space member wasn't persisted yet
  space.members[1].model = null;
  env.st.memberId = 'm_ag';
  env.st.target = { kind: 'agent', id: 'claude' };
  env.st.model = 'gemini-4-neon-xhigh';
  env.st.effort = null;
  let persisted = [];
  env.persistMemberModel = async (patch) => {
    persisted.push(patch);
    space.members[1].model = patch.model;
  };
  env.input.value = '@Antigravity 你好';
  pickCalls = [];
  const okNoDoublePrompt = await env.submit();
  assert.equal(okNoDoublePrompt, true);
  assert.equal(pickCalls.length, 0, 'must not ask for model again after selecting it in composer bar');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].model, 'gemini-4-neon-xhigh');
  assert.equal(sends[2].body.model, 'gemini-4-neon-xhigh');

  // 5. Free group chat mode without @ broadcasts to all members inline without workflows
  space.mode = 'free';
  space.members[1].model = 'claude-opus-5';
  env.st.groupAll = true;
  env.st.memberId = null;
  env.st.draftSession = null;
  env.input.value = '我今天有个新想法，帮我评估一下';
  const okFree = await env.submit();
  assert.equal(okFree, true);
  assert.equal(workflows.length, 0);
  assert.equal(sends.length, 4);
  assert.equal(sends[3].body.text, '我今天有个新想法，帮我评估一下');
  assert.equal(sends[3].body.memberId, 'm_codex');
  assert.deepEqual(sends[3].body.groupMembers, ['m_codex', 'm_ag']);
  assert.equal(sends[3].body.groupBroadcast, true);
});

test('bottom presence avatars switch active member directly instead of opening right drawer, and unselected member pill honestly shows 选择模型', () => {
  const teamModeSource = fs.readFileSync(path.join(root, 'v05/js/team-mode.js'), 'utf8');
  assert.match(teamModeSource, /class="wsp-face[^"]*"[^>]*data-action="ws-switch-member"/);
  assert.match(teamModeSource, /A\['ws-switch-member'\]\s*=/);
  assert.match(composerSource, /MH\.on\('compose:member',\s*\(id\)\s*=>\s*\{\s*if \(id\) setMember\(id\);\s*\}\)/);
  assert.match(composerSource, /needsModel\s*\?\s*\(catLoading \? '读取模型…' : '选择模型'\)/);
});

test('team mascot animations use expressive Bolt-style motion and active presence switcher drops the awkward cyan ring', () => {
  const spaceCss = fs.readFileSync(path.join(root, 'v05/css/space.css'), 'utf8');
  const teamCss = fs.readFileSync(path.join(root, 'v05/css/team-mode.css'), 'utf8');

  // Old stiff left-right metronome scan is replaced by expressive bob/tilt/aura/gaze/eye keyframes
  assert.doesNotMatch(spaceCss, /@keyframes\s+sp-scan\b/);
  assert.match(spaceCss, /@keyframes\s+sp-work-bob\b/);
  assert.match(spaceCss, /@keyframes\s+sp-work-aura\b/);
  assert.match(spaceCss, /@keyframes\s+sp-work-look\b/);
  assert.match(spaceCss, /@keyframes\s+sp-work-eye-l\b/);
  assert.match(spaceCss, /@keyframes\s+sp-work-eye-r\b/);
  assert.match(spaceCss, /@keyframes\s+sp-wait-hop\b/);
  assert.match(spaceCss, /@keyframes\s+sp-done-pop\b/);
  assert.match(spaceCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(spaceCss, /:root\[data-motion="reduced"\]\s*\.sp-av/);

  // Active presence switcher no longer wraps avatars in a stark circular cyan ring
  const activeRule = teamCss.match(/\.wsp-face\.is-active\s*\{[^}]*\}/);
  assert.ok(activeRule, 'expected .wsp-face.is-active rule');
  assert.doesNotMatch(activeRule[0], /var\(--ws-c\)/);
  assert.match(teamCss, /\.wsp-face\.is-active::after\s*\{/);
});

test('sidebar team list is collapsible, current team config starts collapsed, and multi-bot team conversations collect all participating avatars', async () => {
  const sp1 = {
    id: 'sp_1', name: '示例开发小组', color: '#30b0c7', revision: 1, order: 0,
    folders: ['C:/synthetic/proj-a'], primaryFolder: 'C:/synthetic/proj-a',
    allowedModels: [], mode: 'mention',
    members: [
      { id: 'm_codex', name: 'Codex', engine: 'codex', color: '#ff375f', shape: 'pill' },
      { id: 'm_ag', name: 'Antigravity', engine: 'claude', color: '#0a84ff', shape: 'squircle' },
      { id: 'm_pi', name: 'Pi', engine: 'dsh', color: '#30b0c7', shape: 'circle' },
      { id: 'm_extra', name: 'QA', engine: 'codex', color: '#34c759', shape: 'diamond' }
    ]
  };
  const sp2 = {
    id: 'sp_2', name: '增长实验组', color: '#5e5ce6', revision: 1, order: 1,
    folders: ['C:/synthetic/proj-b'], primaryFolder: 'C:/synthetic/proj-b',
    allowedModels: [], mode: 'mention',
    members: [{ id: 'm_g1', name: 'Growth', engine: 'codex', color: '#ff9f0a', shape: 'circle' }]
  };
  const f = spacesFixture([sp1, sp2]);
  f.M.sessionStatus = (s) => ({ key: s.id === 's_wait' ? 'waiting' : 'done' });
  f.M.isUnread = () => false;
  f.M.sessions = [{ id: 's_wait', spaceId: 'sp_2', memberId: 'm_g1', archived: false }];
  const workflows = {
    s_parallel: [{ id: 'wf_1', sessionId: 's_parallel', steps: [{ memberId: 'm_codex', engine: 'codex' }, { memberId: 'm_ag', engine: 'claude' }] }]
  };
  const children = {
    s_parallel: [{ id: 'c_1', parentSessionId: 's_parallel', memberId: 'm_codex' }, { id: 'c_2', parentSessionId: 's_parallel', memberId: 'm_ag' }, { id: 'c_3', parentSessionId: 's_parallel', memberId: 'm_pi' }]
  };
  f.M.sessionWorkflows = (sid) => workflows[sid] || [];
  f.M.childrenOf = (sid) => children[sid] || [];
  f.M.sessionTasks = () => [];
  await f.MH.spaces.loadCaps();
  await f.MH.spaces.refresh();

  // 1. Multi-member session resolution across parallel workflows, multi-turn messages, summary _memberIds, snapshots, and single fallback
  const parallelMems = f.MH.spaces.sessionMembers(sp1, { id: 's_parallel', spaceId: 'sp_1', memberId: null, messages: [] });
  assert.deepEqual(copy(parallelMems.map((m) => m.id)), ['m_codex', 'm_ag', 'm_pi']);

  const multiTurnMems = f.MH.spaces.sessionMembers(sp1, {
    id: 's_turns', spaceId: 'sp_1', memberId: 'm_pi',
    messages: [
      { role: 'user', text: 'hi' },
      { role: 'agent', memberId: 'm_codex', engine: 'codex' },
      { role: 'agent', memberId: 'm_ag', engine: 'claude' },
      { role: 'agent', memberId: 'm_codex', engine: 'codex' }
    ]
  });
  assert.deepEqual(copy(multiTurnMems.map((m) => m.id)), ['m_codex', 'm_ag', 'm_pi']);

  const summaryMems = f.MH.spaces.sessionMembers(sp1, {
    id: 's_sum', spaceId: 'sp_1', memberId: 'm_codex', _summary: true, messages: [],
    _memberIds: ['m_codex', 'm_ag', 'm_pi', 'm_extra']
  });
  assert.deepEqual(copy(summaryMems.map((m) => m.id)), ['m_codex', 'm_ag', 'm_pi', 'm_extra']);

  const snapMems = f.MH.spaces.sessionMembers(sp1, {
    id: 's_snap', spaceId: 'sp_1', memberId: null,
    messages: [{ role: 'agent', memberId: 'm_removed', memberSnapshot: { memberId: 'm_removed', name: 'OldBot', color: '#999999', shape: 'circle', engine: 'codex' } }]
  });
  assert.deepEqual(copy(snapMems.map((m) => [m.id, m.name])), [['m_removed', 'OldBot']]);

  // 2. Team list defaults to expanded with team count, collapses cleanly showing active team badge & other team wait count
  const expandedHtml = f.MH.spaces.teamListHtml(sp1);
  assert.match(expandedHtml, /class="sb-section sp-teams" data-open="true"/);
  assert.match(expandedHtml, /data-action="toggle-space-teams" aria-expanded="true"/);
  assert.match(expandedHtml, /<span class="sp-teams-count">2<\/span>/);
  assert.doesNotMatch(expandedHtml, /class="sp-teams-cur"/);

  const toggleBtn = {
    attrs: { 'aria-expanded': 'true' },
    getAttribute(k) { return this.attrs[k]; },
    setAttribute(k, v) { this.attrs[k] = v; },
    closest: () => ({ dataset: {}, querySelector: () => ({ inert: false }) })
  };
  f.MH.actions['toggle-space-teams'](toggleBtn);
  assert.equal(f.MH.state.projOpen.__spaceTeams, false);
  const collapsedHtml = f.MH.spaces.teamListHtml(sp1);
  assert.match(collapsedHtml, /class="sb-section sp-teams" data-open="false"/);
  assert.match(collapsedHtml, /id="sp-team-body" inert/);
  assert.match(collapsedHtml, /class="sp-teams-cur"[^>]*>.*示例开发小组/);
  assert.match(collapsedHtml, /class="sp-team-n"[^>]*>1<\/span>/);

  // Entering edit mode auto-expands a collapsed team list
  f.MH.actions['space-edit-list']();
  assert.equal(f.MH.state.projOpen.__spaceTeams, true);
  assert.equal(f.MH.spaces.editing(), true);

  // 3. Current team config starts collapsed by default & shell renders stacked multi-bot avatars
  const shellSource = fs.readFileSync(path.join(root, 'v05/js/shell.js'), 'utf8');
  assert.match(shellSource, /const cfgOpen = !!\(MH\.state && MH\.state\.projOpen && MH\.state\.projOpen\.__spaceCfg === true\);/);
  assert.match(shellSource, /data-action="toggle-space-cfg"/);
  assert.match(shellSource, /A\['toggle-space-cfg'\]\s*=/);
  assert.match(shellSource, /SP\.sessionMembers\(sp, s\)/);
  assert.match(shellSource, /sp-who-more/);
  assert.match(shellSource, /whoMulti/);
});

test('CSS top borders are never erased by --rim, team strip docks on far right, native subagent detail is card-styled, and duplicate topbar pin is removed', () => {
  // 1. No CSS file places var(--rim) or inset 0 1px 0 before an inset 0 0 0 border
  const cssDir = path.join(root, 'v05/css');
  for (const file of fs.readdirSync(cssDir).filter((f) => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(cssDir, file), 'utf8');
    assert.doesNotMatch(css, /var\(--rim\),\s*inset\s+0\s+0\s+0/, `${file} must not erase top inset border with var(--rim)`);
    assert.doesNotMatch(css, /inset\s+0\s+1px\s+0[^;]*inset\s+0\s+0\s+0/, `${file} must not erase top inset border with inset 0 1px 0`);
  }

  // 2. Team strip appends to far right edge after #panel-slot; panel fit/resizer accounts for strip & empty state has quick picks
  const teamModeSrc = fs.readFileSync(path.join(root, 'v05/js/team-mode.js'), 'utf8');
  assert.match(teamModeSrc, /body\.appendChild\(strip\)/);
  const panelSrc = fs.readFileSync(path.join(root, 'v05/js/panel.js'), 'utf8');
  assert.match(panelSrc, /window\.innerWidth - rail - side - strip/);
  assert.match(panelSrc, /slot \? slot\.getBoundingClientRect\(\)\.right/);
  assert.match(panelSrc, /快捷打开文件/);
  assert.match(panelSrc, /data-tab="browser"/);

  // 3. Native subagent detail uses structured .ag-native-* cards instead of bare unstyled <dl>/<h3>
  assert.match(panelSrc, /class="ag-native-body"/);
  assert.match(panelSrc, /class="ag-native-kv"/);
  assert.match(panelSrc, /class="ag-native-prompt"/);
  assert.match(panelSrc, /class="ag-native-log"/);
  const panelCss = fs.readFileSync(path.join(root, 'v05/css/panel.css'), 'utf8');
  assert.match(panelCss, /\.ag-native-body\s*\{/);
  assert.match(panelCss, /\.ag-native-kv\s*\{/);

  // 4. Thread topbar drops redundant standalone pin button; overview auto-surfaces at 860px+ & strips member brief
  const viewThreadSrc = fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8');
  assert.doesNotMatch(viewThreadSrc, /class="icon-btn[^"]*th-pin-btn/);
  const overviewSrc = fs.readFileSync(path.join(root, 'v05/js/overview.js'), 'utf8');
  assert.match(overviewSrc, /const FLOAT_MIN = 1240, DOCK_MIN = 860;/);
  assert.match(overviewSrc, /hasOverviewContent\(d\)/);
  assert.match(overviewSrc, /stripMemberBrief/);
});

test('team mode picker merges lead/relay into 固定流程 and exposes 自由群聊 with freeMaxTurns and inline thread renderers', async () => {
  const f = spacesFixture();
  await f.boot();
  f.S.openEditor(null);

  const html = f.modal().bodyHtml();
  // 3 clean mode cards: free (default), mention, flow (merged lead + relay)
  assert.match(html, /data-mode="free"[^>]*aria-checked="true"/);
  assert.match(html, /自由群聊/);
  assert.match(html, /data-mode="mention"/);
  assert.match(html, /点名回答/);
  assert.match(html, /data-mode="flow"/);
  assert.match(html, /固定流程/);
  assert.match(html, /data-f="freeMaxTurns"/);

  // Creating with defaults persists mode=free and freeMaxTurns=6
  f.modal().setName('自由头脑风暴');
  f.modal().clickQuickAgent('codex');
  f.modal().clickQuickAgent('claude');
  await f.modal().save();
  await tick();
  const post = f.calls.find(([m]) => m === 'POST');
  assert.equal(post[2].mode, 'free');
  assert.equal(post[2].freeMaxTurns, 6);

  // Thread view suppresses duplicate group_turn user bubbles and renders handoff/notice/next helpers
  const viewThreadSrc = fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8');
  const agentViewSrc = fs.readFileSync(path.join(root, 'v05/js/agent-view.js'), 'utf8');
  assert.match(viewThreadSrc, /if \(m\.kind === 'group_turn'\)/);
  assert.match(viewThreadSrc, /m\.role === 'system' && m\.kind === 'group_notice'/);
  assert.match(viewThreadSrc, /MH\.msg\.groupNextHtml/);
  assert.match(agentViewSrc, /function groupHandoffHtml\(/);
  assert.match(agentViewSrc, /function groupNoticeHtml\(/);
  assert.match(agentViewSrc, /function groupNextHtml\(/);
});

test('thread view removes flow mode switch and redirects legacy /flow URLs to chat mode', () => {
  const viewThreadSrc = fs.readFileSync(path.join(root, 'v05/js/view-thread.js'), 'utf8');
  const teamRunSrc = fs.readFileSync(path.join(root, 'v05/js/team-run.js'), 'utf8');
  const coreSrc = fs.readFileSync(path.join(root, 'v05/js/core.js'), 'utf8');
  const shellSrc = fs.readFileSync(path.join(root, 'v05/js/shell.js'), 'utf8');

  assert.doesNotMatch(viewThreadSrc, /th-viewseg/);
  assert.doesNotMatch(viewThreadSrc, /data-action="th-view"/);
  assert.doesNotMatch(viewThreadSrc, /class="th-flow"/);
  assert.doesNotMatch(viewThreadSrc, /function viewSwitchHtml/);
  assert.doesNotMatch(viewThreadSrc, /function patchFlow/);
  assert.doesNotMatch(teamRunSrc, /data-action="th-view"/);
  assert.match(coreSrc, /r\.name === 'task' && r\.params\.sub === 'flow'/);
  assert.match(shellSrc, /replace\(\/\^task\\\/\(\[\^\/\]\+\)\\\/flow\$\//);
});
