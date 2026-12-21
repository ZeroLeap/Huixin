'use strict';
// Offline actual Markdown + message renderer. Synthetic structured tool paths only.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const plain=value=>JSON.parse(JSON.stringify(value));
function fixture() {
  const calls=[],esc=value=>String(value==null?'':value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const MH={esc,rich:esc,icon:()=>'',tile:()=>'',sym:()=>'',engineName:String,effortLabel:String,modeLabel:String,tokens:String,basename:value=>String(value).split('/').pop(),
    model:{settings:{autoCollapse:false},task:()=>null,modelInfo:()=>null,modelSource:()=>null}};
  const context=vm.createContext({window:{MH},URL,CSS:{escape:String}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../v05/js/markdown.js'),'utf8'),context);
  const markdown=MH.md.render;
  MH.md.render=(text,options)=>{calls.push({text,options});return markdown(text,options);};
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../v05/js/agent-view.js'),'utf8'),context);
  return {MH,calls,context,render:(m,s={id:'owner',project:'D:/repo'})=>MH.msg.agentHtml(m,{session:s,ui:{}})};
}
const read=(p,extra={})=>({id:'read',type:'read',status:'completed',locations:[{path:p}],...extra});
const message=(items,extra={})=>({id:'m',role:'agent',engine:'pi',status:'completed',project:'D:/repo',text:'`model.js`',execution:{items},...extra});
function textScope(f,text) { const call=f.calls.find(call=>call.text===text);assert.ok(call,'actual message Markdown render must be called');assert.ok(call.options.fileScope,'message-bound path evidence must be forwarded');return plain(call.options.fileScope); }

test('a short inline filename binds to the same-message confirmed full path without searching other messages',()=>{
  const f=fixture(),m=message([read('v05/js/model.js')]);
  const html=f.render(m,{id:'owner',project:'D:/repo',messages:[message([read('other/model.js')],{id:'older'})]});
  assert.deepEqual(textScope(f,m.text),{project:'D:/repo',paths:['v05/js/model.js'],complete:true});
  assert.match(html,/data-path="v05\/js\/model.js"/);assert.doesNotMatch(html,/data-file-resolve="basename"/);
  assert.match(html,/>model\.js<\/code>/);
});

test('all four legacy and chronological text/thought Markdown paths receive the same generation-bound file scope',()=>{
  const f=fixture(),s={id:'child',project:'D:/generated'},m=message([read('D:/generated/v05/js/model.js')],{project:'D:/generated'});
  m.execution.thoughts=[{text:'LEGACY_THOUGHT `model.js`'}];f.render(m,s);
  for(const text of [m.text,'LEGACY_THOUGHT `model.js`'])assert.deepEqual(textScope(f,text),{project:'D:/generated',paths:['v05/js/model.js'],complete:true});
  f.calls.length=0;m.status='streaming';m.execution.activity=[{id:'t',type:'thought',text:'NEW_THOUGHT `model.js`',sequence:1},{id:'x',type:'text',text:'NEW_TEXT `model.js`',phase:'commentary',sequence:2}];
  const html=f.render(m,s);
  for(const text of ['NEW_THOUGHT `model.js`','NEW_TEXT `model.js`'])assert.deepEqual(textScope(f,text),{project:'D:/generated',paths:['v05/js/model.js'],complete:true});
  assert.match(html,/data-file-owner="child" data-file-project="D:\/generated"/);assert.doesNotMatch(html,/D:\/new-owner-project\/v05/);
  f.calls.length=0;f.render(m,{...s,project:'D:/new-owner-project'});
  assert.deepEqual(textScope(f,'NEW_TEXT `model.js`'),{project:'D:/generated',paths:[],complete:false});
});

test('failed, running, private, escaped and unstructured guessed paths cannot become filename evidence',()=>{
  const f=fixture(),m=message([
    read('v05/js/model.js'),read('failed/model.js',{status:'failed'}),read('running/model.js',{status:'running'}),
    read('error/model.js',{error:{message:'FAILED'}}),read('outside/model.js',{locations:[{path:'D:/repo2/model.js'},{path:'../model.js'},{path:'https://example.invalid/model.js'}]}),
    read('private/model.js',{locations:[{path:'.ssh/model.js'},{path:'.env.local'},{path:'auth.json'},{path:'keys/private.key'},{path:'dir/\u0000model.js'}]}),
    read('nested/failed.js',{locations:[{path:'nested/failed.js',status:'failed'}]}),
    {id:'write',type:'write',status:'completed',files:[{path:'attempt/model.js',changeState:'attempted'}]},
    {id:'guess',type:'read',status:'completed',title:'guess/model.js',detail:'guess/model.js',output:'Wrote guess/model.js'},
  ]);
  const html=f.render(m);assert.deepEqual(textScope(f,m.text).paths,['v05/js/model.js']);
  const body=f.calls.find(call=>call.text===m.text);assert.ok(body.options.fileScope.paths.every(p=>!p.includes('guess')));assert.match(html,/data-path="v05\/js\/model.js"/);
});

test('mixed batch results use successful per-file reads even when the aggregate tool failed',()=>{
  const f=fixture(),m=message([{id:'batch',type:'read',name:'mh_read_files',status:'failed',error:{message:'one path failed'},
    locations:[{path:'v05/js/model.js'},{path:'wrong/model.js'}],readBatch:{requested:4,completed:2,failed:1,notStarted:1},
    reads:[{path:'v05/js/model.js',status:'completed'},{path:'docs/ok.md',status:'done'},{path:'wrong/model.js',status:'failed'},{path:'pending/model.js',status:'not_started'}]}]);
  const html=f.render(m);assert.deepEqual(textScope(f,m.text).paths,['v05/js/model.js','docs/ok.md']);assert.match(html,/data-path="v05\/js\/model.js"/);
});

test('unknown and genuinely ambiguous same-message names remain neutral while explicit full destinations stay clickable',()=>{
  for(const items of [[],[read('one/model.js'),read('two/model.js')]]) {
    const f=fixture(),m=message(items);const html=f.render(m);
    const rendered=f.MH.md.render(m.text,{fileScope:textScope(f,m.text)});
    assert.doesNotMatch(rendered,/data-action="th-open-file"/);assert.match(rendered,/>model\.js<\/code>/);
    assert.doesNotMatch(html,/data-file-resolve="basename"/);
    const explicit=f.MH.md.render('[model.js](v05/js/model.js)',{fileScope:textScope(f,m.text)});assert.match(explicit,/data-path="v05\/js\/model.js"/);
  }
});

test('scope budgets cannot hide a second matching filename and falsely establish uniqueness',()=>{
  const f=fixture(),paths=Array.from({length:513},(_,index)=>({path:index===512?'second/model.js':index===0?'first/model.js':`src/file-${index}.js`}));
  const m=message([read('',{locations:paths})]);f.render(m);const scope=textScope(f,m.text);assert.equal(scope.complete,false);assert.ok(scope.paths.length<=512);
  assert.doesNotMatch(f.MH.md.render('`model.js`',{fileScope:scope}),/data-action="th-open-file"/);
  const g=fixture(),batch=message([{id:'batch',type:'read',name:'mh_read_files',status:'completed',readBatch:{requested:2},reads:[{path:'first/model.js',status:'completed'}]}]);
  g.render(batch);assert.equal(textScope(g,batch.text).complete,false);
});

test('legacy tool records reuse only their structured terminal paths and missing owner scope stays unbound',()=>{
  const f=fixture(),m=message([],{tools:[{id:'legacy',kind:'read',status:'done',reads:[{path:'legacy/model.js'}]},{id:'guess',kind:'read',status:'done',detail:'guessed/model.js'}]});
  f.render(m);assert.deepEqual(textScope(f,m.text).paths,['legacy/model.js']);
  const g=fixture(),n=message([read('v05/js/model.js')]);g.render(n,{id:'owner'});assert.deepEqual(textScope(g,n.text),{project:'D:/repo',paths:[],complete:false});
});

test('missing message project cannot adopt the current owner project after a rebind',()=>{
  const f=fixture(),m=message([read('v05/js/model.js')]);delete m.project;f.render(m,{id:'owner',project:'D:/new-project'});
  assert.deepEqual(textScope(f,m.text),{project:'',paths:[],complete:false});
  const g=fixture(),n={...m,nativeRun:{project:'D:/repo'}};g.render(n);assert.deepEqual(textScope(g,n.text),{project:'D:/repo',paths:['v05/js/model.js'],complete:true});
});

test('explicit conflicting ownership and known directories are not verified files or a falsely unique scope',()=>{
  const f=fixture(),m=message([read('own/model.js'),read('foreign/model.js',{ownerSessionId:'other'}),
    read('dir/model.js',{name:'mh_list_directory'}),read('raw/model.js',{reads:[{path:'foreign-raw/model.js',ownerSessionId:'other'}],locations:[]})],{taskId:'task-own'});
  m.execution.items.push(read('foreign-task/model.js',{taskId:'task-other'}));f.render(m);
  const scope=textScope(f,m.text);assert.deepEqual(scope.paths,['own/model.js']);assert.equal(scope.complete,false);
  let before=f.MH.msg.sig(m);m.execution.items[0].project='D:/other';assert.notEqual(f.MH.msg.sig(m),before,'late conflicting tool project must repaint');delete m.execution.items[0].project;
  before=f.MH.msg.sig(m);m.execution.items[0].isDirectory=true;assert.notEqual(f.MH.msg.sig(m),before,'late directory metadata must repaint');
  const g=fixture(),n=message([read('dir/model.js',{name:'mh_list_directory'}),read('dir-entry/model.js',{locations:[{path:'dir-entry/model.js',type:'directory'}]})]);
  g.render(n);assert.deepEqual(textScope(g,n.text).paths,[]);
});

test('nativeRun generation project binds explicit links and the actual file action refuses a rebound owner',()=>{
  const f=fixture(),owner={id:'owner',project:'D:/new'},opened=[],toasts=[];
  const m=message([read('src/model.js')],{project:undefined,nativeRun:{project:'D:/old'},text:'[model.js](src/model.js)'});
  Object.assign(f.MH,{actions:{},views:{},toast:value=>toasts.push(value),panel:{openFile:locator=>opened.push(locator)}});
  f.MH.model.session=()=>owner;
  const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-thread.js'),'utf8').replace('let ctx = null;','let ctx = null; window.mountScopeTest = value => { ctx = value; };');
  vm.runInContext(source,f.context);f.context.window.mountScopeTest({id:owner.id});
  const html=f.render(m,owner),project=/data-file-project="([^"]*)"/.exec(html)[1];
  assert.equal(project,'D:/old');
  const before=f.MH.msg.sig(m);m.nativeRun.project='D:/new';assert.notEqual(f.MH.msg.sig(m),before,'late generation evidence must repaint completed links');m.nativeRun.project='D:/old';
  f.MH.actions['th-open-file']({dataset:{path:'src/model.js'},closest:()=>({dataset:{fileOwner:owner.id,fileProject:project}})});
  assert.equal(opened.length,0);assert.match(toasts[0],/项目已变化/);
  assert.equal(f.MH.msg.fileFacts({...m,execution:{items:[{type:'write',status:'completed',files:[{path:'D:/old/src/model.js'}]}]}},owner).files[0].project,'D:/old');
});
