'use strict';
// Production native-history view functions in a VM with synthetic page state only.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-thread.js'),'utf8');
const copy=value=>JSON.parse(JSON.stringify(value));
const esc=value=>String(value==null?'':value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
function fixture(patch={}){
 const session={id:'synthetic-session',engine:'codex',nativeId:'native-a',messages:[]};
 const sources=[{id:'synthetic-source',engine:'codex',nativeId:'native-a'}];
 const state={sourceId:'synthetic-source',sourceRevision:'revision-1',engine:'codex',nativeSessionId:'native-a',project:'D:/synthetic',messages:[{id:'old',role:'agent',engine:'codex',text:'READ_ONLY_OLD_PREVIEW'}],loaded:true,preview:true,stale:true,loading:false,error:null,hasMore:false,nextCursor:null,historicalContext:null,...patch};
 const calls=[],md=[];
 const M={nativeTranscript:()=>state,nativeTranscriptSources:()=>sources,threadMessages:s=>s.messages||[],session:()=>session,loadNativeTranscript:async(sid,options)=>{calls.push({sid,options});return state;}};
 const MH={model:M,esc,icon:()=>'',tile:()=>'',engineName:String,rich:esc,md:{render:(text,options)=>{md.push(copy(options));return esc(text);}}};
 const ctx={id:session.id,readSourceId:state.sourceId,nativeReadError:false,nativePaging:false,holdHistory:false,follow:true,stick:true};
 const env={M,MH,ctx,esc,Promise,schedule:()=>{}};
 const begin=source.indexOf('  const threadMessages ='),end=source.indexOf('  // This is a DOM window',begin);
 vm.runInNewContext(source.slice(begin,end)+'\nthis.blocks=nativeReferenceBlocks;',env);
 const loadBegin=source.indexOf('  function loadNativeHistory(options)'),loadEnd=source.indexOf('  /** force=true',loadBegin);
 vm.runInNewContext(source.slice(loadBegin,loadEnd)+'\nthis.load=loadNativeHistory;',env);
 return{M,MH,ctx,state,session,sources,calls,md,blocks:()=>env.blocks(session),html(){return env.blocks(session).map(block=>block.html()).join('');},load:env.load};
}

test('initial cached preview displays its body immediately and labels validation as pending',()=>{
 const f=fixture(),before=copy(f.state),html=f.html();
 assert.match(html,/READ_ONLY_OLD_PREVIEW/);assert.match(html,/缓存预览，正在核对原生记录…/);assert.match(html,/data-native-preview="true"/);
 assert.doesNotMatch(html,/已到可读记录开头|加载更早的消息|原生记录已变化，请重新读取/);
 assert.deepEqual(copy(f.state),before);assert.equal(f.calls.length,0);
});

test('preview remains visible while an asynchronous source validation is loading',()=>{
 const f=fixture({loading:true}),html=f.html();
 assert.match(html,/READ_ONLY_OLD_PREVIEW/);assert.match(html,/正在核对原生记录/);assert.doesNotMatch(html,/校验失败|已到可读记录开头/);
 assert.deepEqual(f.md,[{proposals:false,paths:false}]);
});

test('soft validation failure keeps a read-only old preview and offers explicit retry',()=>{
 const f=fixture({error:'synthetic validation error',loading:false}),html=f.html();
 assert.match(html,/校验失败/);assert.match(html,/显示旧预览（只读）/);assert.match(html,/READ_ONLY_OLD_PREVIEW/);assert.match(html,/data-action="th-native-refresh"/);
 assert.doesNotMatch(html,/已到可读记录开头|data-action="th-native-earlier"|synthetic validation error/);
});

test('retry in progress shows validation status rather than continuing an obsolete failure banner',()=>{
 const html=fixture({error:'old failure',loading:true}).html();
 assert.match(html,/缓存预览，正在核对原生记录…/);assert.doesNotMatch(html,/校验失败|已到可读记录开头/);
});

test('preview ignores any cached pagination metadata in both controls and the loader',async()=>{
 const f=fixture({hasMore:true,nextCursor:'UNVERIFIED_CURSOR',stale:false});
 assert.doesNotMatch(f.html(),/data-action="th-native-earlier"|加载更早的消息|UNVERIFIED_CURSOR/);
 const before=copy(f.ctx);await f.load({more:true});assert.equal(f.calls.length,0);assert.deepEqual(copy(f.ctx),before);
 await f.load({reset:true});assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.reset,true);
 assert.match(source,/source && !source\.preview && !source\.loading/);
});

test('a verified replacement invalidates preview-specific rendering without retaining old text',()=>{
 const f=fixture({stale:false,loading:false});const before=f.blocks(),controlBefore=before[0].sig,bodyBefore=before[1].sig;
 f.state.preview=false;f.state.messages=[{id:'old',role:'agent',engine:'codex',text:'VERIFIED_NEW_BODY'}];
 const fresh=f.blocks(),html=fresh.map(block=>block.html()).join('');
 assert.notEqual(fresh[0].sig,controlBefore);assert.notEqual(fresh[1].sig,bodyBefore);
 assert.match(html,/VERIFIED_NEW_BODY/);assert.match(html,/已到可读记录开头/);assert.doesNotMatch(html,/READ_ONLY_OLD_PREVIEW|缓存预览|data-native-preview/);
});

test('preview flag alone changes message signatures even for an identical verified body and revision',()=>{
 const f=fixture({stale:false});const before=f.blocks()[1].sig;f.state.preview=false;
 assert.notEqual(f.blocks()[1].sig,before);assert.doesNotMatch(f.blocks()[1].html(),/data-native-preview/);
});

test('a model-purged hard failure never revives the cached body or calls it an old preview',()=>{
 const f=fixture({preview:false,messages:[],loaded:false,stale:true,error:'source changed'}),html=f.html();
 assert.doesNotMatch(html,/READ_ONLY_OLD_PREVIEW|显示旧|缓存预览|已到可读记录开头/);assert.match(html,/原生记录已变化/);assert.match(html,/data-action="th-native-refresh"/);
});

test('native task notices in a preview are historical states awaiting validation, never new success',()=>{
 const notice={id:'notice',role:'agent',engine:'codex',kind:'native_notice',text:'SYNTHETIC_OLD_NOTICE',notice:{origin:'native_metadata',historical:true,type:'task_notification',status:'completed',title:'Synthetic task',summary:'Stored native notice'}};
 const f=fixture({messages:[notice]}),before=copy(notice),html=f.html();assert.ok(f.blocks().every(block=>block.historical===true));
 assert.match(html,/缓存预览/);assert.match(html,/历史状态待核对/);assert.doesNotMatch(html,/>已完成<|data-action="th-resume"|data-action="th-send"/);assert.deepEqual(copy(notice),before);
 f.state.preview=false;f.state.stale=false;const verified=f.html();assert.match(verified,/历史记录/);assert.match(verified,/>已完成</);
});

test('normal verified native history preserves existing pagination and partial coverage controls',async()=>{
 const f=fixture({preview:false,stale:false,hasMore:true,nextCursor:'verified-cursor',coverage:{history:'partial',toolDetails:'not_imported'}}),html=f.html();
 assert.match(html,/加载更早的消息/);assert.match(html,/部分原生正文暂不能展示/);assert.match(html,/工具详情尚未接通/);assert.doesNotMatch(html,/缓存预览/);
 await f.load({more:true});assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.more,true);assert.equal(f.ctx.holdHistory,true);
});
