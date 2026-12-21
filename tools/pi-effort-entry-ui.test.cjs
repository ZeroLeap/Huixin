'use strict';
// Actual composer render/menu functions, synthetic metadata only. No host config or model calls.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/composer.js'),'utf8');
function fixture(overrides={}){
 const noop=()=>{}, menus=[],navigations=[],errors=[],calls={models:0,persist:0};
 const st={target:{kind:'agent',id:'pi'},sourceConnectionId:'synthetic-source',model:'synthetic-model',effort:null,files:[],refs:[],mode:'read-only',sending:false,project:'/synthetic',...overrides};
 const state={catalog:{status:'ready',models:[{id:'synthetic-model',supportedEfforts:[],reasoning:{match:'unknown',requiresSave:true}}]}};
 const M={modelCatalog:()=>state.catalog,modelInfo:()=>state.catalog?.models?.find(m=>m.id===st.model),agents:()=>[{id:st.target.id,state:'ok'}],capabilities:()=>({})};
 // These tests isolate a personal composer; team/space matching is covered separately.
 const env={M,st,curMember:()=>null,spaceOf:()=>null,spaceAllows:()=>true,local:null,thread:true,input:{value:'',focus:noop},getSession:()=>null,selectedCatalog:()=>state.catalog,
  MH:{MODE_INFO:{'read-only':{label:'只读',icon:'',desc:'只读'}},icon:()=>'',tile:()=>'',engineName:String,effortLabel:String,go:value=>navigations.push(value),menu:{open:(anchor,options)=>menus.push(options)}},
  esc:String,modelName:(_,id)=>id,sendTip:()=>'',steerable:()=>false,leftEl:{},rightEl:{},fitBar:noop,sessionBusy:()=>false,
  modelMenu:()=>{calls.models++;},persistChoice:()=>{calls.persist++;},setError:value=>errors.push(value)};
 const a=source.indexOf('  function effortsOf('),b=source.indexOf('  function teamById(',a),p=source.indexOf('    function pill('),q=source.indexOf('    function sessionBusy()',p);
 const c=source.indexOf('    function renderBar()'),d=source.indexOf('    /** 控制条按实际宽度',c),m=source.indexOf('    function effortMenu('),n=source.indexOf('    function modeMenu(',m);
 vm.runInNewContext(source.slice(a,b)+source.slice(p,q)+source.slice(c,d)+source.slice(m,n)+'\nthis.render=renderBar;this.open=effortMenu;',env);
 return {env,st,state,menus,navigations,errors,calls,render:()=>{env.render();return env.rightEl.innerHTML;},open:()=>env.open({isConnected:true})};
}
test('Pi selected unknown model keeps a neutral visible effort entry with a real calibration route',()=>{
 const f=fixture();assert.match(f.render(),/data-cmp="model"[\s\S]*cmp-model-effort[^>]*>思考强度</);
 f.open();const menu=f.menus[0];assert.ok(menu.items.some(i=>i.disabled&&/暂无适用的可调档位，使用模型默认/.test(i.title)));
 assert.equal(menu.items.find(i=>i.id==='__calibrate').title,'调整思考设置…');
 assert.deepEqual(Array.from(menu.items.filter(i=>['low','medium','high'].includes(i.id))),[]);
 menu.onSelect(menu.items.find(i=>i.id==='__calibrate'));assert.deepEqual(f.navigations,['#/settings/agents/pi']);assert.equal(f.st.effort,null);assert.equal(f.calls.persist,0);
});
test('Pi legacy model without source opens the unified model chooser instead of guessing source or strengths',()=>{
 const f=fixture({sourceConnectionId:null});f.state.catalog=null;assert.match(f.render(),/data-cmp="model"[\s\S]*cmp-model-effort/);f.open();
 assert.equal(f.calls.models,1);assert.equal(f.menus.length,0);assert.equal(f.st.sourceConnectionId,null);assert.equal(f.st.effort,null);
});
test('Pi disabled reasoning remains visible and clearly disabled without fabricating levels',()=>{
 const f=fixture();f.state.catalog.models[0].reasoning={mode:'disabled',match:'disabled'};assert.match(f.render(),/思考强度/);f.open();
 assert.ok(f.menus[0].items.some(i=>i.disabled&&/停用/.test(i.title)));assert.equal(f.menus[0].items.filter(i=>i.id==='high').length,0);
});
test('Pi loading or failed model metadata never makes the effort entry disappear',()=>{
 for(const status of ['loading','error']){const f=fixture();f.state.catalog={status,models:[],error:'synthetic read error'};assert.match(f.render(),/data-cmp="model"[\s\S]*cmp-model-effort/);f.open();assert.ok(f.menus[0].items.some(i=>i.disabled&&(status==='error'?/读取失败/.test(i.title):/自动匹配/.test(i.title))));}
});
test('real supported levels keep the existing simple selector and only explicit selection changes the effort',()=>{
 const f=fixture();f.state.catalog.models[0]={id:'synthetic-model',supportedEfforts:['low','high'],defaultEffort:'low'};assert.match(f.render(),/data-cmp="model"[\s\S]*cmp-model-effort/);f.open();
 const menu=f.menus[0];assert.deepEqual(Array.from(menu.items.filter(i=>i.id!==undefined),i=>i.id),['','low','high']);
 assert.equal(f.st.effort,null);menu.onSelect(menu.items.find(i=>i.id==='high'));assert.equal(f.st.effort,'high');assert.equal(f.calls.persist,1);
});
test('native unknown capabilities still do not invent an effort picker and Pi without a model stays quiet',()=>{
 for(const overrides of [{target:{kind:'agent',id:'grok'}},{model:null}]){const f=fixture(overrides);assert.doesNotMatch(f.render(),/cmp-model-effort/);}
});
test('unconfirmed explicit effort remains visible and unchanged rather than silently clearing or downgrading',()=>{
 const f=fixture({effort:'xhigh'});assert.match(f.render(),/待确认/);f.open();assert.equal(f.st.effort,'xhigh');assert.equal(f.calls.persist,0);assert.ok(!f.menus[0].items.some(i=>i.id==='high'));
});
test('calibration action from a stale Pi menu does not navigate a changed model context',()=>{
 const f=fixture();f.open();f.st.model='different-model';f.menus[0].onSelect(f.menus[0].items.find(i=>i.id==='__calibrate'));
 assert.equal(f.navigations.length,0);assert.ok(f.errors.some(e=>/变化/.test(e)));
});
