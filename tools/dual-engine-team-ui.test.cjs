'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const plain = x => JSON.parse(JSON.stringify(x));
function fixture() {
  const sources = [{ id:'a',name:'Writer source',revision:2,models:[{id:'write-model',name:'Writer'}] },{ id:'b',name:'Reviewer source',revision:4,models:[{id:'review-model',name:'Reviewer'}] }];
  const team = {id:'team',name:'Two Pi',steps:[
    {engine:'pi',role:'实现',executionMode:'project',sourceConnectionId:'a',sourceConnectionRevision:2,model:'write-model',instruction:'implement'},
    {engine:'pi',role:'审查',executionMode:'read-only',sourceConnectionId:'b',sourceConnectionRevision:4,model:'review-model',instruction:'review'},
  ]};
  const calls=[],toasts=[]; let modal,guarantee='controlled_tools';
  const M = { modelSources:sources, models:{pi:{models:[{id:'GLOBAL_MODEL'}]}},projects:[{path:'D:/fixture',label:'Fixture'}],
    modelSource:id=>M.modelSources.find(s=>s.id===id),loadModelSources:async()=>M.modelSources,capabilities:()=>({restrictionGuarantee:guarantee}),
    teams:()=>[team],task:()=>null,session:()=>null,modelInfo:()=>null,
    createSession:async body=>{calls.push({op:'session',body:plain(body)});return{id:'parent'};},
    createWorkflow:async body=>{calls.push({op:'workflow',body:plain(body)});return{id:'wf',reviewLoop:{maxRounds:body.reviewLoop.maxRounds,isolatedSessions:true}};},
    workflowAction:async(id,op)=>calls.push({op,id}),patchSettings:async body=>calls.push({op:'settings',body:plain(body)}),
  };
  const MH={model:M,actions:{'new-task':()=>calls.push({op:'new-task'})},views:{},state:{compose:{}},esc:x=>String(x??''),engineName:x=>x,icon:()=>'',sym:()=>'',on:()=>()=>{},save(){},go(){},toast:x=>toasts.push(x),modal:x=>{modal=x;}};
  let code=fs.readFileSync(path.join(__dirname,'../v05/js/view-teams.js'),'utf8');
  code=code.replace('  function effortItems(s) {','  T.testModelItems = modelItems;\n  function effortItems(s) {').replace('  function stepModal(o) {','  T.testStepModal = stepModal;\n  function stepModal(o) {');
  code=code.replace('  async function repairStepModel(', '  T.testRepairStepModel = repairStepModel;\n  async function repairStepModel(');
  vm.runInNewContext(code,{window:{MH},document:{addEventListener(){}},console},{filename:'view-teams.js'});
  function mount() {
    const nodes={};const values={'#tm-loop-project':'D:/fixture','#tm-loop-goal':'Implement and review','#tm-loop-rounds':'2'};
    const get=selector=>nodes[selector]||(nodes[selector]={value:values[selector]||'',disabled:false,hidden:false,textContent:'',handlers:{},addEventListener(k,fn){this.handlers[k]=fn;}});
    modal.onMount({isConnected:true,querySelector:get},()=>calls.push({op:'close'}));
    return {get,submit:()=>get('[data-loop-create]').handlers.click()};
  }
  return {M,MH,T:MH._teams,team,calls,toasts,mount,get modal(){return modal;},setGuarantee:x=>{guarantee=x;}};
}
function rejectedWorkflowFixture(bound) {
  const f = fixture(), calls = [];
  const member = {id:'reviewer', engine:'codex', model:'unavailable', executionMode:'read-only'};
  const space = {id:'space',members:[member]}, step = {id:'target',engine:'codex',executionMode:'read-only',
    memberId:bound ? member.id : null, memberSpaceId:bound ? space.id : null, taskId:'attempt',status:'failed',model:'unavailable'};
  const workflow = {id:'wf',sessionId:'thread',status:'paused',steps:[{id:'first',status:'completed'},step]};
  f.M.workflow = () => workflow;
  f.M.session = () => ({spaceId:space.id,project:'D:/fixture'});
  f.M.loadModels = async () => ({models:[{id:'visible'}, {id:'unavailable'}, {id:'hidden',hidden:true}, {id:'disallowed'}]});
  f.MH.msg = {codexModelRejected: row => row.status === 'failed'};
  f.MH.spaces = {byId: () => space, modelAllowed: (_sp, row) => row.model !== 'disallowed'};
  f.M.workflowStep = async (id, index, op, body) => {
    calls.push({id,index,op,body:plain(body)});
    workflow.steps[index] = {...workflow.steps[index], ...body,status:'pending',taskId:null};
    return {workflow};
  };
  return {...f,workflow,space,step,calls,open:() => f.T.testRepairStepModel(workflow, step, 1, {isConnected:true})};
}
test('team template only disables a saved Codex model on exact directory evidence and hides pending choices', () => {
  const f = fixture(), step = {engine:'codex',model:'previous'};
  let cat = {status:'ready',models:[{id:'current'}]};
  f.M.modelCatalog = () => cat;
  f.M.codexModelSelectionIssue = () => '当前目录未列出';
  assert.equal(f.T.testModelItems(step).find(item => item.id === 'previous').disabled,true);
  f.M.codexModelSelectionIssue = () => '';
  assert.equal(f.T.testModelItems(step).find(item => item.id === 'previous').disabled,false);
  cat = {...cat, identityVerification:'pending'};
  const pending = f.T.testModelItems(step);
  assert.equal(pending.some(item => item.id === 'current' || item.id === 'previous'),false);
  assert.ok(pending.some(item => item.id === '__default' && !item.disabled));
});
test('failed Codex workflow explicitly updates its bound member before patching only the failed step', async () => {
  const f = rejectedWorkflowFixture(true);
  f.MH.spaces.pickMemberModels = async (sid, ids, project, opts) => {
    assert.deepEqual([sid,plain(ids),project,plain(opts)], ['space',['reviewer'],'D:/fixture',{excludedModel:'unavailable'}]);
    f.space.members[0] = {...f.space.members[0],model:null};
    return {ok:true, space:f.space};
  };
  await f.open();
  assert.deepEqual(f.calls,[{id:'wf',index:1,op:'patch',body:{model:null,effort:null}}]);
  assert.equal(f.workflow.steps[1].memberId,'reviewer');
  assert.equal(f.workflow.steps[0].status,'completed');
  assert.equal(f.workflow.status,'paused');
});
test('unbound Codex workflow offers allowed alternatives and validates the failed attempt when saving', async () => {
  const f = rejectedWorkflowFixture(false);
  let menu; f.MH.menu = {open:(_el, options) => { menu = options; }};
  await f.open();
  assert.deepEqual(plain(menu.items.map(item => item.model)), [null,'visible']);
  f.workflow.steps[1] = {...f.step,taskId:'another-attempt'};
  menu.onSelect(menu.items[1]); await new Promise(setImmediate);
  assert.equal(f.calls.length,0); assert.match(f.toasts.at(-1), /步骤状态已改变/);
  f.workflow.steps[1]=f.step;
  menu.onSelect(menu.items[1]); await new Promise(setImmediate);
  assert.equal(f.workflow.steps[1].model,'visible');
});
test('an undispatched Codex step can replace its model after preflight without a task or persisted error', async () => {
  const f = rejectedWorkflowFixture(false);
  f.workflow.status='idle';
  Object.assign(f.step,{status:'pending',taskId:null,error:''});
  f.MH.msg.codexModelRejected = () => false;
  let menu; f.MH.menu = {open:(_el, options) => { menu = options; }};
  await f.open();
  menu.onSelect(menu.items[0]); await new Promise(setImmediate);
  assert.deepEqual(f.calls, [{id:'wf',index:1,op:'patch',body:{model:null,effort:null}}]);
  assert.equal(f.workflow.status,'idle');
  assert.equal(f.workflow.steps[0].status,'completed');
});
test('same Pi roles require advertised read control; hints alone cannot enable review',()=>{
  const f=fixture();assert.equal(f.T.reviewLoopEligible(f.team),true);
  f.setGuarantee(undefined);assert.equal(f.T.reviewLoopEligible(f.team),false);
  f.setGuarantee('prompt_only');assert.equal(f.T.reviewLoopEligible(f.team),false);
  f.setGuarantee('native_policy');assert.equal(f.T.reviewLoopEligible(f.team),true);
  // User templates now use project, while the automatic reviewer dispatch
  // still explicitly requests read-only (covered by the workflow test below).
  f.team.steps[1].executionMode='project';assert.equal(f.T.reviewLoopEligible(f.team),true);
  f.team.steps[1].executionMode='full';assert.equal(f.T.reviewLoopEligible(f.team),false);
  f.team.steps[1].executionMode='project';
  f.M.capabilities=()=>({restrictionGuarantee:'controlled_tools',executionModes:['project']});
  assert.equal(f.T.reviewLoopEligible(f.team),false);
  f.setGuarantee('controlled_tools');
  assert.match(f.T.boundaryOf('read-only','pi').text,/不提供操作系统沙箱/);
});
test('team persistence retains each Pi source revision and model without global defaults',async()=>{
  const f=fixture();await f.T.writeTeams([f.team]);const steps=f.calls[0].body.teams[0].steps;
  assert.deepEqual(steps.map(s=>[s.sourceConnectionId,s.sourceConnectionRevision,s.model]),[['a',2,'write-model'],['b',4,'review-model']]);
  assert.equal(f.T.teamSourceProblem(f.team),'');
});
test('switching one role source clears only its model; menus contain only selected source models',()=>{
  const f=fixture();const [writer,reviewer]=f.team.steps;
  assert.deepEqual(plain(f.T.testModelItems(writer)).map(x=>x.id),['write-model']);
  assert.deepEqual(plain(f.T.testModelItems(reviewer)).map(x=>x.id),['review-model']);
  f.T.selectStepSource(writer,f.M.modelSources[1]);assert.equal(writer.model,null);assert.equal(writer.sourceConnectionRevision,4);
  assert.equal(reviewer.model,'review-model');assert.match(f.T.stepSourceProblem(writer),/选择模型/);
  assert.doesNotMatch(JSON.stringify(f.T.testModelItems(writer)),/GLOBAL_MODEL|__default/);
});
test('automatic Pi review sends distinct frozen role bindings and starts only after create',async()=>{
  const f=fixture();f.T.openReviewLoop(f.team);const form=f.mount();await form.submit();
  const wf=f.calls.find(x=>x.op==='workflow').body;
  assert.equal(wf.autoStart,false);assert.equal(wf.reviewLoop.maxRounds,2);
  assert.deepEqual(wf.steps.map(s=>[s.engine,s.sourceConnectionId,s.sourceConnectionRevision,s.model]),[['pi','a',2,'write-model'],['pi','b',4,'review-model']]);
  assert.equal(wf.steps[1].executionMode,'read-only');assert.equal(f.calls.filter(x=>x.op==='start').length,1);
  assert.equal(f.calls.find(x=>x.op==='session').body.sourceConnectionId,'a');
});
test('missing source or source-specific model blocks all automatic execution',async()=>{
  for (const mutate of [f=>delete f.team.steps[1].sourceConnectionId,f=>f.team.steps[1].model='write-model']) {
    const f=fixture();mutate(f);f.T.openReviewLoop(f.team);const form=f.mount();await form.submit();
    assert.equal(f.calls.length,0);assert.match(form.get('.field-error').textContent,/第 2 步/);
  }
});
test('source revision changed after opening modal cannot silently execute the new configuration',async()=>{
  const f=fixture();f.T.openReviewLoop(f.team);const form=f.mount();f.M.modelSources[1].revision=5;await form.submit();
  assert.equal(f.calls.length,0);assert.match(form.get('.field-error').textContent,/来源已更新/);
});
test('capability revoked or catalog unavailable before submit does not start work',async()=>{
  const f=fixture();f.T.openReviewLoop(f.team);const form=f.mount();f.setGuarantee('prompt_only');await form.submit();assert.equal(f.calls.length,0);
  f.setGuarantee('controlled_tools');f.M.loadModelSources=async()=>{throw Error('catalog unavailable');};await form.submit();assert.equal(f.calls.length,0);
});
test('ordinary team start refreshes sources and blocks missing model before opening composer',async()=>{
  const f=fixture();f.team.steps[1].model=null;await f.T.startWith('team');assert.equal(f.calls.length,0);assert.match(f.toasts[0],/第 2 步/);
  f.team.steps[1].model='review-model';await f.T.startWith('team');assert.equal(f.calls[0].op,'new-task');
  assert.deepEqual(plain(f.MH.state.compose.target),{kind:'team',id:'team'});
});
test('native Grok Codex review preserves original payload without Pi source fields',async()=>{
  const f=fixture();f.team.steps=[{engine:'grok',executionMode:'project',instruction:'implement'},{engine:'codex',executionMode:'read-only',instruction:'review'}];
  f.M.loadModelSources=async()=>{throw Error('must not load Pi sources');};f.T.openReviewLoop(f.team);await f.mount().submit();
  const wf=f.calls.find(x=>x.op==='workflow').body;assert.deepEqual(wf.steps.map(s=>s.engine),['grok','codex']);
  assert.equal('sourceConnectionId' in wf.steps[0],false);assert.equal(f.calls.filter(x=>x.op==='start').length,1);
});
test('ordinary workflow step form validates and returns its own Pi binding',async()=>{
  const f=fixture(),submitted=[];
  f.M.agents=()=>[{id:'pi',name:'Pi',state:'ok'}];f.MH.ENGINE_INFO={};
  f.MH.MODE_INFO={'read-only':{label:'Read',desc:'Read'},project:{label:'Project',desc:'Project'},full:{label:'Full',desc:'Full'}};
  f.T.testStepModal({title:'Step',engine:'pi',sourceConnectionId:'b',sourceConnectionRevision:4,model:'review-model',role:'审查',mode:'read-only',text:'review',ok:'Save',onOk:async body=>submitted.push(plain(body))});
  const values={'#tm-e-agent':'pi','#tm-e-source':'b','#tm-e-model':'review-model','#tm-e-role':'审查','#tm-e-text':'review','input[name="tm-e-mode"]:checked':'read-only'};
  const nodes={};const get=s=>nodes[s]||(nodes[s]={value:values[s]||'',hidden:false,disabled:false,textContent:'',innerHTML:'',handlers:{},addEventListener(k,fn){this.handlers[k]=fn;},focus(){}});
  const dlg={isConnected:true,querySelector:get,addEventListener(){}};
  f.modal.onMount(dlg,()=>{});await new Promise(setImmediate);
  get('#tm-e-model').value='write-model';await get('[data-ok]').handlers.click();
  assert.equal(submitted.length,0);assert.match(get('.field-error').textContent,/选择模型/);
  get('#tm-e-model').value='review-model';await get('[data-ok]').handlers.click();
  assert.equal(submitted[0].sourceConnectionId,'b');assert.equal(submitted[0].sourceConnectionRevision,4);assert.equal(submitted[0].model,'review-model');
});

function mountPiStep(f, mode) {
  const submitted = [];
  f.M.agents = () => [{ id: 'pi', name: 'Pi', state: 'ok' }, { id: 'codex', name: 'Codex', state: 'ok' }];
  f.MH.ENGINE_INFO = {};
  f.MH.MODE_INFO = { 'read-only': { label: 'Read', desc: 'Read' }, project: { label: 'Project', desc: 'Project' }, full: { label: 'Full', desc: 'Full' } };
  f.T.testStepModal({ title: 'Step', engine: 'pi', sourceConnectionId: 'b', sourceConnectionRevision: 4, model: 'review-model', role: '审查', mode, text: 'review', ok: 'Save', onOk: async body => submitted.push(plain(body)) });
  const values = { '#tm-e-agent': 'pi', '#tm-e-source': 'b', '#tm-e-model': 'review-model', '#tm-e-role': '审查', '#tm-e-text': 'review', 'input[name="tm-e-mode"]:checked': mode };
  const nodes = {};
  const get = selector => nodes[selector] || (nodes[selector] = { value: values[selector] || '', disabled: false, hidden: false, textContent: '', innerHTML: '', handlers: {}, addEventListener(kind, fn) { this.handlers[kind] = fn; }, focus() {} });
  f.modal.onMount({ isConnected: true, querySelector: get, addEventListener() {} }, () => {});
  return { get, submitted, submit: () => get('[data-ok]').handlers.click() };
}

test('legacy Pi full mode remains visible but cannot dispatch or silently downgrade', async () => {
  const f = fixture(); f.team.steps[0].executionMode = 'full';
  assert.match(f.T.teamSourceProblem(f.team), /Pi.*不支持完全访问/);
  assert.equal(f.T.cleanTeam(f.team).steps[0].executionMode, 'full');
  const form = mountPiStep(f, 'full'); await new Promise(setImmediate);
  assert.equal(form.get('input[name="tm-e-mode"][value="full"]').disabled, true);
  await form.submit();
  assert.equal(form.submitted.length, 0);
  assert.match(form.get('.field-error').textContent, /不支持完全访问/);
  assert.equal(form.get('input[name="tm-e-mode"]:checked').value, 'full');
  assert.equal(f.calls.length, 0);
});

test('Pi advertised execution modes disable unsupported project mode and revalidate submit', async () => {
  const f = fixture(); f.M.capabilities = engine => engine === 'pi' ? { restrictionGuarantee: 'controlled_tools', executionModes: ['read-only'] } : {};
  const form = mountPiStep(f, 'project'); await new Promise(setImmediate);
  assert.equal(form.get('input[name="tm-e-mode"][value="project"]').disabled, true);
  // Assert rendered choices, not a fake querySelector node for an absent option.
  assert.deepEqual(plain(f.T.modeOptions('pi')), ['project', 'full']);
  assert.doesNotMatch(f.modal.body, /name="tm-e-mode" value="read-only"/);
  await form.submit(); assert.equal(form.submitted.length, 0);
  assert.match(form.get('.field-error').textContent, /不支持这个执行方式/);
  form.get('#tm-e-agent').value = 'codex'; form.get('#tm-e-agent').handlers.change();
  assert.equal(form.get('input[name="tm-e-mode"][value="project"]').disabled, false);
  assert.equal(form.get('input[name="tm-e-mode"][value="full"]').disabled, false);
});

test('workflow step patch explicitly unbinds Pi source and account for native engines', () => {
  const f = fixture();
  const legacy = { engine: 'pi', sourceConnectionId: 'a', sourceConnectionRevision: 2, accountConnectionId: 'old-account' };
  const next = { ...legacy, engine: 'codex', ...plain(f.T.workflowStepBinding({ engine: 'codex' })) };
  assert.deepEqual(next, { engine: 'codex', sourceConnectionId: null, sourceConnectionRevision: null, accountConnectionId: null });
  assert.deepEqual(plain(f.T.workflowStepBinding({ engine: 'pi', sourceConnectionId: 'b', sourceConnectionRevision: 3 })), { sourceConnectionId: 'b', sourceConnectionRevision: 3, accountConnectionId: null });
  const fromNative = { engine: 'pi', accountConnectionId: 'local-native', ...plain(f.T.workflowStepBinding({ engine: 'pi', sourceConnectionId: 'b', sourceConnectionRevision: 3 })) };
  assert.equal(fromNative.accountConnectionId, null);
  assert.equal(fromNative.sourceConnectionRevision, 3);
  assert.deepEqual(plain(f.T.sourceBinding({ engine: 'codex' })), {});
});

function mountFrozenStep(f, frozen, members = [], personal = false) {
  const submitted = [], space = personal ? null : { id: 'sp_test', members };
  f.MH.spaces = { current: () => space, byId: () => space };
  f.M.session = () => ({ id: 'session', spaceId: space && space.id });
  f.M.agents = () => [{ id: 'pi', name: 'Pi', state: 'ok' }, { id: 'codex', name: 'Codex', state: 'ok' }];
  f.MH.ENGINE_INFO = {};
  f.MH.MODE_INFO = { 'read-only': { label: 'Read', desc: 'Read' }, project: { label: 'Project', desc: 'Project' }, full: { label: 'Full', desc: 'Full' } };
  f.T.testStepModal({ title: 'Frozen step', sessionId: 'session', frozenStep: frozen, memberId: frozen.memberId, engine: frozen.engine, sourceConnectionId: frozen.sourceConnectionId, sourceConnectionRevision: frozen.sourceConnectionRevision, model: frozen.model, role: frozen.role, mode: frozen.executionMode, text: frozen.text, ok: 'Save', onOk: async body => submitted.push(plain(body)) });
  const values = { '#tm-e-member': frozen.memberId || '', '#tm-e-agent': frozen.engine, '#tm-e-source': frozen.sourceConnectionId || '', '#tm-e-model': frozen.model || '', '#tm-e-role': frozen.role || '', '#tm-e-text': frozen.text };
  const nodes = {}, modes = [];
  function parseModes(html) {
    modes.length = 0;
    for (const tag of html.match(/<input[^>]*name="tm-e-mode"[^>]*>/g) || []) modes.push({ value: /value="([^"]*)"/.exec(tag)[1], checked: / checked/.test(tag), disabled: / disabled/.test(tag) });
  }
  parseModes(f.modal.body);
  const get = selector => {
    if (selector === 'input[name="tm-e-mode"]:checked') return modes.find(mode => mode.checked) || null;
    const mode = /^input\[name="tm-e-mode"\]\[value="([^"]*)"\]$/.exec(selector);
    if (mode) return modes.find(item => item.value === mode[1]) || null;
    if (!nodes[selector]) nodes[selector] = { value: values[selector] || '', hidden: false, disabled: false, textContent: '', handlers: {}, addEventListener(kind, fn) { this.handlers[kind] = fn; }, focus() {}, set innerHTML(html) { this.html = html; if (selector === '.tm-radios') parseModes(html); }, get innerHTML() { return this.html || ''; } };
    return nodes[selector];
  };
  f.modal.onMount({ isConnected: true, querySelector: get, querySelectorAll: selector => selector === 'input[name="tm-e-mode"]' ? modes : [] }, () => {});
  return { get, submitted, modes, space, submit: () => get('[data-ok]').handlers.click() };
}

function frozenPi(member = true) {
  return { id: 'step', memberId: member ? 'm_original' : null, memberSnapshot: member ? { memberId: 'm_original', name: 'Original reviewer', engine: 'pi', executionMode: 'read-only' } : null,
    engine: 'pi', model: 'review-model', sourceConnectionId: 'b', sourceConnectionRevision: 4, effort: 'low', executionMode: 'read-only', role: 'Review', text: 'Frozen instruction', status: 'pending' };
}

test('frozen member step opens with original identity and mode; text-only save sends no changed configuration', async () => {
  const f = fixture(), frozen = frozenPi();
  f.M.modelSources[1].revision = 5;
  const form = mountFrozenStep(f, frozen, [{ id: 'm_original', name: 'Renamed reviewer', engine: 'codex', model: 'new-model', executionMode: 'project' }]);
  await new Promise(setImmediate);
  assert.match(f.modal.body, /Original reviewer/); assert.doesNotMatch(f.modal.body, /Renamed reviewer/);
  assert.equal(form.get('#tm-e-agent').value, 'pi');
  assert.equal(form.get('input[name="tm-e-mode"]:checked').value, 'read-only');
  form.get('#tm-e-text').value = 'Edited instruction';
  await form.submit();
  assert.deepEqual(form.submitted, [{ patch: { role: 'Review', text: 'Edited instruction' } }]);
  assert.equal(frozen.executionMode, 'read-only'); assert.equal(frozen.sourceConnectionRevision, 4);
});

test('explicit permission edit on frozen no-member step sends only changed permission and preserves model binding', async () => {
  const f = fixture(), frozen = frozenPi(false), form = mountFrozenStep(f, frozen);
  await new Promise(setImmediate);
  assert.equal(form.get('input[name="tm-e-mode"]:checked').value, 'read-only');
  for (const mode of form.modes) mode.checked = mode.value === 'project';
  form.get('.tm-radios').handlers.change();
  await form.submit();
  assert.deepEqual(form.submitted, [{ patch: { role: 'Review', text: 'Frozen instruction', executionMode: 'project' } }]);
  assert.equal(frozen.memberSnapshot, null); assert.equal(frozen.model, 'review-model');
});

test('explicit member change resolves the newly selected member while preserving old step evidence', async () => {
  const f = fixture(), frozen = frozenPi();
  const member = { id: 'm_new', name: 'New member', engine: 'pi', sourceConnectionId: 'a', sourceConnectionRevision: 2, model: 'write-model', effort: 'high', executionMode: 'project' };
  const form = mountFrozenStep(f, frozen, [member]); await new Promise(setImmediate);
  form.get('#tm-e-member').value = 'm_new'; form.get('#tm-e-member').handlers.change();
  await new Promise(setImmediate); await form.submit();
  assert.equal(form.submitted.length, 1);
  assert.deepEqual(form.submitted[0].patch, { role: 'Review', text: 'Frozen instruction', memberId: 'm_new', model: 'write-model', effort: 'high', executionMode: 'project', sourceConnectionId: 'a', sourceConnectionRevision: 2 });
  assert.equal(frozen.memberId, 'm_original'); assert.equal(frozen.memberSnapshot.name, 'Original reviewer');
});

test('personal and team-owned frozen step definitions both allow full permission when engine supports it', async () => {
  const f = fixture();
  const frozen = { ...frozenPi(false), engine: 'codex', spaceId: null, executionMode: 'full', sourceConnectionId: null, sourceConnectionRevision: null };
  assert.equal(f.T.stepModeProblem(frozen), '');
  assert.equal(f.T.stepModeProblem({ ...frozen, spaceId: 'sp_test' }), '');
  // The session may have moved into a space after creation. Explicit original
  // personal ownership still controls this frozen definition's editor.
  const form = mountFrozenStep(f, frozen, [], false); await new Promise(setImmediate);
  assert.deepEqual(form.modes.map(mode => mode.value), ['project', 'full']);
  assert.equal(form.get('input[name="tm-e-mode"]:checked').value, 'full');
  assert.equal(form.get('input[name="tm-e-mode"][value="full"]').disabled, false);
  form.get('#tm-e-text').value = 'Updated personal instruction'; await form.submit();
  assert.deepEqual(form.submitted, [{ patch: { role: 'Review', text: 'Updated personal instruction' } }]);
  assert.equal(frozen.executionMode, 'full');
});
