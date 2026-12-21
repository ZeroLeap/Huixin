'use strict';
const path = require('node:path');
const {record, fail, id, str, fields, projectSession, validateCommand, checkTarget} = require('./protocol.cjs');
const list = value => Array.isArray(value) ? value : [];
const optionalString = (c, key, max) => { if (c[key] !== undefined && (typeof c[key] !== 'string' || !c[key] || c[key].length > max)) throw fail('invalid_' + key); };

function relativeFile(value, root) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return null;
  const windows = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(root || '');
  const api = windows ? path.win32 : path.posix;
  let relative = value;
  if (api.isAbsolute(value)) {
    if (typeof root !== 'string' || !api.isAbsolute(root)) return null;
    relative = api.relative(root, value);
  }
  relative = relative.replace(/\\/g, '/');
  if (!relative || relative.startsWith('/') || /^[A-Za-z]:/.test(relative) || relative.split('/').includes('..')) return null;
  return relative.slice(0, 1000);
}
function projectExecution(ex, root, preserve = false) {
  if (!record(ex)) return undefined;
  const plan = list(Array.isArray(ex.plan) ? ex.plan : ex.plan?.steps).slice(0, 100).filter(record).map(p => ({step:str(p.step || p.title, 500), status:['pending','in_progress','completed'].includes(p.status) ? p.status : 'pending'}));
  const thoughts = str(typeof ex.thoughts === 'string' ? ex.thoughts : list(ex.thoughts).map(t => typeof t === 'string' ? t : t?.text || '').join('\n\n'), 2000);
  const out = {plan, items:[], thoughts, ...(ex.itemsTruncated === true ? {itemsTruncated:true} : {}),...(ex.planTruncated === true ? {planTruncated:true} : {})};
  for (const item of list(ex.items).filter(record)) {
    const sources=[...list(item.files)];
    for(const d of list(item.diffs).filter(record))if(!sources.some(f=>f?.path===d.path))sources.push(d);
    const files = sources.slice(0, 100).map(file => {
      if (!record(file)) return null;
      const filename = relativeFile(file.path, root);
      if (!filename) return null;
      const linked = list(item.diffs).find(d => d?.path === file.path || d?.path === filename);
      let diff = typeof file.diff === 'string' ? file.diff : typeof linked?.diff === 'string' ? linked.diff : '';
      const replacement=typeof file.oldText==='string' || typeof file.newText==='string' ? file : linked;
      if(!diff && replacement && (typeof replacement.oldText==='string' || typeof replacement.newText==='string')) {
        const before=(replacement.oldText || '').split('\n'),after=(replacement.newText || '').split('\n');
        if(!replacement.oldText)before.length=0;if(!replacement.newText)after.length=0;
        let start=0,end=0;
        while(start<before.length && start<after.length && before[start]===after[start])start++;
        while(end<before.length-start && end<after.length-start && before[before.length-1-end]===after[after.length-1-end])end++;
        diff=['--- a/'+filename,'+++ b/'+filename,...before.slice(start,before.length-end).map(l=>'-'+l),...after.slice(start,after.length-end).map(l=>'+'+l)].join('\n');
      }
      if (root) diff = diff.split(root).join('.').split(root.replace(/\\/g, '/')).join('.');
      // Diff headers can contain machine paths even when file.path was already relative.
      diff = diff.replace(/^(---|\+\+\+)\s+([^\n]+)$/gm, (line, sign, value) => {
        if (value === '/dev/null') return sign + ' /dev/null';
        const safe = relativeFile(value.replace(/^[ab]\//, ''), root);
        return sign + ' ' + (safe || filename);
      });
      const lines = diff.split('\n');
      return {path:filename,kind:['add','update','delete'].includes(file.kind) ? file.kind : 'update',
        added:preserve && Number.isSafeInteger(file.added) && file.added >= 0 ? file.added : lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length,
        removed:preserve && Number.isSafeInteger(file.removed) && file.removed >= 0 ? file.removed : lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length,
        diff:diff.slice(0, 6000),diffTruncated:file.diffTruncated === true || diff.length > 6000};
    }).filter(Boolean);
    const output = typeof item.output === 'string' ? item.output : '';
    out.items.push({id:str(item.id, 160),type:['commandExecution','fileChange','mcpToolCall','webSearch','reasoning'].includes(item.type) ? item.type : 'other',
      title:str(item.title, 500),status:['failed','declined','error'].includes(item.status) ? 'failed' : ['completed','succeeded','done'].includes(item.status) ? 'completed' : 'inProgress',
      command:str(item.command, 4000),...(Number.isInteger(item.exitCode) ? {exitCode:item.exitCode} : {}),
      ...(Number.isFinite(item.durationMs) && item.durationMs >= 0 ? {durationMs:item.durationMs} : {}),
      output:output.slice(-2000),outputTruncated:item.outputTruncated === true || output.length > 2000,files});
  }
  while (Buffer.byteLength(JSON.stringify(out)) > 65536 && out.items.length) { out.items.shift(); out.itemsTruncated = true; }
  while (Buffer.byteLength(JSON.stringify(out)) > 65536 && out.plan.length) { out.plan.pop(); out.planTruncated = true; }
  return out;
}
function projectSessionV2(s, preserveGeneration = false, options = {}) {
  if (!record(s) || !id(s.id)) throw fail('invalid_session');
  const base = projectSession(s, preserveGeneration);
  const messages = list(s.messages).slice(-500).filter(m => record(m) && id(m.id));
  const safe = [];
  for (let offset = 0; offset < messages.length; offset += 80) {
    const chunk = messages.slice(offset, offset + 80);
    safe.push(...projectSession({...s, messages:chunk, generation:base.generation}, true).messages.map((m, i) => ({...m,
      ...(m.role === 'agent' && record(chunk[i].execution) ? {execution:projectExecution(chunk[i].execution, options.projectRoot, preserveGeneration)} : {})})));
  }
  return {...projectIndex({...s, generation:base.generation}), executionMode:str(s.executionMode, 40), effort:str(s.effort, 80), messages:safe,...(s.messagesTruncated === true ? {messagesTruncated:true} : {})};
}
function projectIndex(s) {
  if (!record(s) || !id(s.id)) throw fail('invalid_session');
  const messages = list(s.messages), last = [...messages].reverse().find(m => m?.role === 'agent');
  const pending = {approvals:0, inputs:0, interactions:0};
  for (const m of messages) {
    pending.approvals += list(m?.approvals).filter(c => c?.status === 'pending').length;
    pending.inputs += list(m?.userInputs).filter(c => c?.status === 'pending').length;
    pending.interactions += list(m?.interactionRequests).filter(c => c?.status === 'pending').length;
  }
  if (record(s.pending)) for (const key of Object.keys(pending)) if (Number.isSafeInteger(s.pending[key]) && s.pending[key] >= 0) pending[key] = Math.max(pending[key], s.pending[key]);
  let status = pending.approvals + pending.inputs + pending.interactions > 0 ? 'waiting'
    : s.busy || s.taskStatus === 'running' || ['running','streaming','stopping'].includes(s.status) || ['running','streaming','stopping'].includes(last?.status) ? 'running'
    : s.status === 'queued' || s.taskStatus === 'queued' ? 'queued'
    : s.status === 'paused' || s.workflowStatus === 'paused' ? 'paused'
    : last?.error || ['error','failed'].includes(last?.status) || s.status === 'failed' ? 'failed' : 'idle';
  if (!messages.length && ['waiting','running','queued','paused','failed','idle'].includes(s.status)) status = s.status;
  const project = record(s.project) && id(s.project.id) ? {id:s.project.id,label:str(s.project.label, 200)} : null;
  const preview = str(last?.text ?? s.preview, 16000).replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1').replace(/<[^>]*>/g, '').replace(/[`*_~#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 140);
  return {id:s.id,title:str(s.title, 200),project,engine:str(s.engine, 50),model:str(s.model, 200),status,
    parentSessionId:id(s.parentSessionId) ? s.parentSessionId : null,workflowId:id(s.workflowId) ? s.workflowId : null,pinned:s.pinned === true,
    updatedAt:str(s.updatedAt, 50),lastActivityAt:str(s.lastActivityAt || s.updatedAt || s.createdAt, 50),
    rev:Number.isSafeInteger(s.rev) && s.rev >= 0 ? s.rev : 0,preview,pending,
    generation:id(s.generation) ? s.generation : projectSession(s).generation,
    ...(s.deleted === true ? {deleted:true} : {})};
}
function projectMeta(meta) {
  meta = record(meta) ? meta : {};
  const defaults = record(meta.defaults) ? meta.defaults : {};
  return {projects:list(meta.projects).filter(p => id(p?.id)).slice(0, 1000).map(p => ({id:p.id,label:str(p.label, 200)})),
    engines:list(meta.engines).filter(e => id(e?.id)).slice(0, 100).map(e => ({id:e.id,name:str(e.name || e.label || e.id, 100),available:e.available === true,
      models:list(e.models).filter(m => {const value=typeof m==='string'?m:m?.id;return typeof value==='string'&&value.length>0&&value.length<=200;}).slice(0, 1000).map(m => typeof m === 'string' ? {id:m,name:m,efforts:[]} : ({id:str(m.id,200),name:str(m.name || m.label || m.id,200),efforts:list(m.efforts || m.reasoningEfforts).filter(v => typeof v === 'string').slice(0,20).map(v => str(v,80))}))})),
    defaults:{engine:str(defaults.engine, 50),model:str(defaults.model, 200),effort:str(defaults.effort, 80),executionMode:['read-only','project','full'].includes(defaults.executionMode) ? defaults.executionMode : 'read-only'},
    teams:list(meta.teams).filter(t => id(t?.id)).slice(0, 100).map(t => ({id:t.id,name:str(t.name, 200),steps:list(t.steps).slice(0,100).map(step => ({engine:str(step?.engine,50),role:str(step?.role,200)}))}))};
}
function validateAppCommand(c) {
  if (!record(c)) throw fail('invalid_command');
  const extra = {send:['text','engine','model','effort'],stop:[],respondApproval:['requestId','optionId','decision'],respondInteraction:['requestId','action','content'],
    createSession:['projectId','engine','model','effort','executionMode','text','title'],steer:['text'],setSession:['title','pinned','archived'],resumeWorkflow:['workflowId']};
  if (!Object.hasOwn(extra, c.type)) throw fail('invalid_command');
  fields(c, ['clientRequestId','type',...(c.type === 'createSession' ? [] : ['sessionId','generation']),...extra[c.type]]);
  if (!id(c.clientRequestId)) throw fail('invalid_clientRequestId');
  if (c.type !== 'createSession') for (const key of ['sessionId','generation']) if (!id(c[key])) throw fail('invalid_' + key);
  if (['send','steer','createSession'].includes(c.type) && (typeof c.text !== 'string' || !c.text.trim() || c.text.length > 16000)) throw fail('invalid_text');
  if (['send','createSession'].includes(c.type)) for (const [key, max] of [['engine',50],['model',200],['effort',80]]) optionalString(c,key,max);
  if (c.type === 'createSession') {
    if (!id(c.projectId)) throw fail('invalid_projectId');
    if (!id(c.engine)) throw fail('invalid_engine');
    if (c.executionMode === 'full') throw fail('full_access_desktop_only',403);
    if (!['read-only','project'].includes(c.executionMode)) throw fail('invalid_executionMode');
    optionalString(c,'title',200);
  } else if (c.type === 'setSession') {
    optionalString(c,'title',200);
    for (const key of ['pinned','archived']) if (c[key] !== undefined && typeof c[key] !== 'boolean') throw fail('invalid_' + key);
    if (!['title','pinned','archived'].some(k => Object.hasOwn(c,k))) throw fail('invalid_command');
  } else if (c.type === 'resumeWorkflow') { if (!id(c.workflowId)) throw fail('invalid_workflowId'); }
  else if (['send','stop','respondApproval','respondInteraction'].includes(c.type)) {
    const raw = {...c}; for (const k of ['engine','model','effort']) delete raw[k]; validateCommand(raw);
  }
  return structuredClone(c);
}
function checkAppTarget(c, s, meta) {
  if (c.type === 'createSession') {
    if (!list(meta?.projects).some(p => p.id === c.projectId)) throw fail('unknown_project',409);
    const engine = list(meta?.engines).find(e => e.id === c.engine);
    if (!engine || !engine.available) throw fail('engine_unavailable',409);
    // The desktop validates model/effort against its live source bindings.
    return;
  }
  checkTarget(c,s);
  if (c.type === 'resumeWorkflow' && s.workflowId !== c.workflowId) throw fail('workflow_not_shared',403);
}
module.exports = {projectSessionV2, projectIndex, projectMeta, validateAppCommand, checkAppTarget};
