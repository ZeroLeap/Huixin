'use strict';
// Same synthetic DOM/virtual clock as submenu acceptance; execute the real core menu IIFE.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/core.js'),'utf8');
const harness=fs.readFileSync(path.join(__dirname,'menu-submenu.test.cjs'),'utf8');
const env={source,vm,assert};vm.runInNewContext(harness.slice(harness.indexOf('function fixture('),harness.indexOf('\nfunction open('))+'\nthis.create=fixture;',env);
const fixture=env.create;
function items(){return[{id:'new',title:'新建项目',pinned:true},{id:'a',title:'Alpha',keywords:'C:/synthetic/alpha',checked:false},{id:'none',title:'不在项目中工作',pinned:true,disabled:true},{id:'b',title:'Beta',checked:true}];}
function setup(options={}){const f=fixture(),selected=[],list=items();f.api.open(f.anchor,{search:true,pinnedFooter:true,items:list,onSelect:i=>selected.push(i.id),...options});return{...f,selected,items:list};}
test('pinned actions stay outside search filtering with original indexes and a body-only empty notice',()=>{
  const f=setup(),root=f.root(),body=root.querySelector('.menu-list'),footer=root.querySelector('.menu-pinned');
  assert.deepEqual(Array.from(f.rows(body),r=>r.dataset.mi),['1','3']);assert.deepEqual(Array.from(f.rows(footer),r=>r.dataset.mi),['0','2']);
  root.search.value='no-synthetic-match';root.search.fire('input');assert.equal(f.rows(body).length,0);assert.match(body.innerHTML,/没有匹配的结果/);
  assert.deepEqual(Array.from(f.rows(footer),r=>r.dataset.mi),['0','2']);assert.equal(footer.hidden,false);assert.equal(root.search.value,'no-synthetic-match');
  root.fire('click',f.rows(footer)[0]);assert.deepEqual(f.selected,['new']);
});
test('keyboard traverses body then enabled footer and cannot choose disabled no-project action',()=>{
  const f=setup(),root=f.root(),footer=root.querySelector('.menu-pinned'),input=root.search;
  f.key('ArrowDown',input);assert.equal(f.rows(footer)[0].className.includes('is-active'),true);f.key('Enter',input);assert.deepEqual(f.selected,['new']);
  const g=setup(),groot=g.root(),disabled=g.rows(groot.querySelector('.menu-pinned'))[1];groot.fire('click',disabled);g.key('Enter',disabled);assert.deepEqual(g.selected,[]);assert.equal(g.api.isOpen(),true);
});
test('with no body matches Arrow keys still reach the enabled pinned action',()=>{
  const f=setup(),root=f.root();root.search.value='missing';root.search.fire('input');f.key('ArrowUp',root.search);f.key('Enter',root.search);assert.deepEqual(f.selected,['new']);
});
test('update preserves search node, query, independent list scroll and footer focus identity',()=>{
  const f=setup(),root=f.root(),search=root.search,body=root.querySelector('.menu-list');search.value='Alpha';search.fire('input');const footer=root.querySelector('.menu-pinned');f.rows(footer)[0].focus();body.scrollTop=145;
  f.api.update(items().map(i=>({...i})));assert.equal(f.root(),root);assert.equal(root.search,search);assert.equal(search.value,'Alpha');assert.equal(body.scrollTop,145);assert.equal(f.doc.activeElement.dataset.mi,'0');assert.equal(f.rows(body).length,1);
});
test('ordinary menus and listboxes ignore pinned flags and preserve ordinary filtering semantics',()=>{
  for(const options of[{pinnedFooter:false},{listbox:true,focus:false}]){const f=setup(options),root=f.root();assert.equal(root.querySelector('.menu-pinned'),null);assert.equal(f.rows(root.querySelector('.menu-list')).length,4);root.search.value='Alpha';root.search.fire('input');assert.equal(f.rows(root.querySelector('.menu-list')).length,1);}
});
test('pinned root update clears open submenu without replacing root or losing independent scroll',()=>{
  const f=setup(),list=items();list[1].submenu=row=>f.api.openSubmenu(row,{items:[{id:'child',title:'Child'}]});f.api.update(list);const root=f.root(),body=root.querySelector('.menu-list');root.fire('click',f.rows(body)[0]);assert.ok(f.child());body.scrollTop=75;f.api.update(list.map(i=>({...i})));assert.equal(f.child(),undefined);assert.equal(f.root(),root);assert.equal(body.scrollTop,75);
});
