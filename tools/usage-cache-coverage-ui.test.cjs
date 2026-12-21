'use strict';
// Real usage page and popover with synthetic aggregate coverage; no external I/O.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const copy=value=>JSON.parse(JSON.stringify(value));
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function totals(patch={}) {return {inputTokens:900,outputTokens:100,totalTokens:1000,cachedInputTokens:120,cacheWriteInputTokens:10,reasoningOutputTokens:20,
  promptInputTokens:900,freshInputTokens:770,cacheHitReadTokens:80,cacheHitInputTokens:300,recordedTurns:3,unknownTurns:1,partialTurns:1,
  cacheHitUnknownTurns:2,inputUnknownTurns:1,inputBreakdownUnknownTurns:2,outputUnknownTurns:1,costUsd:null,...patch};}
function fixture(input=totals()) {
  const events=[],listeners=new Map(),calls=[];
  const MH={model:{sessions:[],tasks:[],children:new Map(),settings:{}},actions:{},views:{},esc,icon:()=>'',sym:()=>'',tile:()=>'',engineName:String,clockTime:String,$:()=>null,
    stKit:{compact:String,num:String,skeletonRows:()=>'',empty:()=>'',errorBlock:()=>''},
    on(name,fn){const list=listeners.get(name)||[];list.push(fn);listeners.set(name,list);return()=>{};},emit(name,value){events.push(name);for(const fn of listeners.get(name)||[])fn(value);},
    api:{get:route=>{calls.push(route);return Promise.reject(Error('NO_API_FOR_RENDER'));}}};
  const env={MH,window:{MH,innerWidth:1200},document:{addEventListener(){},removeEventListener(){}},setTimeout:()=>1,clearTimeout(){},requestAnimationFrame:()=>1,console};
  const context=vm.createContext(env);
  for(const name of ['usage-peek.js','view-usage.js']) {
    let source=fs.readFileSync(path.join(__dirname,'../v05/js',name),'utf8');
    if(name==='usage-peek.js')source=source.replace(/\}\)\(\);\s*$/,'MH.testCoveragePeek=body;})();');
    vm.runInContext(source,context);
  }
  const snapshot=value=>({totals:copy(value),engines:[{engine:'pi',...copy(value)}],timeZone:'Asia/Shanghai'});
  let server=snapshot(input);MH.emit('usage:updated',server);MH.actions['us-range']({dataset:{n:'all'},closest:()=>false});
  return {MH,events,calls,render:()=>MH.views.usage.render(),peek:()=>MH.testCoveragePeek(server),set:value=>{server=snapshot(value);MH.emit('usage:updated',server);},
    daily:rows=>{server={...snapshot(input),daily:copy(rows)};MH.emit('usage:updated',server);MH.actions['us-range']({dataset:{n:'7'},closest:()=>false});}};
}
function cacheKpi(html) {const cells=html.match(/<div class="us-kpi"[\s\S]*?(?=<div class="us-kpi"|<\/section>)/g)||[];return cells.find(cell=>cell.includes('>缓存命中率</div>'));}
function overall(html) {const kpi=cacheKpi(html);assert.ok(kpi);return /class="us-kpi-val[^"]*">([^<]*)/.exec(kpi)[1];}
function cacheRegion(html) {return cacheKpi(html)||((/<div class="up-head"[\s\S]*?<\/div>/.exec(html)||[''])[0]+(/<div[^>]*data-cache-sample[\s\S]*?<\/div>/.exec(html)||[''])[0]);}
function safe(html) {assert.doesNotMatch(html,/NaN|Infinity|费用 \$|\$0(?:\.0+)?/);}

test('mixed coverage preserves strict overall unknown and exposes the weighted known-sample ratio in both real UIs',()=>{
  const f=fixture();const page=f.render(),peek=f.peek();assert.equal(overall(page),'未知');
  for(const html of [page,peek]) {assert.match(html,/>已知样本命中率</);assert.match(html,/26\.7%/);assert.match(html,/已知样本缓存读取 80 token/);
    assert.match(html,/缓存口径已知 2\/4 轮/);assert.match(html,/未知 2 轮（缺失或无效）/);assert.doesNotMatch(html,/未知 3 轮|13\.3%|8\.9%/);safe(html);}
  assert.match(peek,/累计缓存命中率未知/);assert.deepEqual(f.calls,[]);
});

test('reported zero cache hits remain a real known-sample 0 percent with a positive denominator',()=>{
  const f=fixture(totals({cacheHitReadTokens:0,cachedInputTokens:0}));
  for(const html of [f.render(),f.peek()]) {assert.match(html,/已知样本命中率/);assert.match(html,/0%/);assert.match(html,/已知样本缓存读取 0 token/);assert.match(html,/2\/4 轮/);safe(html);}
  assert.equal(overall(f.render()),'未知');
});

test('whole-usage partial and missing cache coverage are distinct and never erase a valid paired sample',()=>{
  const f=fixture(totals({recordedTurns:2,unknownTurns:0,partialTurns:1,cacheHitUnknownTurns:0}));
  for(const html of [f.render(),f.peek()]) {assert.match(html,/26\.7%/);assert.match(html,/缓存口径已知 2\/2 轮/);assert.match(html,/1 轮用量不完整/);safe(html);}
  assert.equal(overall(f.render()),'未知');
});

test('missing coverage counters preserve paired values but never manufacture a zero or coverage fraction',()=>{
  for(const missing of [['cacheHitUnknownTurns'],['recordedTurns','unknownTurns','cacheHitUnknownTurns','partialTurns']]) {
    const value=totals();missing.forEach(key=>delete value[key]);const f=fixture(value);
    for(const html of [f.render(),f.peek()]) {assert.match(html,/26\.7%/);assert.match(html,/缓存覆盖轮次未知/);assert.doesNotMatch(html,/缓存口径已知 0\/|未知 0 轮|还没有用量记录/);safe(html);}
    assert.equal(overall(f.render()),'未知');
  }
});

test('all-unreported cache data and legacy raw buckets cannot be promoted to a sample percentage',()=>{
  for(const patch of [{cacheHitReadTokens:null,cacheHitInputTokens:null,cachedInputTokens:null,cacheHitUnknownTurns:4},
    {cacheHitReadTokens:undefined,cacheHitInputTokens:undefined,cacheHitUnknownTurns:undefined}]) {
    const f=fixture(totals(patch));for(const html of [f.render(),f.peek()]) {assert.doesNotMatch(cacheRegion(html),/26\.7%|13\.3%|0%/);safe(html);}assert.equal(overall(f.render()),'未知');
  }
});

test('impossible or unsafe sample pairs and coverage counts stay unknown rather than clamping or silently compensating',()=>{
  for(const patch of [{cacheHitReadTokens:400},{cacheHitReadTokens:-1},{cacheHitInputTokens:1.5},{cacheHitInputTokens:Number.MAX_SAFE_INTEGER+1},
    {cacheHitUnknownTurns:9},{partialTurns:4},{recordedTurns:Number.MAX_SAFE_INTEGER,unknownTurns:1}]) {
    const f=fixture(totals(patch));for(const html of [f.render(),f.peek()]) {assert.doesNotMatch(cacheRegion(html),/26\.7%|100%/);assert.match(html,/口径无效或冲突/);safe(html);}assert.equal(overall(f.render()),'未知');
  }
});

test('period totals weight paired denominators and cannot conceal an invalid daily source by aggregate compensation',()=>{
  const f=fixture(),today=new Date(),day=[today.getFullYear(),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0')].join('-');
  f.daily([{day,totals:totals({cacheHitReadTokens:80,cacheHitInputTokens:300})},{day,totals:totals({cacheHitReadTokens:30,cacheHitInputTokens:100})}]);
  assert.match(cacheKpi(f.render()),/27\.5%/);assert.doesNotMatch(cacheKpi(f.render()),/28\.4%/);
  f.daily([{day,totals:totals({cacheHitReadTokens:200,cacheHitInputTokens:100})},{day,totals:totals({cacheHitReadTokens:0,cacheHitInputTokens:1000})}]);
  assert.doesNotMatch(cacheKpi(f.render()),/18\.2%/);assert.match(cacheKpi(f.render()),/口径无效或冲突/);
});

test('full coverage keeps the existing overall ratio and does not double-count cache or reasoning in token totals',()=>{
  const f=fixture(totals({recordedTurns:2,unknownTurns:0,partialTurns:0,cacheHitUnknownTurns:0}));
  assert.equal(overall(f.render()),'26.7%');assert.match(f.peek(),/累计缓存命中率.*26\.7%/);
  assert.match(f.render(),/>1000</);assert.doesNotMatch(f.render(),/>1130</);safe(f.render());
});

test('separate one-sided daily counters cannot be combined into a fictitious paired sample',()=>{
  const f=fixture(),today=new Date(),day=[today.getFullYear(),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0')].join('-');
  f.daily([{day,totals:totals({cacheHitReadTokens:80,cacheHitInputTokens:null})},{day,totals:totals({cacheHitReadTokens:null,cacheHitInputTokens:300})}]);
  assert.equal(overall(f.render()),'未知');assert.doesNotMatch(cacheKpi(f.render()),/26\.7%/);assert.match(cacheKpi(f.render()),/缓存覆盖轮次未知/);
});

test('a daily row missing both paired counters cannot claim full coverage or erase another valid sample',()=>{
  const f=fixture(),today=new Date(),day=[today.getFullYear(),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0')].join('-');
  const complete={recordedTurns:2,unknownTurns:0,partialTurns:0,cacheHitUnknownTurns:0};
  f.daily([{day,totals:totals(complete)},{day,totals:totals({...complete,cacheHitReadTokens:null,cacheHitInputTokens:null})}]);
  assert.equal(overall(f.render()),'未知');assert.match(cacheKpi(f.render()),/26\.7%/);assert.match(cacheKpi(f.render()),/缓存覆盖轮次未知/);assert.doesNotMatch(cacheKpi(f.render()),/缓存口径已知 4\/4/);
  f.daily([{day,totals:totals(complete)},{day,totals:totals({...complete,cacheHitReadTokens:null,cacheHitInputTokens:null,cacheHitUnknownTurns:2})}]);
  assert.equal(overall(f.render()),'未知');assert.match(cacheKpi(f.render()),/26\.7%/);assert.match(cacheKpi(f.render()),/缓存口径已知 2\/4/);
});

test('a late cache-accounting-only update invalidates the popover even if raw SDK counters are unchanged',()=>{
  const f=fixture(),msg={id:'m',taskId:'task',role:'agent',status:'completed',usage:{inputTokens:100,outputTokens:10,totalTokens:110,cachedInputTokens:0,cacheWriteInputTokens:0,
    usageSource:'pi_turn',cacheAccounting:{version:1,complete:false}}};
  f.MH.emit('session',{id:'s',messages:[msg]});f.events.length=0;
  const next=copy(msg);next.usage.cacheAccounting.complete=true;
  f.MH.emit('session',{id:'s',messages:[next]});assert.ok(f.events.includes('usage:stale'),'metadata changes must invalidate cached summary');
  assert.deepEqual(f.calls,[]);
});
