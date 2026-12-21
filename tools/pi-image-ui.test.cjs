'use strict';
const {test} = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function fixture(file, helpers, model = {}) {
  const MH = {model, esc: value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])), icon: () => '', engineName: id => id};
  const context = vm.createContext({window: {MH}, URL, AbortController});
  const source = fs.readFileSync(path.join(__dirname, '../v05/js/', file), 'utf8');
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, `window.helpers = {${helpers}}; })();`), context);
  return context.window.helpers;
}
const plain = value => JSON.parse(JSON.stringify(value));
test('source editor round-trips explicit image input and auto-recognizes multimodal models', () => {
  const h = fixture('view-model-sources.js', 'buildDraft,modelRow,render,inferCatalogInput');
  const values = {name:'Fixture', kind:'openai-compatible', api:'openai-completions', baseUrl:'https://example.invalid/v1', topology:'unknown'};
  assert.deepEqual(plain(h.buildDraft(values, [{id:'vision', input:['text','image']}, {id:'plain', input:['text']}]).models), [
    {id:'vision', name:'vision', input:['text','image']}, {id:'plain', name:'plain', input:['text']}
  ]);
  assert.match(h.modelRow({id:'vision', input:['text','image']}), /data-ms-model-image[^>]* checked/);
  assert.doesNotMatch(h.modelRow({id:'unknown'}), /data-ms-model-image[^>]* checked/);
  assert.deepEqual(plain(h.inferCatalogInput({id:'gpt-5.4'})), {input:['text','image']});
  assert.deepEqual(plain(h.inferCatalogInput({id:'claude-sonnet-4-6'})), {input:['text','image']});
  assert.deepEqual(plain(h.inferCatalogInput({id:'unknown'})), {});
  assert.match(h.render(), /自动识别图片输入能力/);
});
test('composer checks each selected Pi model and uses declared image capability for each team member', () => {
  let transport = true;
  const source = {id:'fixture', models:[{id:'vision',input:['text','image']}, {id:'plain',input:['text']}, {id:'gpt-5.4',input:['text','image']}]};
  const team = {id:'team', steps:[{engine:'pi', model:'vision', sourceConnectionId:source.id}, {engine:'pi', model:'plain', sourceConnectionId:source.id}]};
  const h = fixture('composer.js', 'imageInputState,supportsImage,imageProblem', {settings:{}, connection: () => ({capabilities:{image:transport}}), modelSource: () => source, modelInfo: () => null, teams: () => [team]});
  assert.equal(h.supportsImage('pi','vision',source.id),true);
  assert.equal(h.supportsImage('pi','gpt-5.4',source.id),true);
  assert.equal(h.imageInputState('pi','gpt-5.4',source.id).reason, null);
  assert.equal(h.supportsImage('pi','plain',source.id),false);
  assert.match(h.imageProblem({kind:'team',id:team.id}), /仅文字/);
  team.steps[1].model='vision'; assert.equal(h.imageProblem({kind:'team',id:team.id}), '');
  transport=false; assert.equal(h.supportsImage('pi','vision',source.id),false);
});

test('missing source metadata falls back only to the exact source catalog and allows explicit attempt for unknown Pi models', () => {
  const sources = {a:{id:'a',models:[{id:'same'}]},b:{id:'b',models:[{id:'same'}]}};
  const h = fixture('composer.js', 'imageInputState,supportsImage,imageProblem', {
    connection:()=>({capabilities:{image:true}}), modelSource:id=>sources[id],
    modelInfo:(engine,model,id)=>id==='a'&&model==='same'?{id:'same',input:['text','image']}:null
  });
  assert.equal(h.supportsImage('pi','same','a'), true);
  assert.equal(h.imageInputState('pi','same','a').verified, true);
  assert.equal(h.supportsImage('pi','same','b'), true);
  assert.equal(h.imageInputState('pi','same','b').verified, false);
  assert.equal(h.imageInputState('pi','same','b').reason,'unknown');
  assert.equal(h.imageProblem({kind:'agent',id:'pi'},'same','b'),'');
  sources.a.models[0].input=['text'];
  assert.equal(h.supportsImage('pi','same','a'), false);
  assert.equal(h.imageInputState('pi','same','a').reason,'text-only');
  assert.match(h.imageProblem({kind:'agent',id:'pi'},'same','a'),/仅文字/);
});
test('transport disabled is distinguished from unknown model and wins over legacy nested flag', () => {
  let caps = {image:false,promptCapabilities:{image:true}};
  const h = fixture('composer.js', 'imageInputState,imageProblem', {connection:()=>({capabilities:caps}),modelSource:()=>({models:[{id:'m'}]}),modelInfo:()=>null});
  assert.equal(h.imageInputState('pi','m','s').reason,'transport');
  assert.match(h.imageProblem({kind:'agent',id:'pi'},'m','s'),/后端尚未接通图片传输/);
  caps={image:true};
  assert.equal(h.imageProblem({kind:'agent',id:'pi'},'m','s'),'');
  assert.equal(h.imageInputState('pi','m','s').supported,true);
  assert.equal(h.imageInputState('pi','m','s').verified,false);
  assert.equal(h.imageInputState('pi','m','s').reason,'unknown');
});
test('Antigravity image rejection names the MH limitation and preserves capability gating', () => {
  let image = false;
  const h = fixture('composer.js', 'imageInputState,imageProblem', {connection:()=>({capabilities:{image}})});
  const problem = h.imageProblem({kind:'agent',id:'antigravity'}, 'vision');
  assert.match(problem, /彗心尚未接通 Antigravity 图片输入/);
  assert.match(problem, /图片未发送给模型/);
  assert.match(problem, /Codex/);
  assert.doesNotMatch(problem, /模型不支持图片|重新配置|当前后端未接通/);
  image = true;
  assert.equal(h.imageProblem({kind:'agent',id:'antigravity'}, 'vision'), '');
});
test('disabled or unregistered sources cannot borrow unrelated catalog image support', () => {
  let source={enabled:false,models:[{id:'m',input:['text','image']}]};
  const h=fixture('composer.js','imageInputState',{connection:()=>({capabilities:{image:true}}),modelSource:()=>source,modelInfo:()=>({input:['text','image']})});
  assert.equal(h.imageInputState('pi','m','s').reason,'selection');
  source={models:[]}; assert.equal(h.imageInputState('pi','m','s').reason,'selection');
});
test('team image errors identify the exact member instead of blaming every Pi model', () => {
  const h=fixture('composer.js','imageProblem',{connection:()=>({capabilities:{image:true}}),modelSource:()=>({models:[{id:'yes',input:['text','image']},{id:'no',input:['text']}]}),modelInfo:()=>null,teams:()=>[{id:'t',steps:[{engine:'pi',model:'yes',sourceConnectionId:'s'},{engine:'pi',model:'no',sourceConnectionId:'s'}]}]});
  const error=h.imageProblem({kind:'team',id:'t'});
  assert.match(error,/第 2 位成员/);assert.doesNotMatch(error,/第 1 位成员/);
  assert.match(error,/仅文字/);
});

test('untouched unchecked source checkbox preserves unknown; explicit uncheck records text-only',()=>{
 const src=fs.readFileSync(path.join(__dirname,'../v05/js/view-model-sources.js'),'utf8');
 const inputs=[{checked:false,dataset:{msImageExplicit:'false'}},{checked:false,dataset:{msImageExplicit:'true'}},{checked:true,dataset:{msImageExplicit:'false'}}];
 const rows=inputs.map((input,i)=>({querySelector:q=>q==='[data-ms-model-image]'?input:{value:`m${i}`}}));
 const context={root:{querySelectorAll:()=>rows}};
 vm.runInNewContext(src.match(/function manualModels\(\) \{[^\n]+/)[0]+';globalThis.result=manualModels();',context);
 assert.equal(Object.hasOwn(context.result[0],'input'),false);
 assert.deepEqual(plain(context.result[1].input),['text']);assert.deepEqual(plain(context.result[2].input),['text','image']);
});

test('composer does not render defensive capability disclaimer banner under attached images', () => {
  const src = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
  assert.doesNotMatch(src, /该模型未提供图片能力声明/);
});
