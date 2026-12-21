'use strict';
// Real menu IIFE with a minimal synthetic DOM and virtual timers. No app/server/model.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/core.js'),'utf8');
function fixture(width=1100,height=720){
  let now=0,next=0;const timers=new Map(),events=new Map();
  const doc={activeElement:null,documentElement:{clientWidth:width,clientHeight:height},addEventListener:(k,f)=>events.set(k,f),removeEventListener:(k,f)=>{if(events.get(k)===f)events.delete(k);}};
  class El{
    constructor(tag='div'){this.tagName=tag;this.nodeType=1;this.children=[];this.parentNode=null;this.attrs={};this.dataset={};this.handlers={};this.scrollTop=0;this.style={setProperty(k,v){this[k]=v;}};this.className='';this._html='';this.classList={add:c=>{if(!this.className.split(' ').includes(c))this.className+=' '+c;},toggle:(c,on)=>{this.className=this.className.split(' ').filter(x=>x!==c).concat(on?[c]:[]).join(' ');}};}
    get isConnected(){return this===doc.body||!!(this.parentNode&&this.parentNode.isConnected);}
    appendChild(el){el.parentNode=this;this.children.push(el);return el;}
    remove(){if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(x=>x!==this);this.parentNode=null;}
    setAttribute(k,v){this.attrs[k]=String(v);if(k==='id')this.id=String(v);if(k.startsWith('data-'))this.dataset[k.slice(5).replace(/-([a-z])/g,(_,x)=>x.toUpperCase())]=String(v);}
    removeAttribute(k){delete this.attrs[k];}
    getAttribute(k){return Object.hasOwn(this.attrs,k)?this.attrs[k]:null;}
    contains(el){return el===this||this.children.some(c=>c.contains(el));}
    matches(q){if(q==='.menu-item')return this.className.split(' ').includes('menu-item');if(q==='.menu-item:not([aria-disabled="true"])')return this.matches('.menu-item')&&this.getAttribute('aria-disabled')!=='true';if(q==='.menu-list'||q==='.menu-pinned')return this.className===q.slice(1);return false;}
    closest(q){return this.matches(q)?this:this.parentNode?.closest(q)||null;}
    querySelectorAll(q){return this.children.flatMap(c=>[...(c.matches(q)?[c]:[]),...c.querySelectorAll(q)]);}
    querySelector(q){if(q==='.menu-search input')return this.search||null;return this.querySelectorAll(q)[0]||null;}
    set innerHTML(html){this._html=html;this.children.forEach(c=>c.parentNode=null);this.children=[];
      if(html.includes('<div class="menu-list">')){const list=new El();list.className='menu-list';this.appendChild(list);if(html.includes('<div class="menu-pinned">')){const pinned=new El();pinned.className='menu-pinned';this.appendChild(pinned);}if(html.includes('menu-search')){this.search=new El('input');this.search.value='';this.appendChild(this.search);}return;}
      for(const m of html.matchAll(/<div class="(menu-item[^"\n]*)"([^>]*)>/g)){const row=new El();row.className=m[1];for(const a of m[2].matchAll(/([\w-]+)="([^"]*)"/g))row.setAttribute(a[1],a[2]);this.appendChild(row);}
    }
    get innerHTML(){return this._html;}
    addEventListener(k,f){(this.handlers[k]||=[]).push(f);}
    fire(k,target=this,extra={}){const e={key:'',target,prevented:false,stopped:false,preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;},...extra};for(const f of this.handlers[k]||[])f(e);return e;}
    focus(){doc.activeElement=this;}
    scrollIntoView(){if(this.matches('.menu-item')&&this.parentNode?.parentNode)this.parentNode.parentNode.scrollTop=0;}
    getBoundingClientRect(){const w=Math.min(parseFloat(this.style.width)||220,parseFloat(this.style.maxWidth)||Infinity),h=Math.min(this.rect?.height||180,parseFloat(this.style.maxHeight)||Infinity),left=this.rect?.left??parseFloat(this.style.left||100),top=this.rect?.top??parseFloat(this.style.top||100);return{left,top,right:left+w,bottom:top+h,width:w,height:h,...this.rect};}
  }
  doc.body=new El('body');doc.activeElement=doc.body;doc.createElement=tag=>new El(tag);
  const winEvents=new Map(),window={addEventListener:(k,f)=>winEvents.set(k,f),removeEventListener:(k,f)=>{if(winEvents.get(k)===f)winEvents.delete(k);},innerWidth:width,innerHeight:height};
  let uid=0;const MH={$$:(q,root)=>root.querySelectorAll(q),uid:p=>p+(++uid),icon:()=>'',kbd:()=>'',placePopover:(el)=>{el.style.left='100px';el.style.top='100px';}};
  const env={MH,esc:String,document:doc,window,setTimeout:(f,ms)=>{timers.set(++next,{f,at:now+ms});return next;},clearTimeout:id=>timers.delete(id)};
  const start=source.indexOf('  MH.menu = (function () {'),end=source.indexOf('  /* ================= 提示',start);vm.runInNewContext(source.slice(start,end),env);
  const anchor=new El('button');doc.body.appendChild(anchor);
  const menus=()=>doc.body.children.filter(e=>e.className.split(' ').includes('menu')&&!e.className.includes('is-leaving'));
  const rows=el=>el.querySelectorAll('.menu-item');
  const tick=ms=>{now+=ms;for(let again=true;again;){again=false;for(const [id,t]of timers)if(t.at<=now){timers.delete(id);t.f();again=true;break;}}};
  return{api:MH.menu,doc,anchor,menus,rows,tick,events,winEvents,El,root:()=>menus()[0],child:()=>menus()[1],key:(key,target)=>MH.menu.onKey({key,target,preventDefault(){},stopPropagation(){}})};
}
function open(f,overrides={}){const selected=[],rootSelections=[];const items=[{id:'model',title:'Model'},{id:'effort',title:'Effort',submenu:row=>f.api.openSubmenu(row,{label:'Effort',items:[{id:'low',title:'Low',checked:true},{id:'high',title:'High',checked:false}],onSelect:i=>selected.push(i.id)})}];f.api.open(f.anchor,{search:true,items,onSelect:i=>rootSelections.push(i.id),...overrides});return{selected,rootSelections,items};}

test('click opens a body portal child while root/search/query identity remain intact; child selection never calls parent',()=>{
  const f=fixture(),g=open(f),root=f.root(),search=root.search,row=f.rows(root)[1];search.value='Effort';search.fire('input');const selectedRow=f.rows(root)[0];
  root.fire('click',selectedRow);assert.equal(f.root(),root);assert.equal(root.search,search);assert.equal(search.value,'Effort');assert.equal(f.api.anchor(),f.anchor);assert.equal(f.child().parentNode,f.doc.body);
  assert.equal(selectedRow.getAttribute('aria-expanded'),'true');assert.equal(selectedRow.getAttribute('aria-controls'),f.child().id);
  f.child().fire('click',f.rows(f.child())[1]);assert.deepEqual(g.selected,['high']);assert.deepEqual(g.rootSelections,[]);assert.equal(f.api.isOpen(),false);assert.equal(f.doc.activeElement,f.anchor);
});
test('hover preserves search focus; gap cancels grace timer, and two Escape presses close child then root',()=>{
  const f=fixture();open(f);const root=f.root(),row=f.rows(root)[1],search=root.search;assert.equal(f.doc.activeElement,search);
  root.fire('mousemove',row);f.tick(120);const child=f.child();assert.ok(child);assert.equal(f.doc.activeElement,search);
  root.fire('mouseleave');const gap=f.doc.body.children.find(x=>x.className==='menu-submenu-gap');gap.fire('mouseenter');f.tick(300);assert.equal(f.child(),child);
  f.key('Escape',search);assert.equal(f.api.isOpen(),true);assert.equal(f.child(),undefined);assert.equal(f.doc.activeElement,row);
  f.key('Escape',row);assert.equal(f.api.isOpen(),false);
});
test('ArrowRight enters existing hover child; Left returns exact row without choosing a value',()=>{
  const f=fixture(),g=open(f),root=f.root(),row=f.rows(root)[1];root.fire('mousemove',row);f.tick(120);
  row.focus();f.key('ArrowRight',row);const child=f.child();assert.ok(child.contains(f.doc.activeElement));
  f.key('ArrowLeft',f.doc.activeElement);assert.equal(f.child(),undefined);assert.equal(f.doc.activeElement,row);assert.deepEqual(g.selected,[]);
  f.key('ArrowUp',row);assert.equal(f.doc.activeElement,f.rows(root)[0]);f.key('Enter',f.doc.activeElement);assert.deepEqual(g.rootSelections,['model']);
});
test('parent update keeps search and actual root scroll, removes child, and restores reachable row focus',()=>{
  const f=fixture(),g=open(f),root=f.root(),row=f.rows(root)[1];root.fire('click',row);root.scrollTop=321;
  assert.equal(f.api.update(g.items.map(i=>({...i}))),true);assert.equal(f.root(),root);assert.equal(root.scrollTop,321);assert.equal(f.child(),undefined);
  assert.ok(root.contains(f.doc.activeElement));assert.equal(f.doc.activeElement.dataset.mi,'1');
});
test('disabled submenu never opens; old leaving row/child events cannot alter a replacement root',()=>{
  const f=fixture();let called=0;f.api.open(f.anchor,{items:[{id:'disabled',title:'Disabled',disabled:true,submenu:()=>called++}]});const old=f.root(),row=f.rows(old)[0];old.fire('click',row);old.fire('mousemove',row);f.tick(200);assert.equal(called,0);assert.equal(f.api.openSubmenu(row,{items:[]}),null);
  f.api.close(true);const g=open(f),current=f.root();old.fire('click',row);old.fire('mousemove',row);old.fire('mouseleave');f.tick(500);assert.equal(f.root(),current);assert.deepEqual(g.rootSelections,[]);
  current.fire('click',f.rows(current)[1]);const staleChild=f.child();f.api.closeSubmenu();current.fire('click',f.rows(current)[1]);const freshChild=f.child();staleChild.fire('mouseleave');f.tick(300);assert.equal(f.child(),freshChild);
});
test('viewport clamps narrow child without a transparent bridge over parent; wide right edge flips left',()=>{
  for(const width of[390,1100]){const f=fixture(width,500);open(f);const root=f.root(),row=f.rows(root)[1];root.rect={left:width-285,right:width-15,top:300,bottom:487,width:270,height:187};root.style.left=root.rect.left+'px';root.style.top='300px';root.dataset.side='top';row.rect={left:width-280,right:width-20,top:450,bottom:482,height:32,width:260};root.fire('click',row);const box=f.child().getBoundingClientRect();assert.ok(box.left>=12);assert.ok(box.right<=width-12);assert.equal(box.bottom,482);const gap=f.doc.body.children.find(x=>x.className==='menu-submenu-gap');if(width===390)assert.equal(gap.style.width,'0px');else assert.equal(box.right,root.rect.left-4);}
});
test('outside, Tab, ancestor scroll and root refresh clear child; delayed document handler cannot survive close',()=>{
  for(const action of['outside','Tab','scroll','update']){const f=fixture(),g=open(f),root=f.root();root.fire('click',f.rows(root)[1]);f.tick(0);if(action==='outside')f.events.get('pointerdown')({target:f.doc.body});if(action==='Tab')f.key('Tab',f.doc.activeElement);if(action==='scroll')f.winEvents.get('scroll')({target:root});if(action==='update')f.api.update(g.items);assert.equal(f.child(),undefined,action);if(action==='scroll'||action==='update')assert.equal(f.api.isOpen(),true);else assert.equal(f.api.isOpen(),false);}
  const f=fixture();open(f);f.api.close(true);f.tick(0);assert.equal(f.events.has('pointerdown'),false);
});
test('listbox focus:false keeps Arrow navigation, Enter and tabSelects behavior without submenu semantics',()=>{
  for(const key of['Enter','Tab']){const f=fixture(),selected=[];let opened=0;const input=new f.El('input');f.doc.body.appendChild(input);input.focus();f.api.open(input,{listbox:true,focus:false,tabSelects:true,items:[{title:'First',submenu:()=>opened++},{title:'Second'}],onSelect:i=>selected.push(i.title)});assert.equal(f.doc.activeElement,input);f.key('ArrowDown',input);f.key('ArrowUp',input);f.key('ArrowRight',input);assert.equal(opened,0);assert.equal(f.child(),undefined);f.key(key,input);assert.deepEqual(selected,['First']);assert.equal(f.doc.activeElement,input);}
});
test('selection callbacks opening another root are not closed by the previous choose handler',()=>{
  const f=fixture();f.api.open(f.anchor,{items:[{title:'Replace'}],onSelect:()=>f.api.open(f.anchor,{reopen:true,items:[{title:'New'}]})});const old=f.root();old.fire('click',f.rows(old)[0]);assert.equal(f.api.isOpen(),true);assert.notEqual(f.root(),old);assert.match(f.root().querySelector('.menu-list').innerHTML,/New/);
});
