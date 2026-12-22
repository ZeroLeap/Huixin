/* 彗心 v05 · Antigravity 原生 Swarm 蜂群协作状态管理、自动轮询与可视化渲染（内联卡片 / 概览 / 右栏看板）。 */
(function () {
  const MH = window.MH;
  if (!MH) return;
  const M = MH.model;
  const esc = MH.esc || ((v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const enc = (MH.api && MH.api.enc) || encodeURIComponent;

  const store = new Map(); // sid -> { loading, data, error, loadedAt, revKey, stamp, timer, prevHeadSeq, freshUntil }
  const boardUi = new Map(); // sid -> { filter: 'all' | 'done' | 'author:<name>', sort: 'desc' | 'asc', limit: 12, showDoneMembers: false }
  const expandedInlineCards = new Set(); // cardKey -> user-toggled expanded state (collapsed by default)
  const PALETTE = ['#4f8df9', '#2fb873', '#8b7cf6', '#f59e0b', '#ec5b88', '#14b8a6'];
  const SWARM_TOOL_RE = /^(?:Run\s+)?(?:swarm|read_board|post_message|swarm_wait)$/i;
  function maskSwarmCode(text) {
    let fence = '';
    return String(text || '').replace(/[^\r\n]+/g, (line) => {
      const block = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) {
        if (block?.startsWith(fence) && line.trim() === block) fence = '';
        return ' '.repeat(line.length);
      }
      if (block) fence = block;
      if (block || /^(?:\s*>| {4}|\t)/.test(line)) return ' '.repeat(line.length);
      if (!line.includes('`')) return line;
      let width = 0, start = 0, out = '';
      for (const mark of line.matchAll(/`+/g)) {
        if (!width) {
          width = mark[0].length;
          out += line.slice(start, mark.index);
          start = mark.index;
        } else if (mark[0].length === width) {
          const end = mark.index + width;
          out += ' '.repeat(end - start);
          start = end;
          width = 0;
        }
      }
      return out + (width ? ' '.repeat(line.length - start) : line.slice(start));
    });
  }
  function hasSwarmPrompt(text) {
    const source = String(text ?? '');
    if (!source.includes('swarm')) return false;
    if (/^\s*[/／]swarm(?:\s|$)/.test(source)) return true;
    const visible = maskSwarmCode(source);
    for (const match of source.matchAll(/^[ \t]*[/／]swarm[ \t]*(?:\r\n?|\n|$)/gm)) {
      const end = match.index + match[0].length;
      if (visible.slice(match.index, end) === match[0]) return true;
    }
    return false;
  }
  const STATE_LABEL = {
    running: '运行中',
    done: '已完成',
    completed: '已完成',
    waiting: '等待中',
    idle: '待命中',
    killed: '已终止',
    interrupted: '已停止',
    failed: '失败',
    stopping: '停止中',
    queued: '排队中',
    unknown: '待核对',
  };

  function workerColor(name, idx) {
    const s = String(name || '');
    if (s === 'coordinator') return 'var(--accent, #ea6e36)';
    if (/^monitor(?:-\d+)?$/.test(s)) return '#64748b';
    if (!s) return PALETTE[Math.abs(Number(idx) || 0) % PALETTE.length];
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return PALETTE[(h >>> 0) % PALETTE.length];
  }

  function stateLabel(st) {
    return STATE_LABEL[st] || (M && M.nativeAgentLabel ? M.nativeAgentLabel(st) : '待核对');
  }

  function stateRank(st) {
    if (st === 'running') return 0;
    if (st === 'stopping' || st === 'queued') return 1;
    if (st === 'waiting') return 2;
    if (st === 'done' || st === 'completed') return 3;
    if (st === 'idle') return 4;
    if (st === 'failed' || st === 'interrupted') return 5;
    return 6;
  }

  function hubSvg(active, size) {
    const sz = size || 22;
    if (typeof MH.swarmMark === 'function') return MH.swarmMark(active, sz);
    const animSrc = active ? 'assets/swarm-mark-live.webp' : 'assets/swarm-mark-idle.webp';
    return '<span class="sw-hub-ic' + (active ? ' is-live is-running' : ' is-settled') + '" style="--sw-sz:' + sz + 'px" aria-hidden="true">' +
      '<img class="sw-mark-art sw-mark-anim" src="' + animSrc + '" alt="" draggable="false" loading="eager" decoding="sync">' +
      '<img class="sw-mark-art sw-mark-static" src="assets/swarm-mark.png" alt="" draggable="false" loading="eager" decoding="sync">' +
      '<svg class="sw-mark-fx" viewBox="0 0 64 64" fill="none" aria-hidden="true" focusable="false">' +
      '<g class="sw-mark-fallback">' +
      '<path d="M26 28.5C15.5 20.5 8.5 24 10 32.2c1.2 6 8.8 7.6 15.8 3.6M38 28.5c10.5-8 17.5-4.5 16 3.7-1.2 6-8.8 7.6-15.8 3.6" fill="currentColor" fill-opacity=".22" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>' +
      '<ellipse cx="32" cy="39.5" rx="9.2" ry="13.5" fill="currentColor" fill-opacity=".16" stroke="currentColor" stroke-width="2.4"/>' +
      '<path d="M23.5 36.2h17M24.8 43.2h14.4" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>' +
      '<circle cx="32" cy="20.5" r="5.6" fill="currentColor" fill-opacity=".2" stroke="currentColor" stroke-width="2.4"/>' +
      '<path d="M28.6 15.6L24.5 10.6M35.4 15.6l4.1-5" stroke="currentColor" stroke-width="2.3" stroke-linecap="round"/>' +
      '</g>' +
      (active
        ? '<g class="sw-orbit-group">' +
          '<path class="sw-orbit-arc" d="M40 1.8a31 31 0 0 1 21.8 20.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" opacity=".24"/>' +
          '<path class="sw-orbit-arc" d="M24 62.2a31 31 0 0 1-21.8-20.6" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" opacity=".14"/>' +
          '</g>'
        : '') +
      '</svg></span>';
  }

  function workerGlyphHtml(name, state, idx) {
    const isMonitor = /^monitor(?:-\d+)?$/.test(String(name || ''));
    if (typeof MH.swarmWorkerMark === 'function') return MH.swarmWorkerMark(name, state, isMonitor);
    const live = state === 'running' || state === 'working';
    const done = state === 'done' || state === 'completed';
    const waiting = state === 'waiting' || state === 'queued' || state === 'stopping';
    const failed = state === 'failed' || state === 'interrupted';
    const shape = failed
      ? '<circle cx="8" cy="8" r="5.6" stroke="currentColor" stroke-width="1.25" opacity=".4"/><path d="M8 4.8v3.7" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/><circle cx="8" cy="11.15" r=".95" fill="currentColor"/>'
      : done
        ? '<circle cx="8" cy="8" r="5.65" stroke="currentColor" stroke-width="1.2" opacity=".34"/><path d="M5.15 8.2l1.95 1.95 3.8-4.1" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"/>'
        : live
          ? '<circle class="sw-wg-ring" cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.35" opacity=".48"/><circle class="sw-wg-core" cx="8" cy="8" r="2.2" fill="currentColor"/>'
          : isMonitor
            ? '<circle cx="8" cy="8" r="5.35" stroke="currentColor" stroke-width="1.2" opacity=".3"/><path d="M8 4.3a3.7 3.7 0 0 1 3.7 3.7" stroke="currentColor" stroke-width="1.45" stroke-linecap="round"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/>'
            : waiting
              ? '<circle cx="8" cy="8" r="5.25" stroke="currentColor" stroke-width="1.45" opacity=".78"/><circle cx="8" cy="8" r="1.45" fill="currentColor" opacity=".82"/>'
              : '<circle cx="8" cy="8" r="4.9" stroke="currentColor" stroke-width="1.3" opacity=".58"/>';
    return '<span class="sw-w-glyph is-' + esc(state || 'unknown') + (live ? ' is-live is-running' : '') + (isMonitor ? ' is-monitor' : '') + '" aria-hidden="true">' +
      '<svg viewBox="0 0 16 16" fill="none">' + shape + '</svg></span>';
  }

  function sessionOwners(s) {
    if (!s) return [];
    const out = [s];
    const seen = new Set([s.id]);
    const lanes = s.groupLanes && typeof s.groupLanes === 'object' ? Object.values(s.groupLanes) : [];
    for (const laneId of lanes) {
      if (!laneId || seen.has(laneId)) continue;
      const lane = (M && M.children && M.children.get(laneId)) || (M && M.session && M.session(laneId));
      if (lane && lane.parentSessionId === s.id && !lane.panelSideChatOf) {
        seen.add(lane.id);
        out.push(lane);
      }
    }
    return out;
  }

  function messageHasSwarmSignal(m) {
    if (!m || m.role !== 'agent') return false;
    const items = (m.execution && m.execution.items) || [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it) continue;
      if (it.collaboration && it.collaboration.source === 'antigravity-native' && it.collaboration.tool === 'swarm') return true;
      if (SWARM_TOOL_RE.test(String(it.title || it.summary || '').trim())) return true;
    }
    const tools = m.tools || [];
    for (let i = 0; i < tools.length; i++) {
      const t = tools[i];
      if (t && SWARM_TOOL_RE.test(String(t.summary || t.title || '').trim())) return true;
    }
    return false;
  }

  const hintMemo = new Map();
  function rememberNegativeHint(id, sig) {
    if (!id) return;
    if (hintMemo.size > 200) hintMemo.clear();
    hintMemo.set(id, sig);
  }
  function hasSwarmHint(s) {
    if (!s) return false;
    const rec = s.id ? store.get(s.id) : null;
    if (rec && (rec.hasHint || (rec.data && rec.data.available))) return true;
    const owners = sessionOwners(s);
    let sig = String(owners.length);
    for (let oi = 0; oi < owners.length; oi++) {
      const msgs = owners[oi].messages || [];
      const last = msgs[msgs.length - 1];
      const itemsLen = last && last.execution && Array.isArray(last.execution.items) ? last.execution.items.length : 0;
      const toolsLen = last && Array.isArray(last.tools) ? last.tools.length : 0;
      const lastUserTextLen = last && last.role === 'user' ? String(last.text || '').length : 0;
      sig += '|' + (owners[oi].id || '') + ':' + msgs.length + ':' + (last ? (last.id || '') + ':' + itemsLen + ':' + toolsLen + ':' + lastUserTextLen : '');
    }
    if ((rec && rec.hintSig === sig) || (s.id && hintMemo.get(s.id) === sig)) return false;
    for (let oi = 0; oi < owners.length; oi++) {
      const owner = owners[oi];
      const msgs = owner.messages || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m) continue;
        if ((m.role === 'user' && hasSwarmPrompt(m.text)) || (m.role === 'agent' && messageHasSwarmSignal(m))) {
          if (s.id) hintMemo.delete(s.id);
          if (rec) { rec.hasHint = true; rec.hintSig = sig; }
          return true;
        }
      }
    }
    if (rec) rec.hintSig = sig;
    rememberNegativeHint(s.id, sig);
    return false;
  }

  function hasLiveAntigravity(s) {
    if (!s) return false;
    const owners = sessionOwners(s);
    for (let oi = 0; oi < owners.length; oi++) {
      const msgs = owners[oi].messages || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m && m.role === 'agent' && (m.engine === 'antigravity' || (m.nativeRun && m.nativeRun.engine === 'antigravity')) &&
          (m.status === 'streaming' || m.status === 'stopping')) return true;
      }
    }
    return false;
  }

  function activeTaskId() {
    const r = MH.state && MH.state.route;
    return r && r.name === 'task' && r.params ? r.params.id : null;
  }

  function getRec(sid) {
    if (!sid) return null;
    let rec = store.get(sid);
    if (!rec) {
      rec = { loading: false, data: null, error: '', loadedAt: 0, revKey: '', stamp: 0, timer: 0, prevHeadSeq: 0, freshSeqs: new Map(), sessionRev: -1, hasHint: false, hintSig: '', waitingTyping: false };
      store.set(sid, rec);
    }
    return rec;
  }

  function stopPoll(sid) {
    const rec = sid && store.get(sid);
    if (rec && rec.timer) {
      clearTimeout(rec.timer);
      rec.timer = 0;
    }
  }

  function deferIfTyping(sid, fn) {
    if (!(MH && typeof MH.isTyping === 'function' && MH.isTyping())) return false;
    const rec = getRec(sid);
    if (rec && rec.waitingTyping) return true;
    if (rec) rec.waitingTyping = true;
    const resume = () => {
      if (rec) rec.waitingTyping = false;
      if (activeTaskId() !== sid || (typeof document !== 'undefined' && document.hidden)) return;
      fn();
    };
    if (typeof MH.afterTyping === 'function') MH.afterTyping(resume);
    else setTimeout(resume, 350);
    return true;
  }

  function schedulePoll(sid) {
    const rec = sid && store.get(sid);
    if (!rec) return;
    if (rec.timer) { clearTimeout(rec.timer); rec.timer = 0; }
    if (activeTaskId() !== sid) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    const s = M && M.session ? M.session(sid) : null;
    if (!s) return;
    const live = Boolean((rec.data && rec.data.available && rec.data.active) || (hasSwarmHint(s) && hasLiveAntigravity(s)));
    if (!live) return;
    rec.timer = setTimeout(() => {
      rec.timer = 0;
      if (activeTaskId() !== sid || (typeof document !== 'undefined' && document.hidden)) return;
      if (deferIfTyping(sid, () => ensure(sid, { force: true }))) return;
      ensure(sid, { force: true });
    }, 2200);
  }

  function ensure(sid, opts) {
    if (!sid || !MH.api || !MH.api.get) return null;
    const o = opts || {};
    const s = M && M.session ? M.session(sid) : null;
    if (!o.force && s && !hasSwarmHint(s)) return null;
    const rec = getRec(sid);
    if (!rec || rec.loading) return rec && rec.data && rec.data.available ? rec.data : null;
    if (!o.immediate && deferIfTyping(sid, () => ensure(sid, o))) {
      return rec.data && rec.data.available ? rec.data : null;
    }
    const now = Date.now();
    const sRev = s && Number.isSafeInteger(s.rev) ? s.rev : -1;
    const live = Boolean((rec.data && rec.data.available && rec.data.active) || (s && hasLiveAntigravity(s)));
    const ttl = live ? 1800 : (rec.data && rec.data.available ? 10000 : 12000);
    if (!o.force && rec.loadedAt && (now - rec.loadedAt) < ttl && (rec.sessionRev === sRev || !live)) {
      if (live) schedulePoll(sid);
      return rec.data && rec.data.available ? rec.data : null;
    }
    rec.loading = true;
    rec.sessionRev = sRev;
    MH.api.get('/api/sessions/' + enc(sid) + '/swarm').then((data) => {
      rec.loading = false;
      rec.loadedAt = Date.now();
      rec.error = '';
      const nextRev = data && data.available ? String(data.revision || data.updatedAt || data.headSeq || '1') : 'none';
      const changed = nextRev !== rec.revKey;
      if (data && data.available) {
        const prevHead = rec.prevHeadSeq || 0;
        if (prevHead > 0 && data.headSeq > prevHead) {
          const expireAt = Date.now() + 2600;
          (data.posts || []).forEach((p) => {
            if (p && p.seq > prevHead) rec.freshSeqs.set(p.seq, expireAt);
          });
        }
        rec.prevHeadSeq = data.headSeq || 0;
      }
      rec.data = data || { available: false };
      if (changed) {
        rec.revKey = nextRev;
        rec.stamp++;
        if (MH.emit) {
          if (!deferIfTyping(sid, () => { if (MH.emit) MH.emit('swarm', { sid, data: rec.data }); })) {
            MH.emit('swarm', { sid, data: rec.data });
          }
        }
      }
      schedulePoll(sid);
    }, (err) => {
      rec.loading = false;
      rec.loadedAt = Date.now();
      const nextErr = (err && err.message) || '同步失败';
      const errChanged = rec.error !== nextErr;
      rec.error = nextErr;
      if (errChanged) {
        rec.stamp++;
        if (MH.emit) MH.emit('swarm', { sid, data: rec.data });
      }
      schedulePoll(sid);
    });
    return rec.data && rec.data.available ? rec.data : null;
  }

  function refresh(sid) {
    return ensure(sid, { force: true });
  }

  function get(sid) {
    const rec = sid && store.get(sid);
    return rec && rec.data && rec.data.available ? rec.data : null;
  }

  function sig(sid) {
    const rec = sid && store.get(sid);
    const ui = sid && boardUi.get(sid);
    const uiKey = ui ? ('|' + (ui.filter || 'all') + ':' + (ui.sort || 'desc') + ':' + (ui.limit || 12) + ':' + (ui.showDoneMembers ? 1 : 0)) : '';
    if (!rec) return uiKey;
    return (rec.loading ? 'L:' : '') + rec.stamp + ':' + (rec.revKey || '') + uiKey;
  }

  function watch(s) {
    if (!s || !s.id) return;
    if (hasSwarmHint(s)) ensure(s.id);
  }

  function memberToNativeRow(swarm, m) {
    if (!swarm || !m) return null;
    return {
      id: m.nativeAgentId,
      kind: 'native',
      provenance: 'native',
      controllable: false,
      ownerSessionId: m.ownerSessionId || swarm.ownerSessionId || swarm.sessionId,
      sourceId: encodeURIComponent(JSON.stringify(['antigravity-native', swarm.parentNativeId, m.childId])),
      parentNativeId: m.parentNativeId || swarm.parentNativeId,
      nativeThreadId: m.childId,
      engine: 'antigravity',
      source: 'antigravity-native',
      title: m.name,
      role: m.isMonitor ? 'monitor' : m.role,
      state: m.state,
      rawStatus: m.state,
      message: m.liveStep || m.lastPostSummary || null,
      prompt: m.task || null,
      model: m.model || null,
      effort: null,
      observations: [],
      isSwarm: true,
      swarmMember: m,
    };
  }

  function mergedNativeAgents(session, baseNative) {
    const list = Array.isArray(baseNative) ? baseNative.slice() : [];
    const swarm = session && get(session.id);
    if (!swarm || !Array.isArray(swarm.members) || !swarm.members.length) return list;
    const byThread = new Map();
    for (let i = 0; i < list.length; i++) {
      const row = list[i];
      if (row && row.nativeThreadId) byThread.set(row.nativeThreadId, i);
    }
    for (let i = 0; i < swarm.members.length; i++) {
      const m = swarm.members[i];
      const mapped = memberToNativeRow(swarm, m);
      if (!mapped) continue;
      if (byThread.has(m.childId)) {
        const idx = byThread.get(m.childId);
        const existing = list[idx];
        list[idx] = {
          ...existing,
          state: m.state || existing.state,
          model: m.model || existing.model,
          message: m.liveStep || m.lastPostSummary || existing.message,
          prompt: m.task || existing.prompt,
          isSwarm: true,
          swarmMember: m,
        };
      } else {
        byThread.set(m.childId, list.length);
        list.push(mapped);
      }
    }
    return list;
  }

  function findNativeAgent(session, id) {
    if (!session || !id) return null;
    const fromModel = M && M.nativeAgent ? M.nativeAgent(session, id) : null;
    const swarm = get(session.id);
    if (fromModel) {
      if (swarm && Array.isArray(swarm.members)) {
        const hit = swarm.members.find((m) => m.childId === fromModel.nativeThreadId || m.nativeAgentId === id);
        if (hit) {
          return {
            ...fromModel,
            state: hit.state || fromModel.state,
            model: hit.model || fromModel.model,
            prompt: hit.task || fromModel.prompt,
            message: hit.liveStep || hit.lastPostSummary || fromModel.message,
            isSwarm: true,
            swarmMember: hit,
          };
        }
      }
      return fromModel;
    }
    if (!swarm || !Array.isArray(swarm.members)) return null;
    const direct = swarm.members.find((m) => m.nativeAgentId === id || m.childId === id);
    if (direct) return memberToNativeRow(swarm, direct);
    // Match legacy unprefixed sourceId too.
    const bySource = swarm.members.find((m) => encodeURIComponent(JSON.stringify(['antigravity-native', swarm.parentNativeId, m.childId])) === id);
    return bySource ? memberToNativeRow(swarm, bySource) : null;
  }

  function formatBoardText(text) {
    let out = esc(String(text || ''));
    out = out.replace(/`([^`\n]{1,120})`/g, '<code class="sw-code">$1</code>');
    out = out.replace(/\[done\]/gi, '<span class="sw-tag is-done">已完成</span>');
    out = out.replace(/\[stall\]/gi, '<span class="sw-tag is-stall">停滞</span>');
    out = out.replace(/(^|[\s(（【\[])(@[a-zA-Z0-9#][a-zA-Z0-9_#-]{0,31})/g, (_, pre, mention) => {
      const name = mention.slice(1);
      const col = workerColor(name);
      return pre + '<span class="sw-mention" style="--sw-c:' + esc(col) + '">' + mention + '</span>';
    });
    out = out.replace(/(^|[\s(（【\[])(#\d{1,4})\b/g, '$1<span class="sw-seq-ref">$2</span>');
    return out;
  }

  function cleanPreviewText(text) {
    return String(text || '')
      .replace(/^(?:@[a-zA-Z0-9#_-]+\s+)+/, '')
      .replace(/^\[(?:done|stall)\]\s*/i, '')
      .replace(/```[\s\S]*?```/g, ' [代码片段] ')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/^#+\s*/gm, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function renderBoardBodyHtml(rawText) {
    const src = String(rawText || '').trim();
    if (!src) return '';
    if (MH.md && typeof MH.md.render === 'function') {
      let html = MH.md.render(src, { cls: 'sw-post-body sw-post-md', proposals: false, paths: false });
      // Decorate plain text nodes outside code/pre/a and HTML tags with @mention, #seq, and 已完成/停滞 pills
      html = html.replace(/(<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<a\b[^>]*>[\s\S]*?<\/a>)|(<[^>]+>)|([^<]+)/gi, (m, skip, tag, txt) => {
        if (skip || tag) return skip || tag;
        let t = txt;
        t = t.replace(/\[done\]/gi, '<span class="sw-tag is-done">已完成</span>');
        t = t.replace(/\[stall\]/gi, '<span class="sw-tag is-stall">停滞</span>');
        t = t.replace(/(^|[\s(（【\[])(@[a-zA-Z0-9#][a-zA-Z0-9_#-]{0,31})/g, (_, pre, mention) => {
          const name = mention.slice(1);
          return pre + '<span class="sw-mention" style="--sw-c:' + esc(workerColor(name)) + '">' + mention + '</span>';
        });
        t = t.replace(/(^|[\s(（【\[])(#\d{1,4})\b/g, '$1<span class="sw-seq-ref">$2</span>');
        return t;
      });
      return html;
    }
    return '<div class="sw-post-body">' + formatBoardText(src) + '</div>';
  }

  function countLines(text) {
    const s = String(text || '').trim();
    if (!s) return 0;
    return s.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  }

  function getBoardUi(sid) {
    if (!sid) return { filter: 'all', sort: 'desc', limit: 12, showDoneMembers: false };
    let ui = boardUi.get(sid);
    if (!ui) {
      ui = { filter: 'all', sort: 'desc', limit: 12, showDoneMembers: false };
      boardUi.set(sid, ui);
    }
    return ui;
  }

  function shortClock(timeStr) {
    const s = String(timeStr || '').trim();
    if (!s) return '';
    const m = /(\d{2}:\d{2}:\d{2})/.exec(s);
    if (m) return m[1];
    const t = Date.parse(s);
    if (!Number.isFinite(t)) return '';
    return new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function isFreshPost(sid, seq) {
    const rec = sid && store.get(sid);
    if (!rec || !rec.freshSeqs.has(seq)) return false;
    if (Date.now() > rec.freshSeqs.get(seq)) {
      rec.freshSeqs.delete(seq);
      return false;
    }
    return true;
  }

  function messageMatchesSwarm(m, swarm, items) {
    if (messageHasSwarmSignal(m)) return true;
    if (!swarm || !swarm.available || !m || m.role !== 'agent') return false;
    if (Array.isArray(swarm.messageIds) && (swarm.messageIds.includes(m.id) || (m.laneMessageId && swarm.messageIds.includes(m.laneMessageId)))) {
      // Only attach to messages that actually ran swarm tools, or the first Antigravity message if items carry swarm.
      return (items || []).some((it) => it && (SWARM_TOOL_RE.test(String(it.title || '').trim()) || (it.collaboration && it.collaboration.tool === 'swarm')));
    }
    return false;
  }

  function fallbackMembersFromItems(m, session, items) {
    const map = new Map();
    const parent = (m.nativeRun && m.nativeRun.nativeId) || m.nativeId || (session && session.nativeIds && session.nativeIds.antigravity) || (session && session.nativeId) || '';
    (items || []).forEach((it) => {
      if (!it || !it.collaboration || it.collaboration.source !== 'antigravity-native' || it.collaboration.tool !== 'swarm') return;
      const states = it.collaboration.agentsStates || {};
      Object.entries(states).forEach(([cid, st]) => {
        if (!cid.startsWith('swarm:')) return;
        const name = (st && st.title) || cid.slice(6);
        const state = M && M.nativeAgentState ? M.nativeAgentState(st && st.status, 'antigravity-native') : ((st && st.status) || 'unknown');
        const baseId = parent ? encodeURIComponent(JSON.stringify(['antigravity-native', parent, cid])) : '';
        map.set(name, {
          name,
          childId: cid,
          nativeAgentId: baseId,
          isMonitor: /^monitor(?:-\d+)?$/.test(name),
          state,
          task: '',
          postCount: 0,
          lastPostSeq: 0,
          lastPostSummary: (st && st.message) || '',
          liveStep: '',
        });
      });
    });
    return [...map.values()];
  }

  function isMonitorMember(m) {
    if (!m) return false;
    return Boolean(m.isMonitor || /^monitor(?:-\d+)?$/.test(String(m.name || m.title || '')));
  }

  function doneAuthorsOf(swarm) {
    const set = new Set();
    const posts = (swarm && Array.isArray(swarm.posts)) ? swarm.posts : [];
    for (let i = 0; i < posts.length; i++) {
      const p = posts[i];
      if (p && p.isDone && p.agent) set.add(p.agent);
    }
    return set;
  }

  function memberPostedDone(m, doneAuthors) {
    if (!m) return false;
    if (m.postedDone === true) return true;
    if (!doneAuthors) return false;
    return Boolean((m.name && doneAuthors.has(m.name)) || (m.title && doneAuthors.has(m.title)));
  }

  function memberDisplayMeta(m, doneAuthors) {
    const rawSt = String((m && (m.state || m.st)) || 'unknown');
    const retiredDone = (rawSt === 'killed' || (m && m.killed === true)) && memberPostedDone(m, doneAuthors);
    return {
      state: retiredDone ? 'done' : rawSt,
      retiredDone,
      label: retiredDone ? '已完成' : stateLabel(rawSt),
      rank: retiredDone ? 3.5 : stateRank(rawSt),
    };
  }

  /**
   * Single source of truth for Swarm progress & overall status across
   * inline chat card, right-panel Swarm Board hero, and floating Overview card.
   * Accepts (swarm, optsOrMembers) where optsOrMembers may be an Array of fallback
   * members or an options object { members?, streaming? }.
   */
  function summarize(swarm, optsOrMembers) {
    const o = Array.isArray(optsOrMembers) ? { members: optsOrMembers } : (optsOrMembers || {});
    const rawMembers = Array.isArray(o.members) && o.members.length
      ? o.members
      : (swarm && Array.isArray(swarm.members) && swarm.members.length
        ? swarm.members
        : (Array.isArray(o.members) ? o.members : []));
    const posts = (swarm && Array.isArray(swarm.posts)) ? swarm.posts : [];
    const doneAuthors = doneAuthorsOf(swarm);
    const hasCoordDone = posts.some((p) => p && p.agent === 'coordinator' && p.isDone && (!p.mentions || !p.mentions.length));

    let running = 0;
    let waiting = 0;
    let idle = 0;
    let failed = 0;
    let activeDone = 0;
    let retiredDone = 0;
    let retiredAborted = 0;
    let monitors = 0;
    let monitorRunning = 0;

    for (let i = 0; i < rawMembers.length; i++) {
      const m = rawMembers[i];
      if (!m) continue;
      const st = String(m.state || m.st || 'unknown');
      if (isMonitorMember(m)) {
        monitors++;
        if (st === 'running' || st === 'run' || st === 'stopping') monitorRunning++;
        continue;
      }
      const isKilled = st === 'killed' || m.killed === true;
      if (isKilled) {
        if (memberPostedDone(m, doneAuthors)) retiredDone++;
        else retiredAborted++;
      } else if (st === 'running' || st === 'run' || st === 'stopping') {
        running++;
      } else if (st === 'done' || st === 'completed') {
        activeDone++;
      } else if (st === 'waiting' || st === 'queued') {
        waiting++;
      } else if (st === 'failed' || st === 'interrupted') {
        failed++;
      } else {
        idle++;
      }
    }

    const totalMembers = rawMembers.length;
    const liveWorkTotal = running + waiting + idle + failed + activeDone;
    const workMembersTotal = liveWorkTotal + retiredDone + retiredAborted;
    const effectiveDone = activeDone + retiredDone;
    const effectiveTotal = (liveWorkTotal + retiredDone) > 0
      ? (liveWorkTotal + retiredDone)
      : (retiredAborted > 0 ? retiredAborted : totalMembers);

    const swarmExplicitDone = Boolean(
      swarm && (
        swarm.done === true ||
        (swarm.status === 'completed' && !swarm.active) ||
        (hasCoordDone && !swarm.active)
      )
    );
    const allWorkFinished = workMembersTotal > 0 && running === 0 && waiting === 0 && failed === 0 &&
      (effectiveDone > 0 || (retiredAborted > 0 && liveWorkTotal === 0));

    const isLive = !(running === 0 && swarmExplicitDone) && Boolean(
      running > 0 ||
      (swarm && swarm.active === true) ||
      (o.streaming && (!swarm || swarm.status !== 'completed'))
    );
    const isCompleted = !isLive && Boolean(
      swarmExplicitDone ||
      (swarm && swarm.status === 'completed') ||
      (allWorkFinished && effectiveDone > 0)
    );
    const isWaiting = !isLive && !isCompleted && waiting > 0;
    const isEnded = !isLive && !isCompleted && !isWaiting && workMembersTotal > 0 && liveWorkTotal === 0 && retiredAborted > 0;
    const phase = isLive ? 'running' : isCompleted ? 'completed' : isWaiting ? 'waiting' : isEnded ? 'ended' : 'idle';

    const doneCount = isCompleted && effectiveTotal > 0 ? Math.max(effectiveDone, effectiveTotal) : effectiveDone;
    const rawPct = effectiveTotal > 0 ? Math.round((effectiveDone * 100) / effectiveTotal) : (isLive ? 15 : 0);
    const pct = isCompleted
      ? 100
      : (isLive && running > 0 ? Math.min(99, Math.max(0, rawPct)) : Math.max(0, Math.min(100, rawPct)));

    const postCount = (swarm && swarm.counts && Number.isFinite(swarm.counts.posts))
      ? swarm.counts.posts
      : posts.length;

    const badgeText = phase === 'running'
      ? (running > 0 ? running + ' 运行中' : '运行中')
      : phase === 'completed'
        ? '协作完成'
        : phase === 'waiting'
          ? (waiting + ' 待命中')
          : phase === 'ended'
            ? '已结束'
            : (totalMembers ? '待命中' : '正在载入看板…');
    const shortBadgeText = phase === 'running'
      ? (running > 0 ? running + ' 运行中' : '运行中')
      : phase === 'completed'
        ? '已完成'
        : phase === 'waiting'
          ? '等待中'
          : phase === 'ended'
            ? '已结束'
            : '待命中';
    const badgeTone = phase === 'running' ? 'live' : phase === 'completed' ? 'done' : phase === 'waiting' ? 'waiting' : 'idle';

    const ratioText = effectiveTotal > 0 ? (doneCount + '/' + effectiveTotal) : '';
    const metaParts = [];
    if (phase === 'completed') {
      metaParts.push(effectiveTotal > 0 ? (doneCount + '/' + effectiveTotal + ' 已完成') : '全部完成');
    } else if (phase === 'running') {
      if (effectiveTotal > 0) metaParts.push(effectiveDone + '/' + effectiveTotal + ' 已完成');
      if (waiting > 0) metaParts.push(waiting + ' 等待中');
    } else if (phase === 'waiting') {
      if (effectiveTotal > 0) metaParts.push(effectiveDone + '/' + effectiveTotal + ' 已完成');
      metaParts.push(waiting + ' 等待中');
    } else if (phase === 'ended') {
      metaParts.push(retiredAborted + ' 项已结束');
    } else if (effectiveTotal > 0) {
      metaParts.push(effectiveDone + '/' + effectiveTotal + ' 已完成');
    }
    if (postCount > 0) metaParts.push(postCount + ' 条消息');
    const metaText = metaParts.join(' · ');

    return {
      status: phase,
      phase,
      isLive,
      isDone: isCompleted,
      isCompleted,
      badgeTone,
      badge: badgeText,
      badgeText,
      shortBadge: shortBadgeText,
      shortBadgeText,
      done: doneCount,
      total: effectiveTotal,
      pct,
      ratioText,
      metaText,
      posts: postCount,
      postCount,
      running,
      waiting,
      idle,
      failed,
      activeDone,
      retired: retiredDone + retiredAborted,
      retiredDone,
      retiredAborted,
      monitors,
      monitorRunning,
      memberCount: totalMembers,
      totalMembers,
    };
  }

  function inlineCardKey(session, m, swarm) {
    return String((session && session.id) || '') + ':' + String((m && m.id) || (swarm && swarm.parentNativeId) || 'swarm');
  }

  function inlineCardHtml(m, session, items) {
    if (!session || !m) return '';
    const swarm = get(session.id);
    const hasSignal = messageMatchesSwarm(m, swarm, items);
    if (!hasSignal) return '';
    if (!swarm) ensure(session.id);

    const streaming = m.status === 'streaming' || m.status === 'stopping';
    const doneAuthors = doneAuthorsOf(swarm);
    const members = (swarm && Array.isArray(swarm.members) && swarm.members.length)
      ? swarm.members.slice()
      : fallbackMembersFromItems(m, session, items);
    members.sort((a, b) => (memberDisplayMeta(a, doneAuthors).rank - memberDisplayMeta(b, doneAuthors).rank) || String(a.name).localeCompare(String(b.name)));

    const summary = summarize(swarm, { members, streaming });
    const isLive = summary.isLive;
    const isCompleted = summary.isCompleted;
    const postCount = summary.postCount;
    const title = (swarm && swarm.title) || 'Swarm 蜂群协作';
    const goalLine = (swarm && swarm.goal && swarm.goal.line) || '';
    const cardKey = inlineCardKey(session, m, swarm);
    const isExpanded = expandedInlineCards.has(cardKey);
    const bodyId = 'sw-body-' + String(m.id || 'card').replace(/[^a-zA-Z0-9_-]/g, '');

    const rec = store.get(session.id);
    const emptyRow = rec && rec.error
      ? '<div class="sw-loading-row"><span>蜂群状态暂时读取失败</span><button class="btn btn-plain btn-sm" type="button" data-action="pn-swarm-refresh">重试</button></div>'
      : '<div class="sw-loading-row"><span class="spinner spinner-xs" aria-hidden="true"></span><span class="shimmer-text">正在同步蜂群成员与留言板…</span></div>';
    const rowsHtml = members.length
      ? '<div class="sa-list sw-worker-list">' + members.map((w, idx) => {
        const dm = memberDisplayMeta(w, doneAuthors);
        const wLive = dm.state === 'running';
        const openAttrs = w.nativeAgentId
          ? ' type="button" data-action="th-open-native-subagent" data-native="' + esc(w.nativeAgentId) + '"'
          : '';
        const tag = openAttrs ? 'button' : 'div';
        const note = cleanPreviewText(wLive && w.liveStep
          ? w.liveStep
          : (w.lastPostSummary || w.task || (w.isMonitor ? '看板防停滞监控' : '')));
        return '<div class="sa-row sw-worker-row is-' + esc(dm.state) + (dm.retiredDone ? ' is-archived' : '') + (wLive ? ' is-live' : '') + '">' +
          '<' + tag + ' class="sa-row-main"' + openAttrs + ' title="' + esc(w.task || w.name) + '">' +
          workerGlyphHtml(w.name, dm.state, idx) +
          '<span class="sw-w-body"><span class="sw-w-top">' +
          '<span class="sa-title' + (wLive ? ' shimmer-text' : '') + '">' + esc(w.name) + '</span>' +
          (w.isMonitor ? '<span class="sw-role-chip">监工</span>' : '') +
          (dm.retiredDone ? '<span class="sw-role-chip">已归档</span>' : '') +
          (w.lastPostSeq ? '<span class="sw-seq-chip">#' + w.lastPostSeq + '</span>' : '') +
          '</span>' +
          (note ? '<span class="sw-w-note' + (wLive ? ' shimmer-text' : '') + '">' + esc(note) + '</span>' : '') +
          '</span>' +
          '<span class="sa-state is-' + esc(dm.state) + '">' +
          (wLive ? '<span class="spinner spinner-xs" aria-hidden="true"></span>' : '') +
          esc(dm.label) + '</span>' +
          '</' + tag + '></div>';
      }).join('') + '</div>'
      : emptyRow;

    // Mini board ticker: prefer worker handoff & completion posts over raw setup briefs.
    let tickerHtml = '';
    if (swarm && Array.isArray(swarm.posts) && swarm.posts.length) {
      const nonBrief = swarm.posts.filter((p) => p.agent !== 'coordinator' || p.isDone);
      const picked = (nonBrief.length ? nonBrief : swarm.posts).slice(-3);
      tickerHtml = '<div class="sw-mini-board">' +
        '<div class="sw-mini-head"><span>蜂群留言板动态</span><span class="sw-mini-count">' + postCount + ' 条记录</span></div>' +
        '<ol class="sw-mini-list">' + picked.map((p) => {
          const fresh = isFreshPost(session.id, p.seq);
          const target = p.mentions && p.mentions.length ? p.mentions.slice(0, 2).map((n) => '@' + n).join(' ') : '';
          const snippet = cleanPreviewText(p.summary || p.text).slice(0, 96);
          return '<li class="sw-mini-item' + (p.isDone ? ' is-done' : '') + (fresh ? ' is-new' : '') + '">' +
            '<span class="sw-mini-seq">#' + p.seq + '</span>' +
            '<span class="sw-mini-dot" style="background:' + esc(workerColor(p.agent)) + '"></span>' +
            '<span class="sw-mini-who">' + esc(p.agent) + '</span>' +
            (target ? '<span class="sw-handoff-arrow' + (isLive ? ' is-live' : '') + '" aria-hidden="true">→</span><span class="sw-mini-to">' + esc(target) + '</span>' : '') +
            (p.isDone ? '<span class="sw-tag is-done">已完成</span>' : '') +
            '<span class="sw-mini-txt">' + esc(snippet) + '</span>' +
            '</li>';
        }).join('') + '</ol></div>';
    }

    const isIndeterminate = Boolean(isLive && !isCompleted && summary.pct === 0);
    const fillWidth = isCompleted
      ? 100
      : (summary.pct > 0 ? Math.max(6, Math.min(100, summary.pct)) : 0);
    const pctLabel = summary.total > 0 ? (summary.pct + '%') : (isCompleted ? '100%' : '');
    const metaLine = summary.metaText || goalLine || (members.length ? members.length + ' 成员' : '正在同步…');
    const toggleChev = MH.icon ? MH.icon('chevron-down', 'ic-xs sw-chev') : '';

    return '<section class="am-subagents am-swarm' +
      (isExpanded ? ' is-expanded' : ' is-collapsed') +
      (isLive ? ' is-live is-running' : ' is-settled') +
      '" aria-label="Swarm 蜂群协作" data-subagents-card data-swarm-card data-sw-card-key="' + esc(cardKey) + '">' +
      (isLive ? '<div class="sw-live-rail" aria-hidden="true"></div>' : '') +
      '<div class="sw-head sw-inline-head">' +
      hubSvg(isLive, 22) +
      '<div class="sw-head-main" style="cursor:pointer" data-action="sw-inline-toggle" data-sw-card-key="' + esc(cardKey) + '" title="' + esc(goalLine || title) + '">' +
      '<div class="sw-head-row">' +
      '<span class="sw-title">' + esc(title) + '</span>' +
      '</div>' +
      '<div class="sw-inline-meta tnum">' + esc(metaLine) + '</div>' +
      '</div>' +
      '<div class="sw-inline-actions">' +
      '<span class="sw-badge is-' + esc(summary.badgeTone) + '">' +
      (isLive ? '<span class="sw-ping" aria-hidden="true"></span>' : '') +
      esc(summary.badgeText) + '</span>' +
      '<button class="sw-inline-toggle" type="button" data-action="sw-inline-toggle" data-sw-card-key="' + esc(cardKey) + '" aria-expanded="' + isExpanded + '" aria-controls="' + esc(bodyId) + '" aria-label="' + (isExpanded ? '收起蜂群成员详情' : '展开蜂群成员详情') + '">' +
      '<span class="sw-inline-toggle-lbl">' + (isExpanded ? '收起' : '展开') + '</span>' + toggleChev + '</button>' +
      '<button class="sa-open-tab sw-open-btn" type="button" data-action="th-open-swarm-board">看板' + (MH.icon ? MH.icon('chevron-right', 'ic-xs') : '') + '</button>' +
      '</div>' +
      '</div>' +
      '<div class="sw-progress-row">' +
      '<div class="sw-progress sw-progress-track' + (isIndeterminate ? ' is-indeterminate' : '') + '" aria-hidden="true"><div class="sw-progress-fill' + (isLive ? ' is-live' : (isCompleted ? ' is-done' : ' is-idle')) + (isIndeterminate ? ' is-indeterminate' : '') + '" style="width:' + fillWidth + '%"></div></div>' +
      (pctLabel ? '<span class="sw-progress-pct tnum is-' + esc(summary.badgeTone) + (isIndeterminate ? ' is-zero' : '') + '">' + esc(pctLabel) + '</span>' : '') +
      '</div>' +
      '<div class="sw-inline-body" id="' + esc(bodyId) + '"' + (isExpanded ? '' : ' hidden') + '>' +
      (goalLine && summary.metaText ? '<p class="sw-goal-line">' + esc(goalLine) + '</p>' : '') +
      rowsHtml +
      tickerHtml +
      '</div>' +
      '</section>';
  }

  function isLiveSwarmMember(m, doneAuthors) {
    if (!m) return false;
    if (isMonitorMember(m)) return true;
    const dm = memberDisplayMeta(m, doneAuthors);
    return dm.state === 'running' || dm.state === 'working' || dm.state === 'stopping' || dm.state === 'queued' || dm.state === 'waiting' || dm.state === 'failed';
  }

  function renderWorkerCardHtml(m, idx, doneAuthors) {
    const dm = memberDisplayMeta(m, doneAuthors);
    const live = dm.state === 'running' || dm.state === 'working';
    const sub = cleanPreviewText(live && m.liveStep ? m.liveStep : (m.lastPostSummary || m.task || '')) ||
      (m.isMonitor ? '看板看门狗 · 监测协作停滞' : 'Antigravity Swarm Worker');
    const col = workerColor(m.name, idx);
    return '<li><button class="sw-worker-card sw-panel-worker is-' + esc(dm.state) + (dm.retiredDone ? ' is-archived' : '') + (live ? ' is-live' : '') + '" type="button" data-action="pn-native-agent" data-native="' + esc(m.nativeAgentId) + '" style="--sw-c:' + esc(col) + '" title="' + esc(m.task || m.name) + '">' +
      '<div class="sw-wc-top">' +
      workerGlyphHtml(m.name, dm.state, idx) +
      '<span class="sw-wc-name' + (live ? ' shimmer' : '') + '">' + esc(m.name) + '</span>' +
      (m.isMonitor ? '<span class="sw-role-chip">监工</span>' : '') +
      (dm.retiredDone ? '<span class="sw-role-chip">已归档</span>' : '') +
      '<span class="ag-status sw-wc-state is-' + esc(dm.state) + '">' +
      (live ? '<span class="spinner spinner-xs" aria-hidden="true"></span>' : '') +
      esc(dm.label) + '</span>' +
      '</div>' +
      '<div class="sw-wc-sub">' + esc(sub) + '</div>' +
      '<div class="sw-wc-meta">' +
      (m.model ? '<span class="sw-wc-model">' + esc(m.model) + '</span>' : '') +
      (m.postCount ? '<span class="sw-wc-posts">' + m.postCount + ' 条留言</span>' : '') +
      '<span class="sw-wc-go" aria-hidden="true">' + (MH.icon ? MH.icon('chevron-right', 'ic-xs') : '›') + '</span>' +
      '</div></button></li>';
  }

  function boardHtml(session, swarm, opts) {
    if (!swarm || !swarm.available) return '';
    const o = opts || {};
    const doneAuthors = doneAuthorsOf(swarm);
    const members = (swarm.members || []).slice().sort((a, b) => (memberDisplayMeta(a, doneAuthors).rank - memberDisplayMeta(b, doneAuthors).rank) || ((b.lastPostSeq || 0) - (a.lastPostSeq || 0)) || String(a.name).localeCompare(String(b.name)));
    const memberByName = new Map(members.map((m) => [m.name, m]));
    const summary = summarize(swarm, { members });
    const isLive = summary.isLive;
    const isCompleted = summary.isCompleted;
    const counts = swarm.counts || {};

    const sid = (session && session.id) || swarm.sessionId || '';
    const ui = getBoardUi(sid);
    const activeFilter = ui.filter || 'all';
    const sortOrder = ui.sort === 'asc' ? 'asc' : 'desc';
    const postLimit = Math.max(12, Number(ui.limit) || 12);
    const showDoneMembers = Boolean(ui.showDoneMembers);

    const stats = [];
    if (summary.total > 0) stats.push(summary.done + '/' + summary.total + ' 任务完成');
    else stats.push(members.length + ' 成员');
    if (summary.running) stats.push(summary.running + ' 运行中');
    if (summary.retiredDone) stats.push(summary.retiredDone + ' 已归档');
    if (summary.postCount) stats.push(summary.postCount + ' 条看板消息');

    const isIndeterminate = Boolean(isLive && !isCompleted && summary.pct === 0);
    const fillWidth = isCompleted
      ? 100
      : (summary.pct > 0 ? Math.max(6, Math.min(100, summary.pct)) : 0);

    const ownerBadgeHtml = o.hideHeroOwner
      ? ''
      : '<span class="sw-owner-badge">' + (MH.tile ? MH.tile('antigravity', 14) : '') + '<span>Antigravity</span></span>';

    const heroHtml = '<section class="sw-board-hero' + (isLive ? ' is-live is-running' : ' is-settled') + '">' +
      (isLive ? '<div class="sw-live-rail" aria-hidden="true"></div>' : '') +
      '<div class="sw-board-hero-top">' +
      hubSvg(isLive, 26) +
      '<div class="sw-board-hero-main">' +
      '<div class="sw-head-row">' +
      '<b>' + esc(swarm.title || 'Swarm 蜂群看板') + '</b>' +
      ownerBadgeHtml +
      '<span class="sw-badge is-' + esc(summary.badgeTone) + '">' +
      (isLive ? '<span class="sw-ping" aria-hidden="true"></span>' : '') + esc(summary.badgeText) + '</span>' +
      '</div>' +
      (swarm.goal && swarm.goal.line ? '<p class="sw-goal-line">' + esc(swarm.goal.line) + '</p>' : '') +
      '</div>' +
      '<button type="button" class="icon-btn icon-btn-sm" data-action="pn-swarm-refresh" data-tip="刷新蜂群看板" aria-label="刷新蜂群看板">' + (MH.icon ? MH.icon('refresh') : '') + '</button>' +
      '</div>' +
      '<div class="sw-progress-row">' +
      '<div class="sw-progress sw-progress-track' + (isIndeterminate ? ' is-indeterminate' : '') + '" aria-hidden="true"><div class="sw-progress-fill' + (isLive ? ' is-live' : (isCompleted ? ' is-done' : ' is-idle')) + (isIndeterminate ? ' is-indeterminate' : '') + '" style="width:' + fillWidth + '%"></div></div>' +
      '<span class="sw-progress-pct tnum is-' + esc(summary.badgeTone) + (isIndeterminate ? ' is-zero' : '') + '">' + (summary.total > 0 ? (summary.done + '/' + summary.total + ' · ' + summary.pct + '%') : (isCompleted ? '100%' : '0/0')) + '</span>' +
      '</div>' +
      '<div class="sw-board-stats">' + stats.map((s) => '<span class="ag-native-stat">' + esc(s) + '</span>').join('') + '</div>' +
      '</section>';

    const liveMembers = [];
    const settledMembers = [];
    for (let i = 0; i < members.length; i++) {
      if (isLiveSwarmMember(members[i], doneAuthors)) liveMembers.push(members[i]);
      else settledMembers.push(members[i]);
    }
    settledMembers.sort((a, b) => ((b.lastPostSeq || 0) - (a.lastPostSeq || 0)) || String(a.name).localeCompare(String(b.name)));

    let visibleMembers = members;
    let foldedMembers = [];
    let foldBtnLabel = '';
    let unFoldBtnLabel = '';
    if (liveMembers.length > 0 && settledMembers.length > 0) {
      visibleMembers = liveMembers;
      foldedMembers = settledMembers;
      foldBtnLabel = '已完成成员 (' + settledMembers.length + ') · 展开查看';
      unFoldBtnLabel = '收起已完成成员 (' + settledMembers.length + ')';
    } else if (liveMembers.length === 0 && settledMembers.length > 6) {
      visibleMembers = settledMembers.slice(0, 4);
      foldedMembers = settledMembers.slice(4);
      foldBtnLabel = '展开其余 ' + foldedMembers.length + ' 个已完成成员';
      unFoldBtnLabel = '收起其余 ' + foldedMembers.length + ' 个已完成成员';
    }

    const foldedSectionHtml = foldedMembers.length
      ? '<button type="button" class="sw-fold-members-btn' + (showDoneMembers ? ' is-open' : '') + '" data-action="sw-toggle-done-members" data-sid="' + esc(sid) + '" aria-expanded="' + showDoneMembers + '">' +
        (MH.icon ? MH.icon('chevron-down', 'ic-xs sw-fold-members-chev') : '') +
        '<span>' + esc(showDoneMembers ? unFoldBtnLabel : foldBtnLabel) + '</span></button>' +
        (showDoneMembers ? '<div class="sw-fold-members-wrap" data-sw-fold-members="' + esc(sid) + '"><ol class="sw-workers-grid sw-workers-grid-done">' + foldedMembers.map((m, idx) => renderWorkerCardHtml(m, visibleMembers.length + idx, doneAuthors)).join('') + '</ol></div>' : '')
      : '';

    const membersHtml = '<section class="sw-board-sec"><div class="sw-sec-head"><h3 class="sw-sec-h">蜂群成员</h3><span class="sw-sec-sub">点成员看个人思考与轨迹</span></div>' +
      '<ol class="sw-workers-grid">' +
      visibleMembers.map((m, idx) => renderWorkerCardHtml(m, idx, doneAuthors)).join('') +
      '</ol>' +
      foldedSectionHtml +
      '</section>';

    let threadsHtml = '';
    if (Array.isArray(swarm.threads) && swarm.threads.length) {
      const threadsBody = '<div class="sw-threads">' +
        swarm.threads.map((th) => {
          const chips = (th.tasks || []).map((name, idx) => {
            const m = memberByName.get(name);
            const st = m ? m.state : 'unknown';
            const attrs = m && m.nativeAgentId ? ' type="button" data-action="pn-native-agent" data-native="' + esc(m.nativeAgentId) + '"' : '';
            const tag = attrs ? 'button' : 'span';
            return '<' + tag + ' class="sw-thread-chip is-' + esc(st) + '"' + attrs + '>' +
              workerGlyphHtml(name, st, idx) + '<span>' + esc(name) + '</span></' + tag + '>';
          }).join('');
          return '<article class="sw-thread-card"><div class="sw-thread-title">' + esc(th.title || th.id) + '</div>' +
            (th.goal ? '<p class="sw-thread-goal">' + esc(th.goal) + '</p>' : '') +
            (chips ? '<div class="sw-thread-chips">' + chips + '</div>' : '') +
            '</article>';
        }).join('') + '</div>';
      const firstThreadTitle = swarm.threads[0] && (swarm.threads[0].title || swarm.threads[0].id);
      threadsHtml = '<section class="sw-board-sec"><details class="sw-sec-fold" data-step-key="sw-threads">' +
        '<summary class="sw-sec-fold-sum"><span class="sw-sec-h">任务分组</span>' +
        (firstThreadTitle ? '<span class="sw-sec-fold-preview">' + esc(firstThreadTitle) + '</span>' : '') +
        '<span class="sw-sec-sub">' + swarm.threads.length + ' 组</span>' + (MH.icon ? MH.icon('chevron-right', 'sw-fold-chev') : '') + '</summary>' +
        threadsBody + '</details></section>';
    }

    const posts = swarm.posts || [];
    const totalPosts = Math.max(posts.length, Number(counts.posts) || 0);
    const donePosts = posts.filter((p) => p && p.isDone);
    const authorLastSeq = new Map();
    for (let i = 0; i < posts.length; i++) {
      const p = posts[i];
      if (!p || !p.agent) continue;
      const prev = authorLastSeq.get(p.agent) || 0;
      const seq = Number(p.seq) || (i + 1);
      if (seq >= prev) authorLastSeq.set(p.agent, seq);
    }
    const authorNames = Array.from(authorLastSeq.keys()).sort((a, b) => (authorLastSeq.get(b) - authorLastSeq.get(a)) || a.localeCompare(b));
    const filteredPosts = posts.filter((p) => {
      if (!p) return false;
      if (activeFilter === 'done') return Boolean(p.isDone);
      if (activeFilter.startsWith('author:')) return p.agent === activeFilter.slice(7);
      return true;
    }).sort((a, b) => sortOrder === 'asc' ? ((a.seq || 0) - (b.seq || 0)) : ((b.seq || 0) - (a.seq || 0)));

    const visiblePosts = filteredPosts.slice(0, postLimit);
    const remainPosts = Math.max(0, filteredPosts.length - visiblePosts.length);

    const hasFoldable = visiblePosts.some((p) => {
      const bodyRaw = String(p.text || '').replace(/^(?:@[a-zA-Z0-9#_-]+\s+)+/, '').replace(/^\[(?:done|stall)\]\s*/i, '').trim() || String(p.text || '');
      const isBrief = p.agent === 'coordinator' && p.mentions && p.mentions.length > 0 && !p.isDone && p.text.length > 120;
      return isBrief || bodyRaw.length > 110 || countLines(bodyRaw) > 2;
    });

    const filterChips = posts.length > 1
      ? '<div class="sw-filter-bar has-mh-glide" role="tablist" aria-label="筛选留言" data-glide="pill" data-glide-key="sw-filter">' +
        '<button type="button" role="tab" aria-selected="' + (activeFilter === 'all') + '" class="sw-filter-chip' + (activeFilter === 'all' ? ' is-on' : '') + '" data-action="sw-filter" data-sid="' + esc(sid) + '" data-filter="all">全部 ' + posts.length + '</button>' +
        (donePosts.length ? '<button type="button" role="tab" aria-selected="' + (activeFilter === 'done') + '" class="sw-filter-chip' + (activeFilter === 'done' ? ' is-on' : '') + '" data-action="sw-filter" data-sid="' + esc(sid) + '" data-filter="done">仅结论 ' + donePosts.length + '</button>' : '') +
        authorNames.slice(0, 5).map((name) => {
          const val = 'author:' + name;
          const col = workerColor(name);
          return '<button type="button" role="tab" aria-selected="' + (activeFilter === val) + '" class="sw-filter-chip' + (activeFilter === val ? ' is-on' : '') + '" data-action="sw-filter" data-sid="' + esc(sid) + '" data-filter="' + esc(val) + '">' +
            '<span class="sw-mini-dot" style="background:' + esc(col) + '"></span>' + esc(name) + '</button>';
        }).join('') +
        '</div>'
      : '';

    const postCountSub = totalPosts > posts.length
      ? ('最近 ' + posts.length + ' 条 / 共 ' + totalPosts + ' 条')
      : ('共 ' + totalPosts + ' 条');

    const sortBtnHtml = posts.length > 1
      ? '<button type="button" class="sw-sort-btn" data-action="sw-board-sort" data-sid="' + esc(sid) + '" data-sort="' + esc(sortOrder) + '" aria-label="切换留言排序">' + (sortOrder === 'asc' ? '时间正序' : '最新优先') + '</button>'
      : '';

    const boardListHtml = '<section class="sw-board-sec"><div class="sw-sec-head">' +
      '<h3 class="sw-sec-h">协作留言板</h3>' +
      '<span class="sw-sec-sub">' + esc(postCountSub) + '</span>' +
      '<span class="sw-sec-actions">' +
      sortBtnHtml +
      (hasFoldable ? '<button type="button" class="sw-toggle-all" data-action="sw-toggle-all" data-state="collapsed">全部展开</button>' : '') +
      '</span>' +
      '</div>' +
      filterChips +
      (visiblePosts.length
        ? '<ol class="sw-board-feed">' + visiblePosts.map((p) => {
          const fresh = isFreshPost(sid, p.seq);
          const col = workerColor(p.agent);
          const isBrief = p.agent === 'coordinator' && p.mentions && p.mentions.length > 0 && !p.isDone && p.text.length > 120;
          const mentionsHtml = (p.mentions || []).slice(0, 4).map((t) => '<span class="sw-mention" style="--sw-c:' + esc(workerColor(t)) + '">@' + esc(t) + '</span>').join('');
          const head = '<div class="sw-post-head">' +
            '<span class="sw-post-seq">#' + p.seq + '</span>' +
            '<span class="sw-post-author" style="--sw-c:' + esc(col) + '"><span class="sw-mini-dot" style="background:' + esc(col) + '"></span>' + esc(p.agent) + '</span>' +
            (mentionsHtml ? '<span class="sw-handoff-arrow" aria-hidden="true">→</span>' + mentionsHtml : '') +
            (isBrief ? '<span class="sw-tag is-brief">派发</span>' : '') +
            (p.isDone ? '<span class="sw-tag is-done">已完成</span>' : '') +
            (p.isStall ? '<span class="sw-tag is-stall">停滞</span>' : '') +
            (p.time ? '<span class="sw-post-time">' + esc(shortClock(p.time)) + '</span>' : '') +
            '</div>';
          const bodyRaw = String(p.text || '')
            .replace(/^(?:@[a-zA-Z0-9#_-]+\s+)+/, '')
            .replace(/^\[(?:done|stall)\]\s*/i, '')
            .trim() || String(p.text || '');
          const lines = countLines(bodyRaw);
          const shouldFold = isBrief || bodyRaw.length > 110 || lines > 2;
          const postCls = 'sw-post' + (isBrief ? ' is-brief' : '') + (p.isDone ? ' is-done' : '') + (p.isStall ? ' is-stall' : '') + (fresh ? ' is-new' : '');
          if (shouldFold) {
            const preview = cleanPreviewText(p.summary || bodyRaw).slice(0, 140) || '查看详情';
            const hint = lines > 2 ? lines + ' 行' : Math.round(bodyRaw.length) + ' 字';
            return '<li class="' + postCls + ' is-foldable" data-seq="' + p.seq + '" style="--sw-c:' + esc(col) + '">' + head +
              '<details class="sw-post-fold" data-step-key="sw-post-' + p.seq + '">' +
              '<summary class="sw-post-sum">' +
              '<span class="sw-post-preview">' + esc(preview) + '</span>' +
              '<span class="sw-post-expand">' +
              '<span class="sw-post-expand-open">展开 · ' + esc(hint) + '</span>' +
              '<span class="sw-post-expand-close">收起</span>' +
              (MH.icon ? MH.icon('chevron-right', 'sw-fold-chev') : '') +
              '</span></summary>' +
              renderBoardBodyHtml(isBrief ? p.text : bodyRaw) +
              '</details></li>';
          }
          return '<li class="' + postCls + '" data-seq="' + p.seq + '" style="--sw-c:' + esc(col) + '">' + head + renderBoardBodyHtml(bodyRaw) + '</li>';
        }).join('') + '</ol>' +
        (remainPosts > 0
          ? '<button type="button" class="sw-board-more" data-action="sw-board-more" data-sid="' + esc(sid) + '">' +
            (MH.icon ? MH.icon('chevron-down', 'ic-xs') : '') +
            '<span>' + esc(sortOrder === 'asc' ? ('加载更多 ' + remainPosts + ' 条留言') : ('加载更早的 ' + remainPosts + ' 条留言')) + '</span></button>'
          : '')
        : '<div class="pl-idle">' + (posts.length ? '当前筛选下没有留言。' : '蜂群成员尚未在留言板发言。') + '</div>') +
      '</section>';

    return '<div class="sw-board-wrap">' + heroHtml + membersHtml + threadsHtml + boardListHtml + '</div>';
  }

  if (MH.actions) {
    MH.actions['sw-inline-toggle'] = (el) => {
      const card = el && el.closest && el.closest('[data-swarm-card]');
      const key = (el && el.dataset && el.dataset.swCardKey) || (card && card.dataset && card.dataset.swCardKey);
      if (!key) return;
      const nextExpanded = !expandedInlineCards.has(key);
      if (nextExpanded) expandedInlineCards.add(key);
      else expandedInlineCards.delete(key);
      if (card) {
        card.classList.toggle('is-expanded', nextExpanded);
        card.classList.toggle('is-collapsed', !nextExpanded);
        const body = card.querySelector('.sw-inline-body');
        if (body) body.hidden = !nextExpanded;
        const btns = card.querySelectorAll('button[data-action="sw-inline-toggle"]');
        btns.forEach((btn) => {
          btn.setAttribute('aria-expanded', String(nextExpanded));
          const lbl = btn.querySelector('.sw-inline-toggle-lbl');
          if (lbl) lbl.textContent = nextExpanded ? '收起' : '展开';
          btn.setAttribute('aria-label', nextExpanded ? '收起蜂群成员详情' : '展开蜂群成员详情');
        });
      }
    };
    MH.actions['sw-filter'] = (el) => {
      const sid = el && el.dataset && el.dataset.sid;
      const filter = (el && el.dataset && el.dataset.filter) || 'all';
      if (!sid) return;
      const ui = getBoardUi(sid);
      const prevFilter = ui.filter || 'all';
      const bar = el && el.closest && el.closest('.sw-filter-bar');
      let dir = 0;
      if (bar) {
        const chips = Array.from(bar.querySelectorAll('.sw-filter-chip'));
        const pi = chips.findIndex((c) => c.dataset.filter === prevFilter);
        const ni = chips.findIndex((c) => c.dataset.filter === filter);
        if (pi >= 0 && ni >= 0 && pi !== ni) dir = ni > pi ? 1 : -1;
        if (MH.motion && typeof MH.motion.captureGlide === 'function') MH.motion.captureGlide(bar);
      }
      ui.filter = filter;
      ui.limit = 12;
      const rec = store.get(sid);
      if (rec) rec.stamp++;
      if (MH.emit) MH.emit('swarm', { sid, data: get(sid) });
      if (typeof document !== 'undefined' && MH.motion) {
        const nextBar = document.querySelector('.sw-filter-bar[data-glide-key="sw-filter"]');
        if (nextBar && typeof MH.motion.syncGliders === 'function') MH.motion.syncGliders(nextBar);
        const feed = document.querySelector('.sw-board-feed');
        if (feed && typeof MH.motion.swapPane === 'function') MH.motion.swapPane(feed, dir);
      }
    };
    MH.actions['sw-board-sort'] = (el) => {
      const sid = el && el.dataset && el.dataset.sid;
      if (!sid) return;
      const ui = getBoardUi(sid);
      ui.sort = ui.sort === 'asc' ? 'desc' : 'asc';
      ui.limit = 12;
      const rec = store.get(sid);
      if (rec) rec.stamp++;
      if (MH.emit) MH.emit('swarm', { sid, data: get(sid) });
      if (typeof document !== 'undefined' && MH.motion && typeof MH.motion.swapPane === 'function') {
        const feed = document.querySelector('.sw-board-feed');
        if (feed) MH.motion.swapPane(feed, ui.sort === 'asc' ? 1 : -1);
      }
    };
    MH.actions['sw-board-more'] = (el) => {
      const sid = el && el.dataset && el.dataset.sid;
      if (!sid) return;
      const ui = getBoardUi(sid);
      ui.limit = (Number(ui.limit) || 12) + 24;
      const rec = store.get(sid);
      if (rec) rec.stamp++;
      if (MH.emit) MH.emit('swarm', { sid, data: get(sid) });
    };
    MH.actions['sw-toggle-done-members'] = (el) => {
      const sid = el && el.dataset && el.dataset.sid;
      if (!sid) return;
      const ui = getBoardUi(sid);
      const wasOpen = Boolean(ui.showDoneMembers);
      const commit = (nextOpen) => {
        ui.showDoneMembers = nextOpen;
        const rec = store.get(sid);
        if (rec) rec.stamp++;
        if (MH.emit) MH.emit('swarm', { sid, data: get(sid) });
      };
      if (wasOpen) {
        const wrap = typeof document !== 'undefined' && document.querySelector('.sw-fold-members-wrap[data-sw-fold-members="' + CSS.escape(sid) + '"]');
        if (wrap && MH.motion && typeof MH.motion.toggleSlide === 'function') {
          if (el) { el.classList.remove('is-open'); el.setAttribute('aria-expanded', 'false'); }
          MH.motion.toggleSlide(wrap, true, { duration: 195, onDone: () => commit(false) });
          return;
        }
        commit(false);
        return;
      }
      commit(true);
      if (typeof document !== 'undefined' && MH.motion) {
        const wrap = document.querySelector('.sw-fold-members-wrap[data-sw-fold-members="' + CSS.escape(sid) + '"]');
        if (wrap && typeof MH.motion.toggleSlide === 'function') MH.motion.toggleSlide(wrap, false, { duration: 245 });
        const btnIc = document.querySelector('.sw-fold-members-btn[data-sid="' + CSS.escape(sid) + '"] .sw-fold-members-chev');
        if (btnIc && typeof MH.motion.turn === 'function') MH.motion.turn(btnIc, 0, 180);
      }
    };
    MH.actions['sw-open-worker'] = (el) => {
      if (MH.actions['pn-native-agent']) MH.actions['pn-native-agent'](el);
    };
    MH.actions['sw-back'] = () => {
      if (MH.actions['pn-tab']) MH.actions['pn-tab']({ dataset: { tab: 'agents', doc: 'v:agents' } });
    };
    MH.actions['sw-toggle-all'] = (el) => {
      const sec = el && el.closest && el.closest('.sw-board-sec');
      if (!sec) return;
      const folds = Array.from(sec.querySelectorAll('details.sw-post-fold'));
      if (!folds.length) return;
      const expand = folds.some((d) => !d.open);
      folds.forEach((d) => { d.open = expand; });
      el.dataset.state = expand ? 'expanded' : 'collapsed';
      el.textContent = expand ? '全部收起' : '全部展开';
    };
  }

  if (MH.on) {
    MH.on('route', () => {
      const cur = activeTaskId();
      for (const sid of store.keys()) {
        if (sid !== cur) stopPoll(sid);
      }
      const s = cur && M && M.session ? M.session(cur) : null;
      if (s) watch(s);
    });
    let deferredSwarmCheck = false;
    const checkActiveSwarm = () => {
      deferredSwarmCheck = false;
      const cur = activeTaskId();
      const s = cur && M && M.session ? M.session(cur) : null;
      if (s && hasSwarmHint(s)) ensure(cur);
    };
    MH.on('session', (s) => {
      if (!s || !s.id || activeTaskId() !== s.id) return;
      if (typeof MH.typingActive === 'function' && MH.typingActive() && typeof MH.afterTyping === 'function') {
        if (!deferredSwarmCheck) { deferredSwarmCheck = true; MH.afterTyping(checkActiveSwarm); }
        return;
      }
      if (hasSwarmHint(s)) ensure(s.id);
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      const cur = activeTaskId();
      if (!cur) return;
      if (document.hidden) { stopPoll(cur); return; }
      const s = M && M.session ? M.session(cur) : null;
      if (s && hasSwarmHint(s)) ensure(cur);
    });
  }

  MH.swarm = {
    hasSwarmHint,
    messageHasSwarmSignal,
    ensure,
    refresh,
    watch,
    get,
    sig,
    summarize,
    isInlineExpanded: (key) => expandedInlineCards.has(String(key || '')),
    hubSvg,
    workerGlyphHtml,
    workerColor,
    stateLabel,
    stateRank,
    mergedNativeAgents,
    findNativeAgent,
    inlineCardHtml,
    boardHtml,
    formatBoardText,
  };
})();
