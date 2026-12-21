'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readJs = (name) => fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8');
const noop = () => {};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sliceBetween(source, startMarker, endMarker) {
  const a = source.indexOf(startMarker);
  const b = source.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `Missing slice markers: ${startMarker} .. ${endMarker}`);
  return source.slice(a, b);
}

test('Settings changes clear stale Home compose caches, expose team-member perm overrides, and sync all overrides including team members', async () => {
  const source = readJs('view-settings.js');
  const patchCalls = [];
  const projPatches = [];
  const spacePatches = [];
  const emitted = [];
  const toasts = [];
  const settings = {
    defaultEngine: 'codex',
    defaultModel: 'gpt-old',
    defaultEffort: 'low',
    defaultProject: '/proj/alpha',
    executionMode: 'full',
    agentDefaults: {
      codex: { model: 'm-old', effort: 'low', executionMode: 'project' }
    }
  };
  const projects = [
    { id: 'p_alpha', path: '/proj/alpha', label: 'Alpha', defaults: {} },
    { id: 'p_beta', path: '/proj/beta', label: 'Beta', defaults: { engine: 'antigravity', executionMode: 'project' } }
  ];
  const spaces = [
    {
      id: 'sp_core',
      name: '示例开发小组',
      revision: 3,
      members: [
        { id: 'm_agy', name: 'Antigravity', engine: 'antigravity', executionMode: 'project' },
        { id: 'm_codex', name: 'Codex', engine: 'codex', executionMode: 'full' }
      ]
    }
  ];
  const composeState = {
    target: { kind: 'agent', id: 'codex' },
    targetExplicit: true,
    project: '/proj/alpha',
    projectExplicit: true,
    prefs: {
      codex: { model: 'stale-m', modelExplicit: true, effort: 'low', effortExplicit: true, mode: 'project', modeExplicit: true }
    }
  };
  const M = {
    settings,
    projects,
    connections: [
      { id: 'codex', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } },
      { id: 'claude', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } },
      { id: 'antigravity', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } }
    ],
    connection: (id) => M.connections.find((c) => c.id === id) || null,
    agents: () => M.connections.map((c) => ({ id: c.id, name: c.id, state: 'ok', enabled: true })),
    project: (p) => projects.find((x) => x.path === p) || null,
    normPath: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
    normalizeExecutionMode: (eng, m) => eng === 'dsh' ? 'native' : (m === 'full' ? 'full' : 'project'),
    executionModes: () => ['project', 'full'],
    modelCatalog: () => ({ models: [{ id: 'm-new', name: 'M New', efforts: ['low', 'high'] }], status: 'ready' }),
    async patchSettings(body) {
      patchCalls.push(JSON.parse(JSON.stringify(body)));
      if (body.agentDefaults) {
        Object.keys(body.agentDefaults).forEach((k) => {
          settings.agentDefaults[k] = Object.assign({}, settings.agentDefaults[k], body.agentDefaults[k]);
        });
      }
      const rest = Object.assign({}, body);
      delete rest.agentDefaults;
      Object.assign(settings, rest);
      return settings;
    },
    async patchProject(id, body) {
      projPatches.push({ id, body: JSON.parse(JSON.stringify(body)) });
      const p = projects.find((x) => x.id === id);
      if (p && body.defaults) p.defaults = Object.assign({}, p.defaults, body.defaults);
      return p;
    }
  };
  const MH = {
    model: M,
    actions: {},
    views: {},
    state: { compose: composeState, theme: 'light', density: 'comfortable', motion: 'system', accent: 'ember', showComposerPermButton: false, showComposerSshButton: false },
    save: noop,
    on: () => noop,
    emit: (evt, data) => emitted.push({ evt, data }),
    toast: (msg) => toasts.push(msg),
    go: noop,
    esc,
    kbd: (keys) => '<kbd>' + keys.join('+') + '</kbd>',
    icon: () => '',
    sym: () => '',
    tile: () => '',
    basename: (p) => String(p || '').split(/[\\/]/).pop(),
    engineName: (e) => ({ codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity' }[e] || e),
    modeLabel: (m) => m === 'full' ? '完全访问' : '请求批准',
    effortLabel: (e) => e,
    MODE_INFO: {
      project: { label: '请求批准', desc: '写操作前询问', short: '请求批准', icon: 'shield' },
      full: { label: '完全访问', desc: '直接执行', short: '完全访问', icon: 'unlock' }
    },
    voiceInput: {
      getSnapshot: () => ({ loaded: true, config: { enabled: true, shortcut: 'Ctrl+Shift+V' } }),
      loadConfig: async () => {}
    },
    spaces: {
      list: () => spaces,
      byId: (id) => spaces.find((s) => s.id === id) || null,
      async patch(id, body) {
        spacePatches.push({ id, body: JSON.parse(JSON.stringify(body)) });
        const sp = spaces.find((s) => s.id === id);
        if (sp && body.members) sp.members = body.members;
        return sp;
      }
    },
    api: { get: async () => ({}) },
    menu: { open: noop }
  };
  const env = {
    window: { MH },
    document: { documentElement: { dataset: {} } },
    console,
    setTimeout: noop,
    clearTimeout: noop,
    requestAnimationFrame: noop,
    cancelAnimationFrame: noop,
    Promise
  };
  vm.runInNewContext(
    source.replace(/\}\)\(\);\s*$/, 'window.h = { PICK, SECT, A, CAT, listPermissionOverrides, newTaskIn, settled: () => queue }; })();'),
    env
  );
  const { PICK, SECT, A, CAT, listPermissionOverrides, newTaskIn, settled } = env.window.h;

  // 1. listPermissionOverrides surfaces agent, project AND team member overrides
  const overrides = listPermissionOverrides('full');
  assert.equal(overrides.length, 3);
  assert.ok(overrides.some((o) => o.kind === 'agent' && o.id === 'codex'));
  assert.ok(overrides.some((o) => o.kind === 'project' && o.id === 'p_beta'));
  assert.ok(overrides.some((o) => o.kind === 'member' && o.spaceId === 'sp_core' && o.memberId === 'm_agy'));

  // General section HTML mentions the team member override
  const generalGroups = SECT.general.groups();
  const defaultsCard = generalGroups.find((g) => g.key === 'defaults');
  assert.ok(defaultsCard && typeof defaultsCard.html === 'string', 'General settings renders defaults card');
  assert.match(defaultsCard.html, /data-k="perm-overrides"/);
  assert.match(defaultsCard.html, /团队成员「示例开发小组 · Antigravity」（请求批准）/);

  // 2. 1-click st-sync-global-perm clears agent & project overrides to null (true global inheritance) and syncs team members
  await A['st-sync-global-perm']();
  assert.equal(settings.agentDefaults.codex.executionMode, null);
  assert.deepEqual(projPatches.at(-1), { id: 'p_beta', body: { defaults: { executionMode: null } } });
  assert.equal(projects[1].defaults.executionMode, null);
  assert.ok(emitted.some((e) => e.evt === 'prefs:global-defaults' && e.data.field === 'projectDefaults' && e.data.projectId === 'p_beta'));
  assert.equal(spacePatches.length, 1);
  assert.equal(spacePatches[0].id, 'sp_core');
  assert.equal(spaces[0].members.find((m) => m.id === 'm_agy').executionMode, 'full');
  assert.equal(listPermissionOverrides('full').length, 0);
  // True inheritance: switching global permission later produces zero project override conflict
  assert.equal(listPermissionOverrides('project').some((o) => o.kind === 'project'), false);

  const flush = async () => { await settled(); await new Promise((r) => setImmediate(r)); };

  // 3. Changing defaultEngine clears stale cs.target and emits prefs:global-defaults
  PICK.engine({ dataset: { scope: 'global' } }).onSelect('claude');
  await flush();
  assert.equal(composeState.target, undefined);
  assert.equal(composeState.targetExplicit, undefined);
  assert.ok(emitted.some((e) => e.evt === 'prefs:global-defaults' && e.data.field === 'defaultEngine' && e.data.value === 'claude'));

  // 4. Changing defaultModel / defaultEffort clears stale cs.prefs[e].model / .effort
  CAT.codex = { status: 'ready', models: [{ id: 'm-new', name: 'M New', efforts: ['low', 'high'] }] };
  composeState.prefs.codex = { model: 'stale-m', modelExplicit: true, effort: 'low', effortExplicit: true };
  PICK.model({ dataset: { scope: 'agent', engine: 'codex' } }).onSelect('m-new');
  await flush();
  assert.equal(composeState.prefs.codex.model, undefined);
  assert.equal(composeState.prefs.codex.modelExplicit, undefined);
  assert.ok(emitted.some((e) => e.evt === 'prefs:global-defaults' && e.data.field === 'agentModel' && e.data.engine === 'codex'));

  // 5. Changing defaultProject via project default toggle clears stale cs.project
  composeState.project = '/proj/alpha';
  composeState.projectExplicit = true;
  A['st-proj-default']({ dataset: { id: 'p_beta' }, getAttribute: () => 'false', setAttribute: noop });
  await flush();
  assert.equal(composeState.project, undefined);
  assert.equal(composeState.projectExplicit, undefined);
  assert.ok(emitted.some((e) => e.evt === 'prefs:global-defaults' && e.data.field === 'defaultProject' && e.data.value === '/proj/beta'));

  // 6. newTaskIn(betaProj) sets project and clears stale target so project.defaults.engine takes effect
  composeState.target = { kind: 'agent', id: 'codex' };
  composeState.targetExplicit = true;
  MH.actions['new-task'] = noop;
  newTaskIn(projects[1]);
  assert.equal(composeState.project, '/proj/beta');
  assert.equal(composeState.target, undefined);
  assert.equal(composeState.targetExplicit, undefined);

  // 7. SECT.shortcuts fixes Ctrl+Alt+U label and reads live voice shortcut
  const shortcutGroups = SECT.shortcuts.groups();
  const globalHtml = JSON.stringify(shortcutGroups.find((g) => g.key === 'global'));
  const taskHtml = JSON.stringify(shortcutGroups.find((g) => g.key === 'task'));
  const cmpHtml = JSON.stringify(shortcutGroups.find((g) => g.key === 'composer'));
  assert.match(globalHtml, /打开 \/ 关闭通知中心/);
  assert.doesNotMatch(taskHtml, /标记 \/ 取消优先对话/);
  assert.match(cmpHtml, /Ctrl\+Shift\+V/);
});

test('Composer respects project.defaults, non-explicit null prefs, live settings sync, Team /permissions, and readable team names in stashed drafts', () => {
  const source = readJs('composer.js');
  const projects = [
    { id: 'p_alpha', path: '/proj/alpha', label: 'Alpha', defaults: {} },
    { id: 'p_beta', path: '/proj/beta', label: 'Beta', defaults: { engine: 'antigravity', executionMode: 'full' } }
  ];
  const settings = {
    defaultEngine: 'codex',
    defaultModel: 'gpt-5',
    defaultEffort: 'high',
    defaultProject: '/proj/alpha',
    executionMode: 'project',
    agentDefaults: {}
  };
  const cs = {
    draft: 'open draft text',
    target: { kind: 'agent', id: 'codex' },
    project: '/proj/alpha',
    prefs: {
      codex: { model: null, effort: null, mode: 'project' }
    }
  };
  const M = {
    projects,
    settings,
    agents: () => [
      { id: 'codex', state: 'ok' },
      { id: 'claude', state: 'ok' },
      { id: 'antigravity', state: 'ok' }
    ],
    project: (p) => projects.find((x) => x.path === p) || null,
    normalizeExecutionMode: (e, m) => e === 'dsh' ? 'native' : (m === 'full' ? 'full' : 'project'),
    executionModes: () => ['project', 'full'],
    piBindingLocked: () => false,
    loadGit: noop,
    loadModels: noop,
    loadModelSources: async () => []
  };
  const env = {
    cs,
    thread: false,
    threadChoices: new Map(),
    M,
    MH: { save: noop, uid: () => 'u1', emit: noop, state: { showComposerPermButton: false, compose: cs } },
    local: false,
    homeSpace: null,
    homeText: cs,
    homeDraft: {},
    opts: { sessionId: null },
    st: { target: { kind: 'agent', id: null }, skillNames: [], mcpServerNames: [], files: [], refs: [] },
    getSession: () => null,
    spaceOf: () => null,
    constrainToSpace: noop,
    renderAll: noop,
    emitTargetChanged: noop,
    input: { value: 'open draft text', focus: noop, disabled: false },
    historyCannotResume: () => false,
    piSelectionEpoch: 0,
    modelDiscoveryIntent: false,
    prefetchContextPolicyMeta: noop,
    hasComposerContent: (_, v) => Boolean(v),
    firstUsableAgent: () => settings.defaultEngine || 'codex',
    projectPathKey: (v) => String(v || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
    teamById: () => null,
    setError: noop,
    curMember: () => null
  };
  vm.runInNewContext(
    sliceBetween(source, '    if (!thread && !local && !homeSpace && !homeText.draft', '    /* ---------- 状态 ---------- */') +
    sliceBetween(source, '    function initState()', '    /* ---------- 结构 ---------- */') +
    sliceBetween(source, '    function setTarget(', '    let showMissing') +
    sliceBetween(source, '    function setProject(', '    function addMenu(') +
    'this.onSettings = ' + sliceBetween(source, "      MH.on('settings', () => {", "      MH.on('session', (s) => {").trim().slice("MH.on('settings', ".length, -2) +
    ';this.initState = initState; this.setProject = setProject; this.setTarget = setTarget;',
    env
  );

  // 1. Non-explicit null model/effort in cs.prefs no longer shadows defaultModel/defaultEffort
  env.initState();
  assert.equal(env.st.target.id, 'codex');
  assert.equal(env.st.model, 'gpt-5');
  assert.equal(env.st.effort, 'high');

  // 2. Selecting Beta project applies project.defaults.engine & executionMode
  env.setProject('/proj/beta');
  assert.equal(env.st.project, '/proj/beta');
  assert.equal(env.st.target.id, 'antigravity');
  assert.equal(env.st.mode, 'full');

  // 3. agentDefaults.antigravity.executionMode takes precedence over project.defaults.executionMode
  settings.agentDefaults.antigravity = { executionMode: 'project' };
  env.setProject('/proj/alpha');
  assert.equal(env.st.target.id, 'codex');
  env.setProject('/proj/beta');
  assert.equal(env.st.target.id, 'antigravity');
  assert.equal(env.st.mode, 'project');

  // 4. Explicit user agent selection is preserved across setProject
  env.setTarget({ kind: 'agent', id: 'claude' }, true);
  assert.equal(env.st.targetExplicit, true);
  env.setProject('/proj/alpha');
  assert.equal(env.st.target.id, 'claude');

  // 5. Untouched blank Home follows live settings defaultProject + defaultEngine once cs.project/cs.target are cleared
  env.input.value = '';
  delete cs.project;
  delete cs.target;
  delete cs.targetExplicit;
  cs.prefs = {};
  settings.defaultProject = '/proj/alpha';
  settings.defaultEngine = 'claude';
  env.onSettings();
  assert.equal(env.st.project, '/proj/alpha');
  assert.equal(env.st.target.id, 'claude');

  // 6. Verify /permissions Team Mode routing and stashed-draft team name helper exist in production composer.js
  assert.match(source, /if \(command\.name === 'permissions'\)[\s\S]{0,400}memberInfoMenu\(anchor, mem, '执行权限'\)/);
  assert.match(source, /function spaceLabelFor\(spaceId\)[\s\S]{0,200}SP\.byId\(spaceId\)/);
});

test('Electron native browser occlusion detects real overlays and observes .app > .body for Team Peek', () => {
  const source = readJs('panel.js');
  const presentSelectors = new Set();
  const observedTargets = [];
  let layoutCalls = [];

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; }
    observe(target, opts) { observedTargets.push({ target, opts }); }
    disconnect() {}
  }

  const fakeBody = { id: 'body' };
  const fakeAppBody = { id: 'app-body' };
  const fakeApp = { id: 'app' };

  const env = {
    document: {
      hidden: false,
      body: fakeBody,
      getElementById: (id) => (id === 'app' ? fakeApp : null),
      addEventListener: noop,
      querySelector: (sel) => {
        if (sel === '.app > .body') return fakeAppBody;
        for (const active of presentSelectors) {
          if (sel.includes(active)) return { selector: active };
        }
        return null;
      }
    },
    MutationObserver: FakeMutationObserver,
    MH: { menu: { isOpen: () => false } },
    P: { body: null, br: {} },
    visible: () => true,
    curTab: () => 'browser',
    nativeBrowserApi: () => ({
      browserLayout: (box) => layoutCalls.push(box),
      onBrowserState: noop
    }),
    nativeHostBound: false,
    lastNativeBox: { visible: true },
    nativeLayoutRaf: 0,
    browserRefreshTimers: new Map(),
    scheduleNativeBrowserLayout: () => {}
  };

  vm.runInNewContext(
    sliceBetween(source, '  function nativeBrowserOccluded()', '  async function loadBrowser(') +
    '\nthis.nativeBrowserOccluded = nativeBrowserOccluded; this.bindNativeBrowserHost = bindNativeBrowserHost;',
    env
  );

  assert.equal(env.nativeBrowserOccluded(), false);
  for (const sel of ['.palette-layer', '.pal-backdrop', '.imga-overlay', '.ws-peek', '.modal-back', '#notify-pop']) {
    presentSelectors.clear();
    presentSelectors.add(sel);
    assert.equal(env.nativeBrowserOccluded(), true, `Must detect overlay ${sel}`);
  }
  presentSelectors.clear();
  assert.equal(env.nativeBrowserOccluded(), false);

  env.bindNativeBrowserHost();
  assert.ok(observedTargets.some((o) => o.target === fakeBody && o.opts.childList === true), 'observes document.body');
  assert.ok(observedTargets.some((o) => o.target === fakeAppBody && o.opts.childList === true), 'observes .app > .body for .ws-peek');
  assert.ok(observedTargets.some((o) => o.target === fakeApp), 'observes #app');
});

test('Right-panel Side Chat honors M.settings.sendKey (enter vs ctrl-enter) and updates live on settings change', async () => {
  const source = readJs('panel-workspace.js');
  let submitted = 0;
  let settingsListener = null;
  let capturedHtml = '';
  const textarea = { placeholder: '', value: 'hello', onkeydown: null };
  const hintEl = { textContent: '' };
  const sendBtn = { disabled: false };
  const form = {
    querySelector: (sel) => (sel === 'textarea' ? textarea : sel === '.pw-side-hint' ? hintEl : sendBtn),
    requestSubmit: () => { submitted++; },
    onsubmit: null
  };
  const host = {
    querySelector: (sel) => (sel === 'form' ? form : sel === '.pw-transcript' ? { replaceChildren: noop } : null)
  };
  const M = { settings: { sendKey: 'ctrl-enter' }, applySessionPatch: () => null };
  const MH = {
    model: M,
    actions: {},
    api: { get: async () => null, stream: () => noop },
    esc,
    icon: () => '',
    tile: () => '',
    engineName: String,
    on: (evt, fn) => { if (evt === 'settings') settingsListener = fn; return noop; }
  };
  const sideSrc = sliceBetween(source, '  async function side(s) {', '    display(await get(s,url(s.id)));');
  const scope = { id: 's_side', sid: 's_main', host, controller: new AbortController() };
  const sideEnv = {
    M, MH, esc, current: scope,
    show: (_s, html) => { capturedHtml = html; },
    status: noop, run: noop, send: async () => {}
  };
  vm.runInNewContext(sideSrc + '\nreturn { form, input };\n}\nthis.runSide = side;', sideEnv);
  await sideEnv.runSide(scope);

  assert.match(capturedHtml, /Ctrl\+Enter 发送 · Enter 换行/);

  // Plain Enter must NOT submit in ctrl-enter mode
  let prevented = false;
  textarea.onkeydown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: () => { prevented = true; } });
  assert.equal(submitted, 0);
  assert.equal(prevented, false);

  // Ctrl+Enter submits in ctrl-enter mode
  textarea.onkeydown({ key: 'Enter', shiftKey: false, ctrlKey: true, metaKey: false, isComposing: false, preventDefault: () => { prevented = true; } });
  assert.equal(submitted, 1);
  assert.equal(prevented, true);

  // Live settings switch to 'enter' updates placeholder/hint and enables Enter submit (while respecting IME)
  M.settings.sendKey = 'enter';
  settingsListener();
  assert.equal(hintEl.textContent, 'Enter 发送 · Shift+Enter 换行');
  assert.match(textarea.placeholder, /Enter 发送/);

  // IME composing Enter must NOT submit
  textarea.onkeydown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: true, preventDefault: noop });
  assert.equal(submitted, 1);

  // Normal Enter submits
  textarea.onkeydown({ key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: noop });
  assert.equal(submitted, 2);
});

test('Image Annotator guards comment-pin Enter with IME composing and stops Escape propagation', () => {
  const source = readJs('image-annotator.js');
  assert.match(source, /if \(e\.key === 'Enter' && !e\.isComposing && e\.keyCode !== 229\)/);
  assert.match(source, /if \(e\.key === 'Escape'\) \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);/);
});

test('Voice input suppresses global shortcut inside overlays, unrelated inputs, or disabled composers, and matches hold keyup via e.code', () => {
  const source = readJs('voice-input.js');
  const winListeners = {};
  let activeOverlay = null;
  let activeElement = null;
  const composerInput = {
    nodeType: 1, tagName: 'TEXTAREA', isConnected: true, value: '', selectionStart: 0, selectionEnd: 0,
    addEventListener: noop, removeEventListener: noop, focus: noop, setSelectionRange: noop, dispatchEvent: noop
  };
  const otherInput = { nodeType: 1, tagName: 'INPUT' };
  let composerDisabled = false;
  let startedCount = 0;
  let toggledCount = 0;

  const makeEl = () => ({
    className: '', style: { setProperty: noop }, dataset: {}, hidden: false, isConnected: true,
    setAttribute: noop, removeAttribute: noop, addEventListener: noop, removeEventListener: noop,
    appendChild: noop, remove: noop, querySelector: () => null, classList: { toggle: noop, add: noop, remove: noop }
  });

  const MH = {
    emit: noop,
    on: () => noop,
    toast: noop,
    icon: () => '',
    api: { get: async () => ({}), post: async () => ({}) }
  };
  const env = {
    window: {
      MH,
      addEventListener: (evt, fn) => { (winListeners[evt] ||= []).push(fn); },
      removeEventListener: noop,
      navigator: { mediaDevices: { getUserMedia: async () => { startedCount++; throw new Error('stop'); } } }
    },
    document: {
      createElement: makeEl,
      querySelector: (sel) => (activeOverlay && sel.includes(activeOverlay) ? { cls: activeOverlay } : null),
      get activeElement() { return activeElement; }
    },
    navigator: { mediaDevices: { getUserMedia: async () => { startedCount++; throw new Error('stop'); } } },
    setTimeout: () => 0,
    clearTimeout: noop,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: noop,
    console
  };
  vm.runInNewContext(source, env);

  const slot = makeEl();
  const inst = env.window.MH.voiceInput.mount({
    slotEl: slot,
    input: composerInput,
    isDisabled: () => composerDisabled
  });
  const origToggle = inst.toggle;
  const origStart = inst.start;
  inst.toggle = () => { toggledCount++; };
  inst.start = () => { startedCount++; };
  env.window.MH.voiceInput.setSnapshot({
    config: { enabled: true, triggerMode: 'toggle', shortcut: 'Ctrl+Shift+V' }
  });

  const fireKeydown = (e) => (winListeners.keydown || []).forEach((fn) => fn(Object.assign({
    key: 'v', code: 'KeyV', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false,
    repeat: false, isComposing: false, preventDefault: noop, stopPropagation: noop
  }, e)));

  // 1. Suppressed inside modal/palette/annotator overlay
  for (const ov of ['.modal-back', '.palette-layer', '.imga-overlay']) {
    activeOverlay = ov;
    fireKeydown({ target: composerInput });
    assert.equal(toggledCount, 0, `Voice shortcut must be suppressed when ${ov} is open`);
  }
  activeOverlay = null;

  // 2. Suppressed when typing in an unrelated input
  activeElement = otherInput;
  fireKeydown({ target: otherInput });
  assert.equal(toggledCount, 0, 'Voice shortcut must be suppressed in unrelated <input>');

  // 3. Suppressed when composer is disabled
  activeElement = composerInput;
  composerDisabled = true;
  fireKeydown({ target: composerInput });
  assert.equal(toggledCount, 0, 'Voice shortcut must be suppressed when target composer is disabled');

  // 4. Fires cleanly when enabled, no overlay, focused on composer input
  composerDisabled = false;
  fireKeydown({ target: composerInput });
  assert.equal(toggledCount, 1, 'Voice shortcut triggers when target composer is enabled and unobstructed');

  // 5. Hold mode keyup matches via e.code === 'KeyV' even when macOS Option+V sends e.key === '√'
  env.window.MH.voiceInput.setSnapshot({
    config: { enabled: true, triggerMode: 'hold', shortcut: 'Alt+V' }
  });
  fireKeydown({ key: '√', code: 'KeyV', altKey: true, ctrlKey: false, shiftKey: false, target: composerInput });
  assert.equal(startedCount, 1);
  // Keyup with e.key === '√' and e.code === 'KeyV' releases holdKeyActive cleanly
  (winListeners.keyup || []).forEach((fn) => fn({ key: '√', code: 'KeyV' }));
  // Re-pressing Alt+V triggers start again (proving holdKeyActive was cleared by e.code match!)
  fireKeydown({ key: '√', code: 'KeyV', altKey: true, ctrlKey: false, shiftKey: false, target: composerInput });
  assert.equal(startedCount, 2);

  inst.toggle = origToggle;
  inst.start = origStart;
  inst.destroy();
});

test('Project Settings enables Follow Global for engine & mode, clears defaults cleanly, and isolates compose cache to matching project', async () => {
  const source = readJs('view-settings.js');
  const projPatches = [];
  const emitted = [];
  const settings = { defaultEngine: 'codex', executionMode: 'project', defaultProject: '/proj/alpha', agentDefaults: {} };
  const projects = [
    { id: 'p_alpha', path: '/proj/alpha', label: 'Alpha', defaults: { engine: 'claude', executionMode: 'full' } },
    { id: 'p_beta', path: '/proj/beta', label: 'Beta', defaults: { engine: 'antigravity', executionMode: 'full' } }
  ];
  const composeState = {
    project: '/proj/alpha',
    target: { kind: 'agent', id: 'claude' },
    prefs: {
      claude: { model: null, mode: 'full', modeExplicit: false },
      antigravity: { model: null, mode: 'full', modeExplicit: false }
    }
  };
  const M = {
    settings,
    projects,
    connections: [
      { id: 'codex', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } },
      { id: 'claude', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } },
      { id: 'antigravity', enabled: true, found: true, capabilities: { executionModes: ['project', 'full'] } }
    ],
    connection: (id) => M.connections.find((c) => c.id === id) || null,
    agents: () => M.connections.map((c) => ({ id: c.id, name: c.id, state: 'ok', enabled: true })),
    project: (p) => projects.find((x) => x.path === p) || null,
    normPath: (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
    normalizeExecutionMode: (eng, m) => eng === 'dsh' ? 'native' : (m === 'full' ? 'full' : 'project'),
    executionModes: () => ['project', 'full'],
    async patchProject(id, body) {
      projPatches.push({ id, body: JSON.parse(JSON.stringify(body)) });
      const p = projects.find((x) => x.id === id);
      if (p && body.defaults) {
        if (Object.hasOwn(body.defaults, 'engine')) p.defaults.engine = body.defaults.engine;
        if (Object.hasOwn(body.defaults, 'executionMode')) p.defaults.executionMode = body.defaults.executionMode;
      }
      return p;
    }
  };
  const MH = {
    model: M, actions: {}, views: {},
    state: { compose: composeState, theme: 'light', density: 'comfortable', motion: 'system', accent: 'ember' },
    save: noop, on: () => noop, emit: (evt, data) => emitted.push({ evt, data }), toast: noop, go: noop,
    esc, icon: () => '', sym: () => '', tile: () => '',
    basename: (p) => String(p || '').split(/[\\/]/).pop(),
    engineName: (e) => e, modeLabel: (m) => m === 'full' ? '完全访问' : '请求批准', effortLabel: (e) => e,
    MODE_INFO: {
      project: { label: '请求批准', desc: '写操作前询问', short: '请求批准', icon: 'shield' },
      full: { label: '完全访问', desc: '直接执行', short: '完全访问', icon: 'unlock' }
    },
    api: { get: async () => ({}) }, menu: { open: noop }
  };
  const env = { window: { MH }, document: { documentElement: { dataset: {} } }, console, setTimeout: noop, clearTimeout: noop, requestAnimationFrame: noop, cancelAnimationFrame: noop, Promise };
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, 'window.h = { PICK, settled: () => queue }; })();'), env);
  const { PICK, settled } = env.window.h;
  const flush = async () => { await settled(); await new Promise((r) => setImmediate(r)); };

  // 1. Both PICK.engine and PICK.mode expose enabled "跟随全局设置" for projects with existing defaults
  const engMenuB = PICK.engine({ dataset: { scope: 'project', id: 'p_beta' } });
  const followEngB = engMenuB.items.find((i) => i.value === null);
  assert.ok(followEngB && !followEngB.disabled, 'PICK.engine Follow Global must be enabled when project engine is set');
  assert.equal(followEngB.desc, '使用「通用」里的默认智能体');

  const modeMenuB = PICK.mode({ dataset: { scope: 'project', id: 'p_beta' } });
  const followModeB = modeMenuB.items.find((i) => i.value === null);
  assert.ok(followModeB && !followModeB.disabled, 'PICK.mode Follow Global must be enabled when project executionMode is set');

  // 2. Clearing Project B's mode submits { defaults: { executionMode: null } } and does NOT touch Project A's compose cache
  modeMenuB.onSelect(null);
  await flush();
  assert.deepEqual(projPatches.at(-1), { id: 'p_beta', body: { defaults: { executionMode: null } } });
  assert.equal(projects[1].defaults.engine, 'antigravity');
  assert.equal(projects[1].defaults.executionMode, null);
  assert.deepEqual(composeState.target, { kind: 'agent', id: 'claude' }, 'editing Project B must not clear Project A target');
  assert.equal(composeState.prefs.claude.mode, 'full', 'editing Project B must not clear Project A mode cache');

  // 3. Clearing Project B's engine submits { defaults: { engine: null, executionMode: null } }
  engMenuB.onSelect(null);
  await flush();
  assert.deepEqual(projPatches.at(-1), { id: 'p_beta', body: { defaults: { engine: null, executionMode: null } } });
  assert.equal(projects[1].defaults.engine, null);
  assert.equal(projects[1].defaults.executionMode, null);
  assert.deepEqual(composeState.target, { kind: 'agent', id: 'claude' });

  // 4. Clearing Project A's engine (matching active compose project) clears non-explicit target & mode, while preserving explicit choices
  const engMenuA = PICK.engine({ dataset: { scope: 'project', id: 'p_alpha' } });
  engMenuA.onSelect(null);
  await flush();
  assert.equal(composeState.target, undefined);
  assert.equal(composeState.prefs.claude.mode, undefined);
  assert.ok(emitted.some((e) => e.evt === 'prefs:global-defaults' && e.data.field === 'projectDefaults' && e.data.projectId === 'p_alpha'));

  // 5. Explicit user choices on active project are NEVER cleared when project defaults change
  projects[0].defaults = { engine: 'claude', executionMode: 'full' };
  composeState.target = { kind: 'agent', id: 'antigravity' };
  composeState.targetExplicit = true;
  composeState.prefs.claude = { model: null, mode: 'full', modeExplicit: true };
  PICK.engine({ dataset: { scope: 'project', id: 'p_alpha' } }).onSelect(null);
  await flush();
  assert.deepEqual(composeState.target, { kind: 'agent', id: 'antigravity' }, 'explicit target must be preserved');
  assert.equal(composeState.prefs.claude.mode, 'full', 'explicit mode must be preserved');
});

test('Home composer immediately falls back on cleared project defaults (hidden & visible perm button), preserves manual picks, and ignores other projects', () => {
  const source = readJs('composer.js');
  for (const showPermButton of [false, true]) {
    const projects = [
      { id: 'p_alpha', path: '/proj/alpha', label: 'Alpha', defaults: { engine: 'claude', executionMode: 'full' } },
      { id: 'p_beta', path: '/proj/beta', label: 'Beta', defaults: { engine: 'antigravity', executionMode: 'full' } }
    ];
    const settings = { defaultEngine: 'codex', executionMode: 'project', defaultProject: '/proj/beta', agentDefaults: {} };
    const cs = { draft: '', project: '/proj/beta', prefs: {} };
    const M = {
      projects,
      settings,
      agents: () => [{ id: 'codex', state: 'ok' }, { id: 'claude', state: 'ok' }, { id: 'antigravity', state: 'ok' }],
      project: (p) => projects.find((x) => x.path === p) || null,
      normalizeExecutionMode: (e, m) => e === 'dsh' ? 'native' : (m === 'full' ? 'full' : 'project'),
      executionModes: () => ['project', 'full'],
      piBindingLocked: () => false,
      loadGit: noop,
      loadModels: noop,
      loadModelSources: async () => []
    };
    const env = {
      cs, thread: false, threadChoices: new Map(), M,
      MH: { save: noop, uid: () => 'u2', emit: noop, state: { showComposerPermButton: showPermButton, compose: cs } },
      local: false, homeSpace: null, homeText: cs, homeDraft: {},
      opts: { sessionId: null },
      el: { isConnected: true },
      st: { target: { kind: 'agent', id: null }, targetExplicit: false, projectExplicit: false, modelExplicit: false, effortExplicit: false, modeExplicit: false, skillNames: [], mcpServerNames: [], files: [], refs: [] },
      getSession: () => null, spaceOf: () => null, constrainToSpace: noop, renderAll: noop, emitTargetChanged: noop,
      input: { value: '', focus: noop, disabled: false },
      historyCannotResume: () => false, piSelectionEpoch: 0, modelDiscoveryIntent: false, prefetchContextPolicyMeta: noop,
      hasComposerContent: (_, v) => Boolean(v),
      firstUsableAgent: () => settings.defaultEngine || 'codex',
      projectPathKey: (v) => String(v || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase(),
      teamById: () => null, setError: noop, curMember: () => null
    };
    const defaultsHandler = sliceBetween(source, "      MH.on('prefs:global-defaults', (ev) => {", "      MH.on('integrations:changed', () => {")
      .trim()
      .slice("MH.on('prefs:global-defaults', ".length, -2);
    vm.runInNewContext(
      sliceBetween(source, '    if (!thread && !local && !homeSpace && !homeText.draft', '    /* ---------- 状态 ---------- */') +
      sliceBetween(source, '    function initState()', '    /* ---------- 结构 ---------- */') +
      sliceBetween(source, '    function setTarget(', '    let showMissing') +
      sliceBetween(source, '    function setProject(', '    function addMenu(') +
      'this.onGlobalDefaults = ' + defaultsHandler + ';' +
      'this.initState = initState; this.persistChoice = persistChoice; this.setTarget = setTarget; this.setProject = setProject;',
      env
    );

    // Mount on Project B -> picks Antigravity + full; persistChoice records non-explicit modeExplicit:false
    env.initState();
    env.persistChoice();
    assert.equal(env.st.target.id, 'antigravity');
    assert.equal(env.st.mode, 'full');
    assert.equal(env.st.modeExplicit, false);

    // 1. Editing Project A (different project) must NOT touch Project B composer
    projects[0].defaults = { engine: null, executionMode: null };
    env.onGlobalDefaults({ field: 'projectDefaults', projectId: 'p_alpha' });
    assert.equal(env.st.target.id, 'antigravity', `showPermButton=${showPermButton}: unrelated project edit must not change target`);
    assert.equal(env.st.mode, 'full', `showPermButton=${showPermButton}: unrelated project edit must not change mode`);

    // 2. Clearing only Project B's executionMode -> falls back to global 'project' even when showPermButton === true!
    projects[1].defaults.executionMode = null;
    env.onGlobalDefaults({ field: 'projectDefaults', projectId: 'p_beta' });
    assert.equal(env.st.target.id, 'antigravity');
    assert.equal(env.st.mode, 'project', `showPermButton=${showPermButton}: cleared project executionMode must fall back to global`);

    // 3. Clearing Project B's engine -> falls back to global defaultEngine ('codex') + global 'project'
    projects[1].defaults.engine = null;
    env.onGlobalDefaults({ field: 'projectDefaults', projectId: 'p_beta' });
    assert.equal(env.st.target.id, 'codex', `showPermButton=${showPermButton}: cleared project engine must fall back to defaultEngine`);
    assert.equal(env.st.mode, 'project');

    // 4. Manual engine pick (targetExplicit) and manual permission pick (modeExplicit) are preserved!
    projects[1].defaults = { engine: 'antigravity', executionMode: 'full' };
    env.setTarget({ kind: 'agent', id: 'claude' }, true);
    env.st.mode = 'full';
    env.st.modeExplicit = true;
    env.persistChoice();
    projects[1].defaults = { engine: null, executionMode: null };
    env.onGlobalDefaults({ field: 'projectDefaults', projectId: 'p_beta' });
    assert.equal(env.st.target.id, 'claude', `showPermButton=${showPermButton}: manual targetExplicit must be preserved`);
    assert.equal(env.st.mode, 'full', `showPermButton=${showPermButton}: manual modeExplicit must be preserved`);
    assert.equal(env.st.modeExplicit, true);
  }
});

