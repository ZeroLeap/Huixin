'use strict';
// Production tree state machine with synthetic metadata; HTTP/browser acceptance is separate.
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/panel.js'),'utf8');
function fixture(){
 const start=source.indexOf('  function stopTreeRequests('),end=source.indexOf('  /* ---------- 项目文件预览',start);
 assert.ok(start>=0&&end>start);
 let session={id:'synthetic-a',project:'C:/synthetic/a'};const calls=[],A={},P={sid:session.id,pf:null,tree:null};
 const env={P,A,AbortController,Set,encodeURIComponent,enc:encodeURIComponent,esc:value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;'),sessionOf:()=>session,visible:()=>true,curTab:()=>'tree',render:()=>{},loadPf:()=>{},document:{activeElement:null},
  MH:{icon:()=>'<svg></svg>',api:{qs:params=>'?'+new URLSearchParams(params),get:(url,options)=>new Promise((resolve,reject)=>calls.push({url,options,resolve,reject}))}}};
 vm.runInNewContext(source.slice(start,end)+'\nthis.api={treeRecord,treeCurrent,loadTreeDir,stopTreeRequests,treeRows,treeKeys};',env);
 return{...env,calls,change:next=>{session=next;P.sid=next.id;},session:()=>session,flush:async()=>{for(let i=0;i<8;i++)await Promise.resolve();}};
}
test('opening root and expanding one directory makes only single-level metadata requests',async()=>{
 const f=fixture(),r=f.api.treeRecord(f.session());f.api.loadTreeDir(r,'',false);assert.equal(f.calls.length,1);
 f.calls[0].resolve({entries:[{name:'src',path:'src',kind:'directory'},{name:'README.md',path:'README.md',kind:'file'}],revision:'snapshot-a',hasMore:false});await f.flush();
 assert.equal(f.calls.length,1);assert.match(f.api.treeRows(r,'',1),/README.md/);assert.doesNotMatch(f.api.treeRows(r,'',1),/aria-expanded="true"/);
 f.A['pn-tree-pick']({dataset:{path:'src',kind:'directory'}});assert.equal(f.calls.length,2);assert.match(f.calls[1].url,/path=src/);assert.equal(f.calls[1].options.signal.aborted,false);
});
test('pagination binds the directory revision and appends without duplicates',async()=>{
 const f=fixture(),r=f.api.treeRecord(f.session());f.api.loadTreeDir(r,'',false);
 f.calls[0].resolve({entries:[{name:'one.md',path:'one.md',kind:'file'}],revision:'snapshot-one',hasMore:true,nextOffset:200});await f.flush();
 f.api.loadTreeDir(r,'',true);assert.match(f.calls[1].url,/offset=200/);assert.match(f.calls[1].url,/revision=snapshot-one/);
 f.calls[1].resolve({entries:[{name:'one.md',path:'one.md',kind:'file'},{name:'two.md',path:'two.md',kind:'file'}],revision:'snapshot-one',hasMore:false});await f.flush();
 assert.equal(r.dirs[''].entries.length,2);assert.equal(r.dirs[''].hasMore,false);
});
test('project switch aborts old requests and late responses cannot enter the new tree',async()=>{
 const f=fixture(),old=f.api.treeRecord(f.session());f.api.loadTreeDir(old,'',false);
 f.change({id:'synthetic-a',project:'C:/synthetic/other'});const fresh=f.api.treeRecord(f.session());assert.notEqual(fresh,old);assert.equal(f.calls[0].options.signal.aborted,true);
 f.calls[0].resolve({entries:[{name:'OLD_SECRET.txt',path:'OLD_SECRET.txt',kind:'file'}],hasMore:false});await f.flush();assert.equal(Object.keys(fresh.dirs).length,0);assert.equal(old.dirs[''].entries.length,0);
});
test('closing the panel aborts active metadata and file requests and preserves a retry state',async()=>{
 const f=fixture(),r=f.api.treeRecord(f.session());f.api.loadTreeDir(r,'',false);const fileController=new AbortController();f.P.pf={tree:r,controller:fileController,rec:{state:'loading'}};
 const before=r.version;f.api.stopTreeRequests(r);assert.equal(fileController.signal.aborted,true);assert.equal(f.calls[0].options.signal.aborted,true);assert.equal(r.dirs[''].paused,true);assert.equal(f.P.pf.rec.state,'paused');assert.ok(r.version>before);
 f.calls[0].resolve({entries:[],hasMore:false});await f.flush();assert.equal(r.dirs[''].paused,true);
});
test('directory errors remain visible and retry is explicit',async()=>{
 const f=fixture(),r=f.api.treeRecord(f.session());f.api.loadTreeDir(r,'',false);f.calls[0].reject(new Error('目录已变化，请刷新'));await f.flush();
 assert.match(f.api.treeRows(r,'',1),/目录已变化，请刷新/);assert.equal(f.calls.length,1);f.A['pn-tree-retry']({dataset:{path:''}});assert.equal(f.calls.length,2);assert.match(f.calls[1].url,/offset=0/);assert.doesNotMatch(f.calls[1].url,/revision=/);
});
test('tree labels escape markup and filtering only examines loaded branches',()=>{
 const f=fixture(),r=f.api.treeRecord(f.session());r.dirs['']={entries:[{name:'<img src=x>.md',path:'<img src=x>.md',kind:'file'},{name:'closed',path:'closed',kind:'directory'}]};
 const html=f.api.treeRows(r,'',1);assert.match(html,/&lt;img/);assert.doesNotMatch(html,/<img src=x/);assert.equal(f.calls.length,0);
 r.query='unloaded';assert.equal(f.api.treeRows(r,'',1),'');assert.equal(f.calls.length,0);
});
test('Right on an expanded empty folder never jumps to a sibling',()=>{
 const f=fixture(),r=f.api.treeRecord(f.session());r.expanded.add('empty');let focusCount=0;
 const rows=[{dataset:{path:'empty',parent:'',kind:'directory'},closest:()=>rows[0]},{dataset:{path:'sibling.md',parent:'',kind:'file'},focus:()=>focusCount++}];
 f.P.body={querySelectorAll:()=>rows};const event={target:rows[0],key:'ArrowRight',preventDefault(){this.prevented=true;},stopPropagation(){}};f.api.treeKeys(event);assert.equal(focusCount,0);assert.equal(event.prevented,true);
});
