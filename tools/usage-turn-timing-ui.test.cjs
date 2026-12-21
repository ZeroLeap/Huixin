'use strict';
// Actual usage detail renderer + CSV action, synthetic in-memory metadata only.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const esc=value=>String(value==null?'':value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function fixture(extra={}, requests) {
  const calls=[],listeners=new Map(),csv=[];
  const m={id:'response',role:'agent',engine:'pi',status:'completed',taskId:'task',startedAt:'2026-11-15T00:00:00Z',finishedAt:'2026-11-15T00:53:00Z',
    usage:{inputTokens:100,outputTokens:33708,totalTokens:33808,cachedInputTokens:0,cacheWriteInputTokens:0,usageComplete:true},...extra};
  const MH={model:{sessions:[{id:'owner',title:'SYNTHETIC_TASK',project:'D:/synthetic',messages:[m]}],tasks:[{id:'task',sessionId:'owner'}],children:new Map(),settings:{}},
    actions:{},views:{},esc,icon:()=>'',tile:()=>'',sym:()=>'',engineName:String,effortLabel:String,clockTime:String,toast(){},$:()=>null,
    stKit:{compact:String,num:String,skeletonRows:()=>'',empty:()=>'',errorBlock:()=>''},
    on(event,fn){const list=listeners.get(event)||[];list.push(fn);listeners.set(event,list);return()=>{};},
    api:{get:url=>{calls.push(url);throw Error('NO_API_FOR_RENDER');}}};
  const env={window:{MH,innerWidth:1200},URL:{createObjectURL:blob=>{csv.push(blob.parts.join(''));return 'blob:synthetic';},revokeObjectURL(){}},
    Blob:class {constructor(parts){this.parts=parts;}},document:{addEventListener(){},removeEventListener(){},body:{appendChild(){}},createElement:()=>({click(){},remove(){}})},
    setTimeout:()=>1,clearTimeout(){},requestAnimationFrame:()=>1,console};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../v05/js/view-usage.js'),'utf8'),env);
  for(const fn of listeners.get('usage:updated')||[])fn({totals:{},engines:[],daily:[],timeZone:'Asia/Shanghai',requests});
  MH.actions['us-range']({dataset:{n:'all'},closest:()=>false});MH.actions['us-view']({dataset:{view:'detail'},closest:()=>false});
  return {m,MH,calls,render:()=>MH.views.usage.render(),csv:()=>{MH.actions['us-csv']();return csv.at(-1);}};
}

test('live and server rows distinguish text latency from headers, reasoning and missing accounting', () => {
  const observation = {requestId:'live-request',identity:{model:'active'},latency:{totalMs:5600,firstByteMs:40,firstModelEventMs:100,
    firstModelEventKind:'reasoning'},usage:{reported:true,counts:{fresh:20,output:2}},bodyState:'reading'};
  const native = {id:'native-turn',kind:'turn',status:'ok',model:'native',ttftMs:2100};
  const f = fixture({status:'streaming',execution:{cacheObservations:[observation]}},[native]);
  const html = f.render();
  assert.match(html,/整轮首字<\/i><b>2\.10 s/);
  assert.doesNotMatch(html,/请求首字<\/i>|0\.00%/);
  observation.latency.firstOutputTextMs = 3400;
  assert.match(f.render(),/请求首字<\/i><b>3\.40 s/);
  assert.match(f.csv(), /单次请求/);
  delete observation.latency.firstOutputTextMs;
  observation.latency.firstModelEventKind = 'text';
  assert.match(f.render(),/请求首字<\/i><b>0\.10 s/);
});

test('a 53-minute tool-inclusive turn labels 10.6 t/s as whole-turn average output, never model generation speed',()=>{
  const f=fixture(),html=f.render();
  assert.match(html,/整轮平均输出/);assert.match(html,/整轮耗时/);assert.match(html,/10\.6 t\/s/);assert.match(html,/53 分 0 秒/);
  assert.match(html,/工具/);assert.match(html,/等待/);assert.match(html,/不代表.*首.*延迟|不是.*首.*延迟/);assert.match(html,/纯.*生成/);
  assert.doesNotMatch(html,/>输出速度<|>生成速度<|>TTFT</);assert.deepEqual(f.calls,[]);
});

test('the actual CSV action exports the same whole-turn units and keeps the original numeric calculation',()=>{
  const f=fixture(),csv=f.csv(),lines=csv.replace(/^\ufeff/,'').split('\r\n');
  assert.match(lines[0],/整轮耗时（秒）/);assert.match(lines[0],/整轮平均输出（t\/s）/);
  assert.doesNotMatch(lines[0],/输出速度|TTFT|首字/);assert.match(lines[1],/,3180,10\.6$/);assert.deepEqual(f.calls,[]);
});

test('per-request first-text observations cannot become the whole-turn first-text latency or generation rate',()=>{
  const f=fixture({execution:{cacheObservations:[
    {requestId:'first-fetch',sequence:1,ownerVerification:'verified',identity:{ownerSessionId:'owner',turnId:'turn'},usage:{ttft:{clientFirstTextMs:25}}},
    {requestId:'later-fetch',sequence:2,ownerVerification:'verified',identity:{ownerSessionId:'owner',turnId:'turn'},usage:{ttft:{clientFirstTextMs:9000}}},
  ],cacheObservationCoverage:{projectionOmitted:0,upstreamCoverage:'unknown'}}});
  const html=f.render();assert.match(html,/53 分 0 秒/);assert.match(html,/10\.6 t\/s/);
  assert.doesNotMatch(html,/25 ms|9000 ms|4512\.5|0 ms|首字.*0/);assert.deepEqual(f.calls,[]);
});

test('old or malformed timing stays unknown and is not backfilled as zero latency or infinite speed',()=>{
  for(const extra of [{startedAt:undefined,finishedAt:undefined},{startedAt:'invalid',finishedAt:'2026-11-15T00:53:00Z'},
    {startedAt:'2026-11-15T00:53:00Z',finishedAt:'2026-11-15T00:00:00Z'}]) {
    const f=fixture(extra),html=f.render(),csv=f.csv();
    assert.doesNotMatch(html,/NaN|Infinity|0 t\/s|0 ms/);assert.match(csv.split('\r\n')[1],/,,,$|,,$/);
    assert.deepEqual(f.calls,[]);
  }
});
