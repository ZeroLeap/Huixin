'use strict';
const crypto = require('node:crypto');
const record = x => !!x && typeof x === 'object' && !Array.isArray(x);
const fail = (code, status = 400) => Object.assign(new Error(code), {status});
const id = x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(x);
const str = (x, n = 1000) => typeof x === 'string' ? x.slice(0, n) : '';
const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const canonical = x => Array.isArray(x) ? x.map(canonical) : record(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
function fields(x, allowed) { if (!record(x) || Object.keys(x).some(k => !allowed.includes(k))) throw fail('invalid_fields'); }
const hasOnly = (x, allowed) => record(x) && Object.keys(x).every(k => allowed.includes(k));
const finite = (x, k) => x[k] === undefined || (typeof x[k] === 'number' && Number.isFinite(x[k]));
const count = (x, k) => x[k] === undefined || (Number.isSafeInteger(x[k]) && x[k] >= 0);
const stringEnum = x => Array.isArray(x) && x.length > 0 && x.length <= 100 &&
  x.every(v => typeof v === 'string' && v.length <= 500) && new Set(x).size === x.length;
// This is an explicit mobile subset, not a JSON Schema converter. Unknown constraints
// must disable remote answers before the display-only projection removes any fields.
function mobileSchemaSupported(schema) {
  if (!hasOnly(schema, ['type', '$schema', 'title', 'description', 'properties', 'required', 'additionalProperties']) ||
      schema.type !== 'object' || !record(schema.properties) ||
      (schema.additionalProperties !== undefined && schema.additionalProperties !== false)) return false;
  const entries = Object.entries(schema.properties);
  if (entries.length > 50 || entries.some(([name]) => !name || name.length > 200 || ['__proto__', 'prototype', 'constructor'].includes(name))) return false;
  if (schema.required !== undefined && (!Array.isArray(schema.required) ||
      schema.required.some(name => typeof name !== 'string' || !Object.hasOwn(schema.properties, name)) ||
      new Set(schema.required).size !== schema.required.length)) return false;
  const common = ['type', 'title', 'description', 'default'];
  for (const [, p] of entries) {
    if (!record(p)) return false;
    if (['title', 'description'].some(k => p[k] !== undefined && typeof p[k] !== 'string')) return false;
    if (p.type === 'string') {
      if (!hasOnly(p, [...common, 'minLength', 'maxLength', 'format', 'enum', 'enumNames']) ||
          !count(p, 'minLength') || !count(p, 'maxLength') ||
          (p.minLength !== undefined && p.maxLength !== undefined && p.minLength > p.maxLength) ||
          (p.format !== undefined && !['email', 'uri', 'date', 'date-time'].includes(p.format)) ||
          (p.enum !== undefined && !stringEnum(p.enum)) ||
          (p.enumNames !== undefined && (!Array.isArray(p.enumNames) || !p.enum || p.enumNames.length !== p.enum.length || p.enumNames.some(v => typeof v !== 'string')))) return false;
    } else if (p.type === 'number' || p.type === 'integer') {
      if (!hasOnly(p, [...common, 'minimum', 'maximum']) || !finite(p, 'minimum') || !finite(p, 'maximum') ||
          (p.minimum !== undefined && p.maximum !== undefined && p.minimum > p.maximum)) return false;
    } else if (p.type === 'boolean') {
      if (!hasOnly(p, common)) return false;
    } else if (p.type === 'array') {
      if (!hasOnly(p, [...common, 'items', 'minItems', 'maxItems']) || !count(p, 'minItems') || !count(p, 'maxItems') ||
          (p.minItems !== undefined && p.maxItems !== undefined && p.minItems > p.maxItems) ||
          !hasOnly(p.items, ['type', 'enum']) || p.items.type !== 'string' || !stringEnum(p.items.enum)) return false;
    } else return false;
  }
  return true;
}
function desktopOnlyApproval(card) {
  return card.requiresDesktop === true || card.highPrivilege === true || card.highRisk === true ||
    card.elevated === true || card.kind === 'permissions';
}
function projectInteraction(card) {
  const requiresDesktop = card.requiresDesktop === true || card.kind !== 'mcpForm' || !mobileSchemaSupported(card.requestedSchema);
  return {
    id: card.id, status: str(card.status, 40), kind: str(card.kind, 40),
    message: str(card.message, 4000), serverName: str(card.serverName, 200), requiresDesktop,
    ...(!requiresDesktop ? {requestedSchema: safeSchema(card.requestedSchema)} : {}),
  };
}
function safeSchema(x, depth = 0) {
  if (!record(x) || depth > 4) return undefined;
  const out = {};
  for (const k of ['type','title','description','format']) if (typeof x[k] === 'string') out[k] = str(x[k], 2000);
  for (const k of ['minimum','maximum','minLength','maxLength','minItems','maxItems']) if (Number.isFinite(x[k])) out[k] = x[k];
  if (x.additionalProperties === false) out.additionalProperties = false;
  for (const k of ['enum','enumNames','required']) if (Array.isArray(x[k])) out[k] = x[k].filter(v => typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))).slice(0, 100).map(v => typeof v === 'string' ? str(v, 500) : v);
  if (typeof x.const === 'string') out.const = str(x.const, 500);
  if (record(x.properties)) { out.properties = Object.create(null); for (const [k, v] of Object.entries(x.properties).slice(0, 50)) if (!['__proto__','prototype','constructor'].includes(k)) out.properties[str(k, 200)] = safeSchema(v, depth + 1); }
  if (record(x.items)) out.items = safeSchema(x.items, depth + 1);
  for (const k of ['oneOf','anyOf']) if (Array.isArray(x[k])) out[k] = x[k].slice(0, 100).map(v => safeSchema(v, depth + 1));
  return out;
}
function projectSession(s, alreadyProjected = false) {
  if (!record(s) || !id(s.id)) throw fail('invalid_session');
  const messages = (Array.isArray(s.messages) ? s.messages : []).slice(-80);
  const last = [...messages].reverse().find(m => m.role === 'agent');
  const generation = alreadyProjected ? s.generation : hash([s.id, s.engine || '', s.model || '', s.nativeIds || {}, last?.id || null]);
  if (!id(generation)) throw fail('invalid_generation');
  return {id:s.id,title:str(s.title,200),engine:str(s.engine,50),status:str(s.status || last?.status || 'idle',50),generation,
    messages: messages.filter(m => record(m) && id(m.id)).map(m => ({id:m.id,role:str(m.role,20),text:str(m.text,16000),status:str(m.status,40),engine:str(m.engine,40),createdAt:str(m.createdAt,50),
      approvals:(Array.isArray(m.approvals)?m.approvals:[]).slice(-20).filter(c=>id(c.id)).map(c=>({id:c.id,status:str(c.status,40),command:str(c.command,4000),reason:str(c.reason,2000),action:str(c.action,100),requiresDesktop:desktopOnlyApproval(c),decisions:(Array.isArray(c.decisions)?c.decisions:[]).filter(v=>['allow_once','allow_session','reject','cancel'].includes(v)),nativeOptions:(Array.isArray(c.nativeOptions)?c.nativeOptions:[]).slice(0,20).filter(o=>typeof o.optionId==='string').map(o=>({optionId:str(o.optionId,300),name:str(o.name,300),kind:str(o.kind,60)}))})),
      interactionRequests:(Array.isArray(m.interactionRequests)?m.interactionRequests:[]).slice(-20).filter(c=>id(c.id)).map(projectInteraction)
    }))};
}
function validateCommand(c) {
  const common=['clientRequestId','type','sessionId','generation'];
  const extra={send:['text'],stop:[],respondApproval:['requestId','optionId','decision'],respondInteraction:['requestId','action','content']};
  if (!record(c) || !Object.hasOwn(extra,c.type)) throw fail('invalid_command');
  fields(c,[...common,...extra[c.type]]);
  for(const k of ['clientRequestId','sessionId','generation']) if(!id(c[k])) throw fail('invalid_'+k);
  if(c.type==='send' && (typeof c.text!=='string' || !c.text.trim() || c.text.length>16000)) throw fail('invalid_text');
  if(c.type.startsWith('respond') && !id(c.requestId)) throw fail('invalid_requestId');
  if(c.type==='respondApproval') {
    if(Object.hasOwn(c,'optionId')===Object.hasOwn(c,'decision')) throw fail('invalid_approval');
    if(c.optionId!==undefined && (typeof c.optionId!=='string'||!c.optionId||c.optionId.length>300)) throw fail('invalid_option');
    if(c.decision!==undefined && !['allow_once','allow_session','reject','cancel'].includes(c.decision)) throw fail('invalid_decision');
  }
  if(c.type==='respondInteraction') {
    if(!['accept','decline','cancel'].includes(c.action)) throw fail('invalid_action');
    if(c.action!=='accept' && c.content!=null) throw fail('unexpected_content');
    if(c.action==='accept') { if(!record(c.content)||Object.keys(c.content).length>50) throw fail('invalid_content'); for(const [k,v] of Object.entries(c.content)) if(['__proto__','prototype','constructor'].includes(k)||!(typeof v==='string'||typeof v==='boolean'||(typeof v==='number'&&Number.isFinite(v))||(Array.isArray(v)&&v.length<=100&&v.every(x=>typeof x==='string')))) throw fail('invalid_content'); }
  }
  return structuredClone(c);
}
function checkTarget(c,s) {
  if(!s || s.id!==c.sessionId || s.generation!==c.generation) throw fail('stale_generation',409);
  if(c.type.startsWith('respond')) {
    const key=c.type==='respondApproval'?'approvals':'interactionRequests';
    const card=s.messages.flatMap(m=>m[key]||[]).find(x=>x.id===c.requestId);
    if(!card||card.status!=='pending') throw fail('expired_request',409);
    if (card.requiresDesktop || (c.type === 'respondInteraction' && (card.kind !== 'mcpForm' || !mobileSchemaSupported(card.requestedSchema))) ||
        (c.type === 'respondApproval' && desktopOnlyApproval(card))) throw fail('requires_desktop',409);
    if(c.type==='respondApproval' && c.optionId!==undefined && card.nativeOptions.filter(o=>o.optionId===c.optionId).length!==1) throw fail('invalid_option',409);
    if(c.type==='respondApproval' && c.decision!==undefined && c.decision!=='cancel' && !card.decisions.includes(c.decision)) throw fail('invalid_decision',409);
  }
}
module.exports={record,fail,id,str,hash,canonical,fields,projectSession,validateCommand,checkTarget};
