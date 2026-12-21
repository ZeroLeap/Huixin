'use strict';
// Real renderer with synthetic public activity records. No browser/model/CLI/data.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const copy = value => JSON.parse(JSON.stringify(value));
function fixture(options = {}) {
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const MH = {esc,rich:esc,icon:()=>'',sym:()=>'',tile:()=>'',engineName:String,effortLabel:String,modeLabel:String,tokens:String,basename:String,
    model:{settings:{autoCollapse:options.autoCollapse === true},task:()=>null,modelInfo:()=>null,modelSource:()=>null}};
  const context=vm.createContext({window:{MH},CSS:{escape:String}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../v05/js/agent-view.js'),'utf8'),context);
  return {MH,context,render:(m,ui={},extra={})=>MH.msg.agentHtml(m,{session:{id:'synthetic-owner',engine:'pi'},ui,...extra})};
}
let observedSequence=0;
const thought=(id,text)=>({id,type:'thought',text,sequence:++observedSequence});
const text=(id,value,phase='commentary')=>({id,type:'text',text:value,phase,sequence:++observedSequence});
const tool=(id,itemId)=>({id,type:'tool',itemId,sequence:++observedSequence});
const items=()=>[{id:'tool-one',type:'commandExecution',command:'synthetic-command-one',output:'OUTPUT_ONE',status:'completed'},
  {id:'tool-two',type:'commandExecution',command:'synthetic-command-two',output:'OUTPUT_TWO',status:'completed'}];
const activity=()=>[thought('thought-one','THOUGHT_ONE'),text('text-one','OPENING_ONE'),tool('tool-activity-one','tool-one'),
  thought('thought-two','THOUGHT_TWO'),text('text-two','PROGRESS_TWO'),tool('tool-activity-two','tool-two')];
const message=extra=>({id:'m',taskId:'t',turnId:'turn',role:'agent',engine:'pi',status:'streaming',text:'STALE_OPENING_M_TEXT',
  execution:{thoughts:[{text:'THOUGHT_ONE'},{text:'THOUGHT_TWO'}],items:items(),activity:activity()},...extra});
function inOrder(html, values) { let previous=-1; for(const value of values) {const next=html.indexOf(value);assert.ok(next>previous,`${value} must follow the prior observed block`);previous=next;} }

test('ordered public activity renders thought/text/tool interleaving without trailing the opening commentary',()=>{
  const f=fixture(), m=message(), html=f.render(m,{'m:it:tool-one':true,'m:it:tool-two':true});
  inOrder(html,['THOUGHT_ONE','OPENING_ONE','synthetic-command-one','THOUGHT_TWO','PROGRESS_TWO','synthetic-command-two']);
  assert.doesNotMatch(html,/STALE_OPENING_M_TEXT/);
  assert.equal((html.match(/class="pr-row/g)||[]).length,2,'each referenced tool renders once');
  assert.match(html,/OUTPUT_ONE/); assert.match(html,/OUTPUT_TWO/);
  assert.match(html,/data-activity-phase="commentary"/);
  assert.doesNotMatch(html,/data-activity-phase="final"/);
});

test('a terminal authoritative final is one final block after the ordered history',()=>{
  const f=fixture(), m=message({status:'completed'}); m.execution.activity.push(text('text-final','FINAL_ANSWER','final')); m.execution.finalText='FINAL_ANSWER';
  const html=f.render(m); inOrder(html,['OPENING_ONE','synthetic-command-one','PROGRESS_TWO','synthetic-command-two','FINAL_ANSWER']);
  assert.match(html,/data-activity-phase="final"/); assert.equal((html.match(/FINAL_ANSWER/g)||[]).length,1);
  assert.doesNotMatch(html,/STALE_OPENING_M_TEXT/);
});

test('running, failed and interrupted partial text is never promoted to a final answer',()=>{
  for(const status of ['streaming','failed','interrupted']) {
    const f=fixture(),m=message({status}); m.execution.activity.push(text('text-partial','RECEIVED_PARTIAL','partial')); m.execution.finalText='RECEIVED_PARTIAL';
    const html=f.render(m); assert.match(html,/RECEIVED_PARTIAL/); assert.doesNotMatch(html,/data-activity-phase="final"/);
  }
});

test('an explicit empty final cannot resurrect opening m.text or label commentary as the final answer',()=>{
  const f=fixture(),m=message({status:'completed'}); m.execution.finalText='';
  const html=f.render(m); assert.match(html,/OPENING_ONE/); assert.match(html,/PROGRESS_TWO/);
  assert.doesNotMatch(html,/STALE_OPENING_M_TEXT|data-activity-phase="final"/);
});

test('a newly received text replaces same-length old content and changes streaming and ended signatures',()=>{
  const f=fixture();
  for(const status of ['streaming','completed']) {
    const m=message({status}), before=f.MH.msg.sig(m); m.execution.activity[4].text='PROGRESS_NEW';
    assert.notEqual(f.MH.msg.sig(m),before); const html=f.render(m); assert.match(html,/PROGRESS_NEW/); assert.doesNotMatch(html,/PROGRESS_TWO|STALE_OPENING_M_TEXT/);
  }
});

test('collapsed thinking exposes the latest received summary while each original block remains independently expandable',()=>{
  const f=fixture({autoCollapse:true}),m=message(),html=f.render(m);
  assert.match(html,/data-activity-id="thought-two"/); assert.match(html,/am-fold-sum">THOUGHT_TWO/);
  const keys=[...html.matchAll(/class="am-thought-head[^>]*data-key="([^"]+)"/g)].map(match=>match[1]);
  assert.equal(keys.length,2); assert.notEqual(keys[0],keys[1]);
  const opened=f.render(m,{[keys[0]]:true,[keys[1]]:true}); assert.match(opened,/am-thought-body[^]*THOUGHT_ONE/); assert.match(opened,/THOUGHT_TWO/);
  m.execution.activity[3].text='THOUGHT_TWO_LATEST'; assert.match(f.render(m),/am-fold-sum">THOUGHT_TWO_LATEST/);
});

test('consecutive tools share a compact fold without moving text across tool boundaries',()=>{
  const f=fixture(),m=message(); m.execution.activity=[text('before','BEFORE_TOOLS'),tool('one','tool-one'),tool('two','tool-two'),text('after','AFTER_TOOLS')];
  const html=f.render(m); inOrder(html,['BEFORE_TOOLS','synthetic-command-one','synthetic-command-two','AFTER_TOOLS']);
  assert.equal((html.match(/class="am-process am-fold/g)||[]).length,1);
  assert.equal((html.match(/class="pr-row/g)||[]).length,2);
});

test('automatic folding keeps earlier finished tool groups compact while preserving explicit choices',()=>{
  const f=fixture({autoCollapse:true}),m=message(); m.execution.items[1].status='running';
  const html=f.render(m), processKeys=[...html.matchAll(/class="am-process-head[^>]*data-key="([^"]+)"/g)].map(match=>match[1]);
  assert.equal(processKeys.length,2); assert.doesNotMatch(html,/synthetic-command-one/); assert.match(html,/synthetic-command-two/);
  const opened=f.render(m,{[processKeys[0]]:true,[processKeys[1]]:false}); assert.match(opened,/synthetic-command-one/);
  const fresh=fixture({autoCollapse:true}).render(m,{[processKeys[0]]:true,[processKeys[1]]:false});
  assert.doesNotMatch(fresh,/synthetic-command-two/); assert.match(fresh,/synthetic-command-one/);
});

test('live stream frames follow only the latest text block and stop its caret once a tool follows',()=>{
  const f=fixture(),m=message(); m.execution.activity=[text('first','OLD'),text('latest','NEW')];
  const first=f.MH.msg.streamFrame(null,m,{painted:true});
  m.execution.activity[1].text='NEW APPEND'; const second=f.MH.msg.streamFrame(first,m,{painted:true});
  assert.equal(second.text,'NEW APPEND'); assert.equal(second.active,true); assert.equal(second.append,true);
  const live=f.render(m,{}, {streamActive:true}); assert.match(live,/class="am-text is-streaming/); assert.match(live,/am-activity-text/);
  m.execution.activity.push(tool('latest-tool','tool-one')); const afterTool=f.MH.msg.streamFrame(second,m,{painted:true});
  assert.equal(afterTool.active,false); assert.equal(afterTool.append,false); assert.doesNotMatch(f.render(m,{}, {streamActive:true}),/am-text is-streaming/);
  m.execution.activity.push(text('new-message','NEW APPEND MORE')); const replacement=f.MH.msg.streamFrame(second,m,{painted:true});
  assert.equal(replacement.active,false,'new block identity must not animate against an earlier block');
});

test('live tool progress is visible without inventing model text and full output remains expandable',()=>{
  const f=fixture(),m=message(); m.execution.activity=[tool('one','tool-one')]; m.execution.items[0]={...items()[0],status:'running',progress:'first line\nACTUAL_PROGRESS_NOW',output:'ACTUAL_PROGRESS_FULL'};
  const html=f.render(m); assert.match(html,/ACTUAL_PROGRESS_NOW/); assert.doesNotMatch(html,/STALE_OPENING_M_TEXT|data-activity-type="text"/);
  assert.match(f.render(m,{'m:it:tool-one':true}),/ACTUAL_PROGRESS_FULL/);
});

test('missing or malformed ordering evidence retains the existing legacy renderer rather than guessing',()=>{
  const f=fixture(),m=message(); delete m.execution.activity;
  const legacy=f.render(m); assert.match(legacy,/STALE_OPENING_M_TEXT/); assert.match(legacy,/am-thought/); assert.match(legacy,/am-process/);
  m.execution.activity=[{type:'unknown',id:'invalid'}]; assert.match(f.render(m),/STALE_OPENING_M_TEXT/);
});

test('an ordered empty activity is authoritative and never falls back to stale merged text',()=>{
  const f=fixture(),m=message(); m.execution={activity:[],finalText:'',items:[],thoughts:[]};
  assert.doesNotMatch(f.render(m),/STALE_OPENING_M_TEXT/);
});

test('multiple accepted continuation blocks render once in their observed positions, without adding the combined final again',()=>{
  const f=fixture(),m=message({status:'completed'});
  m.execution.activity=[text('before','EARLY_COMMENTARY'),tool('one','tool-one'),text('answer-first','ACCEPTED_PREFIX','final'),text('answer-last','ACCEPTED_SUFFIX','final')];
  m.execution.finalText='ACCEPTED_PREFIXACCEPTED_SUFFIX'; m.execution.finalActivityIds=['answer-first','answer-last']; m.execution.finalActivityId='answer-last';
  const html=f.render(m); inOrder(html,['EARLY_COMMENTARY','synthetic-command-one','ACCEPTED_PREFIX','ACCEPTED_SUFFIX']);
  assert.equal((html.match(/ACCEPTED_PREFIX/g)||[]).length,1); assert.equal((html.match(/ACCEPTED_SUFFIX/g)||[]).length,1);
  assert.equal((html.match(/data-activity-phase="final"/g)||[]).length,2);
  assert.equal((html.match(/class="am-text"/g)||[]).length,1);
});

test('actual copy action uses authoritative final or accepted partial text including explicit empty strings',async()=>{
  const f=fixture(),writes=[],toasts=[];
  Object.assign(f.MH,{actions:{},views:{},toast:value=>toasts.push(value)});
  f.context.navigator={clipboard:{writeText:async value=>writes.push(value)}};
  let current;
  f.MH.model.session=()=>({id:'synthetic-owner',messages:[current]});
  const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-thread.js'),'utf8').replace('let ctx = null;','let ctx = null; window.mountChronologyTest = value => { ctx = value; };');
  vm.runInContext(source,f.context); f.context.window.mountChronologyTest({id:'synthetic-owner'});
  const cappedFinal='FULL_300K_PREFIX'+ 'f'.repeat(300000)+'FULL_300K_END';
  const preservedFinal='FULL_1MIB_PREFIX'+ 'g'.repeat(1048576)+'FULL_1MIB_END';
  for(const [extra,expected] of [
    [{execution:{finalText:'AUTHORITATIVE_FINAL'},finalText:'M_FINAL'},'AUTHORITATIVE_FINAL'],
    [{execution:{finalText:'',partialText:'DO_NOT_FALL_BACK'},finalText:'M_FINAL'},''],
    [{status:'failed',execution:{partialText:'ACCEPTED_PARTIAL'},finalText:'OLDER_FINAL'},'ACCEPTED_PARTIAL'],
    [{status:'interrupted',execution:{partialText:''},finalText:'OLDER_FINAL'},''],
    [{execution:{},finalText:'M_FINAL'},'M_FINAL'],
    [{execution:{},finalText:''},''],
    [{execution:{}},'STALE_OPENING_M_TEXT'],
    [{execution:{finalText:cappedFinal,activityCoverage:{complete:false}}},cappedFinal],
    [{execution:{activityCoverage:{answerTextOmitted:true,answerMappingComplete:true,complete:false}},finalText:preservedFinal},preservedFinal],
  ]) {
    current=message({status:'completed',...extra}); await f.MH.actions['th-copy']({dataset:{mid:'m'}}); await Promise.resolve();
    assert.equal(writes.at(-1),expected);
    const html=f.render(current);
    assert.equal(/data-action="th-copy"/.test(html),Boolean(expected) && current.status!=='streaming');
  }
});

test('actual workflow status line consumes latest ordered activity and falls back only for old records',()=>{
  const f=fixture(); let m=message(),fallbacks=0;
  Object.assign(f.MH,{actions:{},views:{}});
  const workflow={id:'wf',status:'running',steps:[{engine:'pi',status:'running'}]};
  Object.assign(f.MH.model,{session:()=>null,sessionStatus:()=>({key:'running'}),workflowProgress:()=>({workflow,index:0,total:1}),
    lastAgent:()=>m,sessionTasks:()=>[],childrenOf:()=>[],pendingApprovals:()=>[],stepLabel:()=> 'SYNTHETIC_STEP',liveText:()=>{fallbacks++;return 'OLD_BUCKET_STATUS';}});
  const source=fs.readFileSync(path.join(__dirname,'../v05/js/view-thread.js'),'utf8').replace('let ctx = null;','let ctx = null; window.renderChronologyStatusTest = statusHtml;');
  vm.runInContext(source,f.context);
  const render=()=>f.context.window.renderChronologyStatusTest({id:'synthetic-owner'});
  assert.match(render(),/已完成工具：synthetic-command-two/); assert.equal(fallbacks,0);
  m.execution.activity.push(thought('new-thought','LATEST_REAL_THOUGHT')); assert.match(render(),/LATEST_REAL_THOUGHT/); assert.equal(fallbacks,0);
  m.execution.activity.push(text('new-commentary','LATEST_REAL_COMMENTARY')); assert.match(render(),/LATEST_REAL_COMMENTARY/); assert.equal(fallbacks,0);
  m.execution.activity.push(thought('hidden-thought','DO_NOT_EXPOSE_HIDDEN_THOUGHT')); m.showThoughts=false;
  assert.doesNotMatch(render(),/DO_NOT_EXPOSE_HIDDEN_THOUGHT/); assert.match(render(),/LATEST_REAL_COMMENTARY/); assert.equal(fallbacks,0);
  m.execution.items[0]={...items()[0],status:'running',progress:'LOG_BEFORE\nACTUAL_TOOL_PROGRESS'};
  m.execution.activity.push(tool('new-tool','tool-one')); assert.match(render(),/ACTUAL_TOOL_PROGRESS/); assert.equal(fallbacks,0);
  delete m.execution.activity; assert.match(render(),/OLD_BUCKET_STATUS/); assert.equal(fallbacks,1);
});

test('disabled thinking cannot leak through the live activity selector or the rendered body',()=>{
  const f=fixture(),m=message({showThoughts:false}); m.execution.activity=[thought('hidden','PRIVATE_DISABLED_THOUGHT')];
  assert.equal(f.MH.msg.liveActivityText(m),''); assert.doesNotMatch(f.render(m),/PRIVATE_DISABLED_THOUGHT/);
});

test('activity caps are disclosed and a truncated final offers complete copy only from a preserved authoritative answer',()=>{
  const f=fixture(),m=message({status:'completed'}); const full='ORIGINAL_PREFIX'+ 'x'.repeat(300000)+'RETAINED_TAIL';
  const row=text('large-final','RETAINED_TAIL','final'); row.textTruncated=true;
  m.execution={activity:[row],items:[],finalText:full,finalActivityIds:[row.id],finalActivityId:row.id,
    activityCoverage:{omittedEntries:44,truncatedTextChars:37856,answerMappingComplete:true,answerTextOmitted:false,complete:false}};
  const html=f.render(m); assert.match(html,/省略 44 条/); assert.match(html,/37856 个字符/); assert.match(html,/仅显示末尾/);
  assert.match(html,/复制可取得完整最终答复/); assert.match(html,/data-tip="复制完整最终答复"/); assert.match(html,/RETAINED_TAIL/);
  assert.doesNotMatch(html,/ORIGINAL_PREFIX/,'the full combined answer must not be injected again into the last activity');
  const before=f.MH.msg.sig(m); m.execution.activityCoverage.omittedEntries=45; assert.notEqual(f.MH.msg.sig(m),before);
  delete m.execution.finalText; delete m.finalText;
  assert.doesNotMatch(f.render(m),/复制可取得完整最终答复|data-tip="复制完整最终答复"/);
});

test('answers beyond the projection copy limit use preserved m.finalText without pretending the capped body is complete',()=>{
  const f=fixture(),full='FULL_OVER_1MIB'+ 'y'.repeat(1048576)+'SAFE_TAIL',m=message({status:'completed',finalText:full});
  const row=text('oversize-final','SAFE_TAIL','final'); row.textTruncated=true;
  m.execution={activity:[row],items:[],finalActivityIds:[row.id],finalActivityId:row.id,
    activityCoverage:{omittedEntries:0,truncatedTextChars:full.length-9,answerTextOmitted:true,answerMappingComplete:true,complete:false}};
  const html=f.render(m); assert.match(html,/仅显示末尾/); assert.match(html,/data-tip="复制完整最终答复"/); assert.match(html,/data-activity-phase="final"/);
  assert.equal(f.MH.msg.replyText(m),full); assert.doesNotMatch(html,/FULL_OVER_1MIB/);
});
