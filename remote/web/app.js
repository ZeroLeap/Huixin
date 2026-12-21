/* Huixin remote mobile: real same-origin API only; no persistent token, message or answer store. */
'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const state = { csrf: '', sessions: [], selected: '', device: {}, fresh: false, freshUntil: 0, snapshotServerTime: NaN, refreshing: false, authenticated: false, networkError: false, loginMode: 'pairing', receipts: new Map(), submitting: new Set(), receiptKeys: new Map() };
  const labels = { idle:'待命', running:'执行中', streaming:'回复中', interrupted:'已中断', pending:'等待处理', starting:'启动中', stopping:'正在停止', paused:'已暂停', queued:'排队中', waiting:'等待确认', waiting_approval:'等待审批', waiting_input:'等待输入', completed:'已完成', stopped:'已停止', failed:'失败', cancelled:'已取消', canceled:'已取消', accepted:'已接受', declined:'已拒绝', rejected:'已拒绝', resolved:'已处理', timeout:'已超时', timed_out:'已超时', disconnected:'连接已断开', error:'异常', succeeded:'已送达', leased:'正在送达', expired:'已过期', unknown:'结果未知' };
  const node = (tag, cls, text) => { const el=document.createElement(tag); if(cls)el.className=cls; if(text!==undefined)el.textContent=String(text); return el; };
  const note = (text='') => { $('status').textContent=text; };
  const selected = () => state.sessions.find(s => s.id===state.selected);
  async function api(path, body) {
    const controller = new AbortController(); const timer=setTimeout(()=>controller.abort(),15000);
    try {
      const response=await fetch(path,{method:body===undefined?'GET':'POST',credentials:'same-origin',cache:'no-store',headers:body===undefined?{}:{'Content-Type':'application/json','X-CSRF-Token':state.csrf},body:body===undefined?undefined:JSON.stringify(body),signal:controller.signal});
      const result=await response.json().catch(()=>({}));
      if(!response.ok){ const error=new Error(result.error?.message || (typeof result.error==='string'?result.error:'') || `请求失败（${response.status}）`);error.status=response.status;throw error; }
      if(path==='/remote/snapshot')state.snapshotServerTime=Date.parse(response.headers?.get('date'));
      return result;
    } finally {clearTimeout(timer);}
  }
  function authenticated(value) {
    state.authenticated=value; $('workspace').hidden=!value; $('login-view').hidden=value;
    if(!value){ state.csrf='';state.sessions=[];state.selected='';state.fresh=false;state.receipts.clear();state.submitting.clear();state.receiptKeys.clear();$('messages').replaceChildren();$('message').value='';$('receipt-list').replaceChildren();$('receipts').hidden=true; }
  }
  function snapshotLifetime(snapshot, now=Date.now()) {
    const received=Date.parse(snapshot.receivedAt);
    if(!Number.isFinite(received)||!Number.isFinite(now))return 0;
    // HTTP Date has whole-second precision. Allow only that rounding difference.
    const age=now-received;if(age < -1000 || age >= 15000)return 0;
    return 15000-Math.max(0,age);
  }
  function isFresh() { return state.fresh && Date.now()<state.freshUntil; }
  function enabled() { return state.authenticated && isFresh() && state.device.online===true && !!selected(); }
  function updateControls() {
    $('send').disabled=!enabled() || state.submitting.has('send');
    $('stop').disabled=!enabled() || state.submitting.has('stop');
    $('message').disabled=!enabled();
    document.querySelectorAll('[data-request-control]').forEach(el=>{el.disabled=!enabled() || state.submitting.has(el.dataset.requestControl);});
  }
  function render() {
    $('device-status').textContent=state.device.online?'工作电脑在线':'工作电脑离线';
    $('device-dot').classList.toggle('online',!!state.device.online);
    $('updated').textContent=state.device.lastSeen?`最近连接 ${new Date(state.device.lastSeen).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}`:'等待电脑首次连接';
    $('stale').hidden=isFresh(); $('task-count').textContent=`${state.sessions.length} 个`;
    if(!selected())state.selected=state.sessions[0]?.id||'';
    const list=$('session-list');list.replaceChildren();
    if(!state.sessions.length)list.append(node('p','empty','还没有共享任务。请在电脑端选择要共享的会话并启动远控连接。'));
    state.sessions.forEach(s=>{const b=node('button','session-card');b.type='button';b.setAttribute('aria-pressed',String(s.id===state.selected));b.append(node('strong','',s.title||'未命名任务'),node('small','',`${s.engine||'Agent'} · ${labels[s.status]||s.status||'待命'}`));b.addEventListener('click',()=>{if(state.selected!==s.id){state.selected=s.id;$('message').value='';$('messages').replaceChildren();render();}});list.append(b);});
    const s=selected();$('conversation').hidden=!s;
    if(s){$('thread-title').textContent=s.title||'任务';$('thread-status').textContent=labels[s.status]||s.status||'待命';renderMessages(s);}
    updateControls();
  }
  function requestButton(label, key, fn, primary=false) {
    const b=node('button',primary?'primary':'',label);b.type='button';b.dataset.requestControl=key;b.addEventListener('click',fn);return b;
  }
  function renderApproval(card, s) {
    const box=node('section','approval');box.append(node('p','request-title','需要你的审批'));
    if(card.command||card.reason)box.append(node('p','request-detail',card.command||card.reason));
    if(card.status!=='pending'){box.append(node('p','hint',`请求已结束 · ${labels[card.status]||card.status||'不可操作'}`));return box;}
    const actions=node('div','request-actions');const key=`approval:${card.id}`;
    if(card.requiresDesktop){box.append(node('p','hint','请回到电脑端处理此审批。'));return box;}
    if(Array.isArray(card.nativeOptions)&&card.nativeOptions.length){
      card.nativeOptions.forEach(option=>actions.append(requestButton(option.name||option.optionId,key,()=>command('respondApproval',{requestId:card.id,optionId:option.optionId},key,s))));
    }else{
      const decisions=Array.isArray(card.decisions)?card.decisions:[];
      decisions.forEach(raw=>{const decision=typeof raw==='string'?raw:raw.value||raw.decision; if(!decision)return;const names={allow_once:'允许一次',allow_session:'本次会话允许',deny:'拒绝',reject:'拒绝',cancel:'取消'};actions.append(requestButton(names[decision]||decision,key,()=>command('respondApproval',{requestId:card.id,decision},key,s)));});
    }
    if(!actions.children.length)box.append(node('p','hint','此引擎未提供手机端可用的选项，请在电脑处理。'));
    box.append(actions);return box;
  }
  function schemaSupported(schema) {
    if(!schema || schema.type!=='object' || !schema.properties || Array.isArray(schema.properties))return false;
    return Object.values(schema.properties).every(p=>p && !p.oneOf && !p.anyOf && !p.allOf && !p.$ref && (['string','number','integer','boolean'].includes(p.type)||(p.type==='array' && p.items?.type==='string' && Array.isArray(p.items.enum))));
  }
  function renderInteraction(card, s) {
    const box=node('section','interaction');box.append(node('p','request-title',card.serverName?`${card.serverName} 需要信息`:'需要你补充信息'));
    if(card.message)box.append(node('p','message-text',card.message));
    if(card.status!=='pending'){box.append(node('p','hint',`请求已结束 · ${labels[card.status]||card.status||'不可操作'}`));return box;}
    const schema=card.requestedSchema;const key=`interaction:${card.id}`;
    if(card.requiresDesktop || !schemaSupported(schema)){box.append(node('p','hint','此请求需要在电脑端处理；手机不会代填或自动批准。'));return box;}
    const form=node('form');form.autocomplete='off';const fields=[];
    Object.entries(schema.properties).forEach(([name,p],index)=>{
      const field=node('div','field');const label=node('label','',p.title||name);const id=`f-${card.id}-${index}`;label.htmlFor=id;field.append(label);let control;
      const required=Array.isArray(schema.required)&&schema.required.includes(name);
      if(Array.isArray(p.enum)){control=node('select');const empty=node('option','','请选择');empty.value='';control.append(empty);p.enum.forEach((value,i)=>{const opt=node('option','',p.enumNames?.[i]||String(value));opt.value=String(i);control.append(opt);});}
      else if(p.type==='boolean'){control=node('select');[['','请选择'],['true','是'],['false','否']].forEach(([value,text])=>{const opt=node('option','',text);opt.value=value;control.append(opt);});}
      else if(p.type==='array'){control=node('select');control.multiple=true;p.items.enum.forEach(value=>{const opt=node('option','',value);opt.value=value;control.append(opt);});}
      else{control=node('input');control.type=['number','integer'].includes(p.type)?'number':(p.format==='email'?'email':'text');if(control.type==='number'){control.step=p.type==='integer'?'1':'any';if(p.minimum!==undefined)control.min=String(p.minimum);if(p.maximum!==undefined)control.max=String(p.maximum);}if(p.maxLength!==undefined)control.maxLength=p.maxLength;if(p.minLength!==undefined)control.minLength=p.minLength;}
      control.id=id;control.required=required;control.dataset.requestControl=key;control.autocomplete='off';field.append(control);if(p.description)field.append(node('p','hint',p.description));if(required)label.append(node('span','hint',' · 必填'));fields.push({name,p,control});form.append(field);
    });
    const actions=node('div','request-actions');const accept=node('button','primary','提交');accept.type='submit';accept.dataset.requestControl=key;actions.append(accept,requestButton('拒绝',key,()=>command('respondInteraction',{requestId:card.id,action:'decline'},key,s)),requestButton('取消',key,()=>command('respondInteraction',{requestId:card.id,action:'cancel'},key,s)));form.append(actions);
    form.addEventListener('submit',async event=>{event.preventDefault();if(!form.reportValidity())return;const content=Object.create(null);for(const {name,p,control} of fields){if(Array.isArray(p.enum)){if(control.value!=='')content[name]=p.enum[Number(control.value)];}else if(p.type==='array'){const values=Array.from(control.selectedOptions,o=>o.value);if(values.length)content[name]=values;}else if(control.value!==''){content[name]=p.type==='boolean'?control.value==='true':['number','integer'].includes(p.type)?Number(control.value):control.value;}}
      if(await command('respondInteraction',{requestId:card.id,action:'accept',content},key,s))form.reset();
    });box.append(form);return box;
  }
  function renderMessages(s) {
    const container=$('messages');const existing=new Map(Array.from(container.children,el=>[el.dataset.messageId,el]));const keep=new Set();
    (s.messages||[]).forEach((m,index)=>{const id=String(m.id||index);keep.add(id);let el=existing.get(id);if(!el){el=node('article',`message ${m.role==='user'?'user':''}`);el.dataset.messageId=id;el.append(node('div','message-head'),node('div','message-text'),node('div','requests'));container.append(el);}
      el.children[0].textContent=`${m.role==='user'?'你':m.engine||'Agent'}${m.status?' · '+(labels[m.status]||m.status):''}`;if(el.children[1].textContent!==(m.text||''))el.children[1].textContent=m.text||'';
      const signature=JSON.stringify([s.generation,m.approvals,m.interactionRequests]);const requests=el.children[2];if(requests.dataset.signature!==signature){requests.replaceChildren();(m.approvals||[]).forEach(c=>requests.append(renderApproval(c,s)));(m.interactionRequests||[]).forEach(c=>requests.append(renderInteraction(c,s)));requests.dataset.signature=signature;}
    });existing.forEach((el,id)=>{if(!keep.has(id))el.remove();});
  }
  function renderReceipts() {
    $('receipts').hidden=!state.receipts.size;$('receipt-list').replaceChildren();
    Array.from(state.receipts.values()).reverse().slice(0,10).forEach(r=>{const el=node('div','receipt');const names={send:'发送指令',stop:'停止任务',respondApproval:'提交审批',respondInteraction:'提交表单'};el.append(node('strong','',`${names[r.type]||'操作'} · ${labels[r.status]||r.status}`));el.append(node('small','',r.status==='unknown'?'请先核对任务与电脑状态，避免重复执行。':r.status==='failed'?'电脑拒绝了操作，请刷新任务后检查请求是否已失效。':r.status==='queued'?'等待电脑接收，超过有效期会自动失效。':new Date(r.createdAt||Date.now()).toLocaleTimeString()));$('receipt-list').append(el);});
  }
  async function command(type, payload, key=type, target=selected()) {
    if(!enabled()||!target||state.submitting.has(key))return false;
    const sentDraft=type==='send'?$('message').value:null;
    state.submitting.add(key);updateControls();note();const id=crypto.randomUUID();let held=false;
    try{const result=await api('/remote/commands',{clientRequestId:id,type,sessionId:target.id,generation:target.generation,...payload});state.receipts.set(result.command.id,result.command);if(['queued','leased'].includes(result.command.status)){state.receiptKeys.set(result.command.id,key);held=true;}renderReceipts();if(type==='send' && state.selected===target.id && $('message').value===sentDraft)$('message').value='';return true;}
    catch(error){if(!error.status){state.receipts.set(id,{id,type,status:'unknown'});renderReceipts();note('未收到送达回执。请核对任务进展，不要立即重复提交。');}else{note(error.message);if(error.status===401)authenticated(false);}return false;}
    finally{if(!held)state.submitting.delete(key);updateControls();}
  }
  async function refresh() {
    if(state.refreshing)return;state.refreshing=true;
    try{if(!state.authenticated){const session=await api('/remote/session');authenticated(session.authenticated===true);if(!state.authenticated)return;state.csrf=session.csrf;}
      const data=await api('/remote/snapshot');state.device=data.device||{};state.sessions=Array.isArray(data.sessions)?data.sessions:[];const lifetime=snapshotLifetime(data,Number.isFinite(state.snapshotServerTime)?state.snapshotServerTime:Date.now());state.fresh=lifetime>0;state.freshUntil=Date.now()+lifetime;if(state.networkError){note();state.networkError=false;}render();
      await Promise.all(Array.from(state.receipts.values()).filter(r=>['queued','leased'].includes(r.status)).map(async r=>{try{const result=await api(`/remote/commands/${encodeURIComponent(r.id)}`);state.receipts.set(r.id,result.command);}catch(error){if(error.status===404)state.receipts.set(r.id,{...r,status:'unknown'});}const current=state.receipts.get(r.id);if(!['queued','leased'].includes(current.status)){state.submitting.delete(state.receiptKeys.get(r.id));state.receiptKeys.delete(r.id);}}));renderReceipts();updateControls();
    }catch(error){state.fresh=false;if(error.status===401)authenticated(false);else{state.networkError=true;note('暂时无法连接服务器，请检查网络后刷新。');$('stale').hidden=!state.authenticated;updateControls();}}
    finally{state.refreshing=false;}
  }
  function loginMode(mode) {
    state.loginMode=mode==='token'?'token':'pairing';const pairing=state.loginMode==='pairing';
    $('pairing-fields').hidden=!pairing;$('token-fields').hidden=pairing;$('pair-code').required=pairing;$('token').required=!pairing;
    $('pair-code').value='';$('token').value='';$('login-mode').textContent=pairing?'改用访问令牌登录':'使用电脑配对码';
    $('login-form').querySelector('button[type="submit"]').textContent=pairing?'配对并连接':'连接工作台';note();
  }
  $('login-mode').addEventListener('click',()=>loginMode(state.loginMode==='pairing'?'token':'pairing'));
  $('login-form').addEventListener('submit',async event=>{
    event.preventDefault();const button=event.submitter||$('login-form').querySelector('button[type="submit"]');button.disabled=true;$('login-mode').disabled=true;note();
    const pairing=state.loginMode==='pairing';const body=pairing?{code:$('pair-code').value.trim()}:{token:$('token').value};
    if(!pairing)$('token').value='';
    try{const result=await api(pairing?'/remote/pairing/redeem':'/remote/login',body);$('pair-code').value='';state.csrf=result.csrf;authenticated(true);await refresh();}
    catch(error){const errors={invalid_pairing_code:'请填写电脑上显示的 10 位配对码，不含空格或连字符。',pairing_unavailable:'配对码已失效或无法使用，请在电脑端重新生成。',rate_limited:'尝试次数较多，请稍后再试。',device_offline:'工作电脑暂未连接，请在电脑端恢复连接后重新配对。',unauthorized:'访问令牌不正确或已失效，请核对后重试。'};note(errors[error.message]||error.message);}
    finally{button.disabled=false;$('login-mode').disabled=false;}
  });
  $('logout').addEventListener('click',async()=>{try{await api('/remote/logout',{});authenticated(false);note('已退出工作台。');}catch(error){note('退出未完成，请恢复连接后重试。');}});
  $('composer').addEventListener('submit',event=>{event.preventDefault();const text=$('message').value.trim();if(text)command('send',{text});});
  $('stop').addEventListener('click',()=>command('stop',{}));$('refresh').addEventListener('click',refresh);
  window.addEventListener('offline',()=>{state.fresh=false;$('stale').hidden=!state.authenticated;updateControls();});window.addEventListener('online',refresh);document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
  setInterval(()=>{if(!document.hidden){$('stale').hidden=!state.authenticated||isFresh();updateControls();refresh();}},2500);refresh();
})();
