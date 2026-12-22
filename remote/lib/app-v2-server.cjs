'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {fail, fields, id} = require('./protocol.cjs');
const {projectWorkbench} = require('./workbench.cjs');
const {memberModels} = require('./team-v21.cjs');
const {projectSessionV2, projectIndex, projectMeta, validateAppCommand, checkAppTarget} = require('./protocol-v2.cjs');

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
  fs.writeFileSync(file + '.tmp', JSON.stringify(value), {mode:0o600, flush:true});
  fs.renameSync(file + '.tmp', file);
}
const readJson = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
const digest = value => crypto.createHash('sha256').update(value).digest();

function createAppV2(ctx) {
  const {dataDir, options, send, body, device, pairingAttempt, redeemPairing, enqueue, commands, payloads, persistCommands, receipt} = ctx;
  const appsFile = path.join(dataDir, 'apps.json'), changesFile = path.join(dataDir, 'changes.json');
  const mirrorDir = path.join(dataDir, 'mirror'), indexFile = path.join(mirrorDir, 'index.json');
  const metaFile = path.join(mirrorDir, 'meta.json');
  let apps = readJson(appsFile, []);
  if (!Array.isArray(apps) || apps.length > 10 || apps.some(a => !id(a.id) || !/^[a-f0-9]{64}$/.test(a.tokenHash))) throw Error('Invalid app registry');
  const saved = readJson(changesFile, {cursor:0, changes:[]});
  if (!Number.isSafeInteger(saved.cursor) || saved.cursor < 0 || !Array.isArray(saved.changes)) throw Error('Invalid changes journal');
  let cursor = saved.cursor, changes = saved.changes.slice(-(options.changesLimit || 1000));
  const retained = readJson(indexFile, {sessions:[], receivedAt:null});
  if (!Array.isArray(retained.sessions)) throw Error('Invalid mirror index');
  const wire = {fromWire:true};
  let shareAll = retained.shareAll === true;
  let index = retained.sessions.map(s => ({...projectIndex(s, wire), ...(s.hidden === true ? {hidden:true, deleted:false, deletedAt:s.deletedAt} : s.deleted === true ? {deleted:true, deletedAt:s.deletedAt} : {})}));
  let receivedAt = retained.receivedAt, meta = projectMeta(readJson(metaFile, {}));
  let lastDevice = false, dirtyApps = false, lastAppsWrite = Date.now();
  // This account-wide view is opt-in, short-lived and never written to disk.
  let workbenchEnabled = false, workbench = null, workbenchEpoch = 0;
  let savedLastSeen = saved.deviceLastSeen || null;
  const deviceInfo = () => ({...device(), lastSeen:device().lastSeen || savedLastSeen});
  const pending = new Map(), details = new Map();
  const saveApps = () => {writeJson(appsFile, apps); dirtyApps = false; lastAppsWrite = Date.now();};
  const saveIndex = () => writeJson(indexFile, {receivedAt, sessions:index, shareAll});
  function visibleMeta() {
    if (shareAll) return meta;
    const selected = new Set(index.filter(s => !s.deleted && !s.hidden).map(s => s.spaceId));
    return {...meta, spaces:meta.spaces.filter(s => selected.has(s.id))};
  }
  const resultChanges = since => ({cursor, changes:changes.filter(c => c.cursor > since).map(({kind,id}) => ({kind,id})), reset:since > cursor || (changes.length > 0 && since < changes[0].cursor - 1)});
  function finishWaiter(waiter, output) {
    if (waiter.done) return;
    waiter.done = true; clearTimeout(waiter.timer);
    waiter.res.off('close', waiter.onClose);
    pending.get(waiter.appId)?.delete(waiter);
    if (!waiter.res.destroyed) send(waiter.res, 200, output);
    waiter.resolve();
  }
  function change(kind, changeId = '') {
    cursor += 1;
    changes.push({cursor, kind, id:changeId});
    changes = changes.slice(-(options.changesLimit || 1000));
    savedLastSeen = device().lastSeen || savedLastSeen;
    writeJson(changesFile, {cursor, changes, deviceOnline:lastDevice, deviceLastSeen:savedLastSeen});
    for (const group of pending.values()) for (const waiter of [...group]) finishWaiter(waiter, resultChanges(waiter.since));
  }
  function clearWorkbench() {
    workbenchEpoch += 1;
    workbenchEnabled = false;
    if (workbench) {workbench = null; change('workbench');}
  }
  function withdrawAppMirror() {
    clearWorkbench();
    if (!shareAll && !index.some(s => !s.hidden) && !receivedAt && !meta.spaces.length && !meta.engines.length && !meta.projects.length && !meta.teams.length) return;
    // A desktop explicitly switched to v1-only. Disconnect alone retains
    // offline access, whereas a narrower sharing policy must take effect now.
    const now = new Date().toISOString();
    for (const s of index) if (!s.hidden) {
      s.hidden = true;
      s.deleted = false;
      s.deletedAt = now;
    }
    shareAll = false;
    receivedAt = null;
    meta = projectMeta({});
    saveIndex();
    writeJson(metaFile, meta);
    change('index');
    change('meta');
  }
  function observeDevice() {
    const online = device().online;
    if ((!online && lastDevice) || (workbench && Date.now() >= workbench.expiresAt)) clearWorkbench();
    if (online !== lastDevice) {lastDevice = online; change('device');}
  }
  function authenticate(req) {
    const match = /^Bearer (mha_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    const tokenHash = digest(match ? match[1] : '');
    const app = apps.find(a => crypto.timingSafeEqual(tokenHash, Buffer.from(a.tokenHash, 'hex')));
    if (!match || !app) throw fail('app_revoked', 401);
    app.lastSeenAt = new Date().toISOString(); dirtyApps = true;
    if (Date.now() - lastAppsWrite >= 60000) saveApps();
    return app;
  }
  function revoke(appId) {
    apps = apps.filter(a => a.id !== appId); saveApps();
    for (const waiter of [...(pending.get(appId) || [])]) {
      clearTimeout(waiter.timer); waiter.res.off('close', waiter.onClose);
      waiter.done = true; send(waiter.res, 401, {error:{code:'app_revoked'}}); waiter.resolve();
    }
    pending.delete(appId);
    for (const command of commands.values()) if (command.appId === appId && ['queued', 'leased'].includes(command.status)) {
      command.status = command.status === 'leased' ? 'unknown' : 'expired';
      command.result = {code:'app_revoked'}; payloads.delete(command.id); change('command', command.id);
    }
    persistCommands();
  }
  function detail(sessionId) {
    if (details.has(sessionId)) return details.get(sessionId);
    const file = path.join(mirrorDir, 'sessions', sessionId + '.json');
    if (!fs.existsSync(file)) return null;
    const session = projectSessionV2(readJson(file), true, wire); details.set(sessionId, session); return session;
  }
  function cleanupDeleted() {
    const expired = index.filter(s => (s.deleted || s.hidden) && Date.now() - Date.parse(s.deletedAt) >= 7 * 86400000);
    for (const s of expired) {fs.rmSync(path.join(mirrorDir, 'sessions', s.id + '.json'), {force:true}); details.delete(s.id);}
    if (expired.length) {const ids = new Set(expired.map(s => s.id)); index = index.filter(s => !ids.has(s.id)); saveIndex(); change('index');}
  }
  const limit = (value, fallback, max) => {if(value === null) return fallback; const n = Number(value); if (!Number.isInteger(n) || n < 1 || n > max) throw fail('invalid_limit'); return n;};
  function captured(value) {if (!Number.isFinite(Date.parse(value)) || Math.abs(Date.now()-Date.parse(value)) > 30000) throw fail('invalid_snapshot');}
  async function deviceRoute(req, res, pathname, method) {
    // Legacy/v1-only bridges never upload metadata. A new snapshot from them
    // must still withdraw a prior desktop's account-wide grant immediately.
    if (method === 'POST' && pathname === '/remote/device/snapshot' && req.headers['x-huixin-workbench'] !== '1') clearWorkbench();
    if (method === 'GET' && pathname === '/remote/device/apps') {
      send(res, 200, {apps:apps.map(({tokenHash,...app}) => app)}); return true;
    }
    const appMatch = pathname.match(/^\/remote\/device\/apps\/([A-Za-z0-9_-]{1,160})$/);
    if (method === 'DELETE' && appMatch) {revoke(appMatch[1]); send(res, 200, {ok:true}); return true;}
    if (method === 'POST' && pathname === '/remote/device/index') {
      const b = await body(req, 1048576); fields(b, ['capturedAt','sessions','truncated','excludedSessionIds']); captured(b.capturedAt);
      if (!Array.isArray(b.sessions) || b.sessions.length > 200 || (b.truncated !== undefined && typeof b.truncated !== 'boolean') ||
          (b.excludedSessionIds !== undefined && (!Array.isArray(b.excludedSessionIds) || b.excludedSessionIds.some(value => !id(value))))) throw fail('invalid_index');
      const projected = b.sessions.map(s => projectIndex(s, wire));
      if (projected.some(s => !id(s.id)) || new Set(projected.map(s => s.id)).size !== projected.length) throw fail('invalid_index');
      const ids = new Set(projected.map(s => s.id));
      const excluded = new Set(b.excludedSessionIds || []);
      if ([...excluded].some(value => ids.has(value))) throw fail('invalid_index');
      const retainedRows = index.filter(s => !ids.has(s.id)).map(s => {
        const {hidden,deleted,deletedAt,...summary} = s;
        if (excluded.has(s.id)) return {...summary,hidden:true,deletedAt:hidden ? deletedAt : new Date().toISOString()};
        return {...summary,deleted:true,deletedAt:deleted && !hidden ? deletedAt : new Date().toISOString()};
      });
      // Known existing but excluded sessions stay private; only actual deletion exposes tombstones.
      shareAll = req.headers['x-huixin-share-mode'] === 'all';
      if (!shareAll) clearWorkbench();
      index = [...projected, ...retainedRows]; receivedAt = new Date().toISOString();
      cleanupDeleted(); saveIndex(); change('index'); send(res, 200, {ok:true}); return true;
    }
    const sessionMatch = pathname.match(/^\/remote\/device\/sessions\/([A-Za-z0-9_-]{1,160})$/);
    if (method === 'POST' && sessionMatch) {
      const b = await body(req, 2097152); fields(b, ['capturedAt','session']); captured(b.capturedAt);
      if (!b.session || b.session.id !== sessionMatch[1] || !index.some(s => s.id === sessionMatch[1] && !s.deleted && !s.hidden)) throw fail('unshared_session', 409);
      const projected = projectSessionV2(b.session, true, wire);
      writeJson(path.join(mirrorDir, 'sessions', projected.id + '.json'), projected); details.set(projected.id, projected);
      change('session', projected.id); send(res, 200, {ok:true}); return true;
    }
    if (method === 'POST' && pathname === '/remote/device/meta') {
      const epoch = workbenchEpoch;
      const b = await body(req, 1048576);
      const enableWorkbench = shareAll && b.workbenchEnabled === true;
      if (!enableWorkbench) clearWorkbench();
      else if (epoch !== workbenchEpoch || !device().online) throw fail('workbench_disabled', 409);
      meta = projectMeta(b.meta || b); writeJson(metaFile, meta);
      workbenchEnabled = enableWorkbench;
      change('meta'); send(res, 200, {ok:true}); return true;
    }
    if (method === 'POST' && pathname === '/remote/device/workbench') {
      const epoch = workbenchEpoch;
      const b = await body(req, 131072);
      fields(b, ['capturedAt','shareMode','workbench']);
      if (!shareAll || b.shareMode !== 'all') {clearWorkbench(); throw fail('workbench_disabled', 409);}
      if (!workbenchEnabled || epoch !== workbenchEpoch || !device().online) throw fail('workbench_disabled', 409);
      if (typeof b.capturedAt !== 'string' || !b.workbench || typeof b.workbench !== 'object' || Array.isArray(b.workbench)) throw fail('invalid_workbench');
      captured(b.capturedAt);
      const capturedAt = new Date(b.capturedAt).toISOString();
      if (workbench && capturedAt < workbench.capturedAt) throw fail('invalid_snapshot');
      const value = projectWorkbench(b.workbench);
      const changed = !workbench || JSON.stringify(value) !== JSON.stringify(workbench.value);
      workbench = {value, capturedAt, expiresAt: Date.now() + 60000};
      if (changed) change('workbench');
      send(res, 200, {ok:true}); return true;
    }
    return false;
  }
  async function appRoute(req, res, pathname, method) {
    if (method === 'POST' && pathname === '/remote/app/pair') {
      pairingAttempt(req);
      const b = await body(req, 65536); fields(b, ['code','deviceName','platform']);
      if ((b.deviceName !== undefined && (typeof b.deviceName !== 'string' || b.deviceName.length > 200)) || (b.platform !== undefined && (typeof b.platform !== 'string' || b.platform.length > 40))) throw fail('invalid_fields');
      redeemPairing(req, b.code, () => {if (apps.length >= (options.maxApps || 10)) throw fail('too_many_apps', 409);});
      const appToken = 'mha_' + crypto.randomBytes(32).toString('base64url');
      const app = {id:'a_' + crypto.randomBytes(16).toString('hex'), name:b.deviceName || 'Mobile App', platform:b.platform || 'unknown', createdAt:new Date().toISOString(), lastSeenAt:new Date().toISOString(), tokenHash:digest(appToken).toString('hex')};
      apps.push(app); try {saveApps();} catch (e) {apps.pop(); throw e;}
      send(res, 200, {appToken, app:{id:app.id,name:app.name,createdAt:app.createdAt}, device:{name:options.deviceName || '彗心桌面端',online:device().online}}); return;
    }
    const app = authenticate(req); observeDevice(); cleanupDeleted();
    if (method === 'GET' && pathname === '/remote/app/meta') {send(res, 200, visibleMeta()); return;}
    if (method === 'GET' && pathname === '/remote/app/workbench') {
      send(res, 200, workbench ? {available:true, capturedAt:workbench.capturedAt, ...workbench.value} : {available:false});
      return;
    }
    if (method === 'GET' && pathname === '/remote/app/overview') {
      const live = index.filter(s => !s.deleted && !s.hidden), attention = [];
      for (const s of live) {
        for (const [key, kind] of [['approvals','approval'],['inputs','input'],['interactions','interaction']]) if (s.pending?.[key]) attention.push({kind,sessionId:s.id,title:s.title,detail:'',at:kind === 'approval' ? s.approvalRequestedAt : s.lastActivityAt});
        if (['paused','failed'].includes(s.status)) attention.push({kind:s.status,sessionId:s.id,title:s.title,detail:'',at:s.lastActivityAt});
      }
      send(res, 200, {device:{name:options.deviceName || '彗心桌面端',...deviceInfo(),lastSyncAt:receivedAt},running:live.filter(s => s.status === 'running').map(s => ({sessionId:s.id,engine:s.engine,startedAt:s.runStartedAt})),queued:live.filter(s => s.status === 'queued').length,attention,serverTime:new Date().toISOString()}); return;
    }
    const url = new URL(req.url, 'http://local');
    if (method === 'GET' && pathname === '/remote/app/sessions') {
      const q = (url.searchParams.get('q') || '').toLowerCase(), status = url.searchParams.get('status'), project = url.searchParams.get('project');
      const count = limit(url.searchParams.get('limit'), 50, 200);
      const spaceId = url.searchParams.get('spaceId');
      let rows = index.filter(s => !s.hidden && (spaceId === null || s.spaceId === spaceId)
        && (!q || (s.title + ' ' + s.preview).toLowerCase().includes(q)) && (!status || s.status === status) && (!project || s.project?.id === project));
      const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
      rows.sort((a,b) => compare(String(b.lastActivityAt || ''),String(a.lastActivityAt || '')) || compare(a.id,b.id));
      const after = url.searchParams.get('cursor');
      if (after) {
        let key; try {key = JSON.parse(Buffer.from(after, 'base64url').toString());} catch {throw fail('invalid_cursor');}
        if (!Array.isArray(key) || key.length !== 2 || !id(key[1]) || typeof key[0] !== 'string') throw fail('invalid_cursor');
        rows = rows.filter(s => String(s.lastActivityAt || '') < key[0] || (String(s.lastActivityAt || '') === key[0] && s.id > key[1]));
      }
      const page = rows.slice(0, count), last = page.at(-1);
      send(res, 200, {sessions:page,nextCursor:rows.length > count ? Buffer.from(JSON.stringify([last.lastActivityAt || '',last.id])).toString('base64url') : null}); return;
    }
    const match = pathname.match(/^\/remote\/app\/sessions\/([A-Za-z0-9_-]{1,160})$/);
    if (method === 'GET' && match) {
      const summary = index.find(s => s.id === match[1] && !s.hidden); if (!summary) throw fail('not_found', 404);
      const session = detail(match[1]); if (!session) throw fail('not_found', 404);
      const count = limit(url.searchParams.get('limit'), 40, 500), before = url.searchParams.get('before');
      const end = before ? session.messages.findIndex(m => m.id === before) : session.messages.length;
      if (end < 0) throw fail('invalid_before');
      const start = Math.max(0, end - count);
      const overrides = summary.spaceId && summary.spaceId === session.spaceId ? memberModels(session, visibleMeta()) : {};
      send(res, 200, {session:{...summary,executionMode:session.executionMode,effort:session.effort,memberModels:overrides,
        ...(session.messagesTruncated ? {messagesTruncated:true} : {})},messages:session.messages.slice(start,end),hasMore:start > 0}); return;
    }
    if (method === 'GET' && pathname === '/remote/app/changes') {
      const since = Number(url.searchParams.get('since') || 0), wait = Number(url.searchParams.get('wait') || 0);
      if (!Number.isSafeInteger(since) || since < 0 || !Number.isFinite(wait) || wait < 0) throw fail('invalid_cursor');
      const output = resultChanges(since), group = pending.get(app.id) || new Set();
      if (output.reset || output.changes.length || wait === 0 || group.size >= 2) {send(res, 200, output); return;}
      await new Promise(resolve => {
        const waiter = {appId:app.id,since,res,resolve};
        waiter.onClose = () => {waiter.done = true; clearTimeout(waiter.timer); group.delete(waiter); resolve();};
        waiter.timer = setTimeout(() => finishWaiter(waiter,resultChanges(since)), Math.min(25,wait) * 1000);
        group.add(waiter); pending.set(app.id,group); res.once('close',waiter.onClose);
      }); return;
    }
    if (method === 'POST' && pathname === '/remote/app/commands') {
      const b = validateAppCommand(await body(req, 65536)); authenticate(req);
      const result = enqueue(b, () => {
        const summary = index.find(s => s.id === b.sessionId && !s.deleted && !s.hidden);
        checkAppTarget(b, summary ? {...detail(b.sessionId),...summary} : null, visibleMeta());
      }, app.id);
      send(res, result.status, {command:receipt(result.command)}); return;
    }
    const commandMatch = pathname.match(/^\/remote\/app\/commands\/([A-Za-z0-9_-]{1,160})$/);
    if (method === 'GET' && commandMatch) {const command = commands.get(commandMatch[1]); if (!command || (command.appId && command.appId !== app.id)) throw fail('not_found',404); send(res,200,{command:receipt(command)}); return;}
    throw fail('not_found',404);
  }
  // A restart always starts offline, including an unclean shutdown after a persisted online event.
  if (saved.deviceOnline === true) change('device');
  function close() {if (dirtyApps) saveApps(); if(lastDevice){lastDevice=false;change('device');} for (const group of pending.values()) for (const waiter of [...group]) finishWaiter(waiter,resultChanges(waiter.since));}
  return {appRoute,deviceRoute,change,observeDevice,withdrawAppMirror,close};
}
module.exports = {createAppV2};
