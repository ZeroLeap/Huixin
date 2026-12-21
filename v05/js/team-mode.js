/* 彗心 v05 · 团队模式的整页部件（只在团队工作区出现；个人对话里一律不渲染）：
   1. 在场条：输入舱上方一行，谁在等你、谁在忙、几位在忙；首页和团队对话页都有。
   2. 成员条：舞台右侧 52px，每位成员一个头像（动作表达状态），点开成员速览。
   3. 成员速览：340px 面板，正在做什么、最近的输出、权限与工作文件夹、工作说明；私聊、接手当前对话、编辑档案。
   数据全部来自 MH.model 与 MH.spaces，不额外请求后端；成员「屏幕」等后端没有的数据不伪造。 */
(function () {
  const MH = window.MH;
  const M = MH.model;
  const esc = MH.esc;
  const A = MH.actions;
  const SP = () => MH.spaces;

  const STRIP_ROUTES = ['home', 'task'];
  let strip = null, peek = null, peekId = null, activeChoice = null, pendingChoice = null, queued = false;

  const space = () => (SP() && SP().current()) || null;
  function routeKeyOf(r) {
    const cur = r || (MH.state && MH.state.route) || null;
    if (!cur || !cur.name) return '';
    return cur.name + ':' + ((cur.params && cur.params.id) || '');
  }
  function consumePendingChoice(sessionId, spaceId) {
    if (!pendingChoice) return null;
    if (pendingChoice.sessionId === sessionId && (!spaceId || pendingChoice.spaceId === spaceId)) {
      const id = pendingChoice.id;
      pendingChoice = null;
      return id;
    }
    return null;
  }
  function currentActiveTarget(sp, sessionId) {
    if (!sp) return { memberId: null, groupAll: false };
    const rKey = routeKeyOf();
    const matchChoice = activeChoice
      && (!activeChoice.routeKey || activeChoice.routeKey === rKey)
      && (!activeChoice.spaceId || activeChoice.spaceId === sp.id)
      && (!sessionId || !activeChoice.sessionId || activeChoice.sessionId === sessionId);
    if (matchChoice) {
      if (activeChoice.groupAll && sp.mode === 'free' && (sp.members || []).length >= 2) {
        return { memberId: null, groupAll: true };
      }
      if (activeChoice.memberId && SP().member(sp, activeChoice.memberId)) {
        return { memberId: activeChoice.memberId, groupAll: false };
      }
      if (!activeChoice.groupAll && activeChoice.memberId === null) {
        return { memberId: null, groupAll: false };
      }
    }
    if (sessionId) {
      const s = M.session(sessionId);
      if (sp.mode === 'free' && (sp.members || []).length >= 2) {
        if (s && s.memberId && s.groupTargetMode !== 'all' && SP().member(sp, s.memberId)) {
          return { memberId: s.memberId, groupAll: false };
        }
        return { memberId: null, groupAll: true };
      }
      if (s && s.memberId && SP().member(sp, s.memberId)) return { memberId: s.memberId, groupAll: false };
    } else if (sp.mode === 'free' && (sp.members || []).length >= 2) {
      const saved = MH.state && MH.state.compose && MH.state.compose.spaces && MH.state.compose.spaces[sp.id];
      if (saved && saved.groupAll === false && saved.member && SP().member(sp, saved.member)) {
        return { memberId: saved.member, groupAll: false };
      }
      return { memberId: null, groupAll: true };
    }
    const saved = MH.state && MH.state.compose && MH.state.compose.spaces && MH.state.compose.spaces[sp.id];
    if (saved && saved.member && SP().member(sp, saved.member)) return { memberId: saved.member, groupAll: false };
    return { memberId: (sp.leadMemberId || (sp.members && sp.members[0] && sp.members[0].id)) || null, groupAll: false };
  }
  function currentActiveMember(sp, sessionId) {
    const t = currentActiveTarget(sp, sessionId);
    return t.groupAll ? null : t.memberId;
  }
  const firstLine = (s) => String(s || '').replace(/```[\s\S]*?```/g, ' ').replace(/[#>*_`~|]/g, ' ').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  function stateOf(sp, m, cache) {
    if (cache && m && m.id && cache.has(m.id)) return cache.get(m.id);
    const st = SP().memberState(sp, m);
    if (cache && m && m.id) cache.set(m.id, st);
    return st;
  }
  function compactTaskTitle(raw, maxLen) {
    const clean = String(raw || '').replace(/\s+/g, ' ').trim();
    let t = clean;
    let prev;
    do {
      prev = t;
      t = t.replace(/^[/／](?:native:)?[a-zA-Z0-9_\-\u4e00-\u9fff:.]+(?:\s+|$)/, '')
        .replace(/^[@＠](?:全体成员|全体|[^\s@＠/／]+)(?:\s+|$)/, '')
        .trim();
    } while (t && t !== prev);
    t = t || clean || '新对话';
    if (maxLen && t.length > maxLen) return t.slice(0, maxLen) + '…';
    return t;
  }
  function doingText(st) {
    if (st.key === 'idle') return '空闲';
    return st.word + ' · ' + ((st.session && st.session.title) || '新对话');
  }

  /* ---------- 在场条 ---------- */
  function presenceData(sp, sessionId, stateCache) {
    const mems = sp.members || [];
    if (!mems.length) return { html: '', facesHtml: '', textHtml: '', countHtml: '', busy: false };
    const session = sessionId ? M.session(sessionId) : null;
    const gc = session && session.groupChat && session.groupChat.status === 'active' ? session.groupChat : null;
    const gcPending = gc && Array.isArray(gc.pending) ? gc.pending.filter((p) => p && SP().member(sp, p.memberId)) : [];
    const states = mems.map((m) => ({ m, st: stateOf(sp, m, stateCache) }));
    const busy = states.filter((x) => x.st.key === 'work' || x.st.key === 'wait');
    const target = currentActiveTarget(sp, sessionId);
    const curId = target.groupAll ? null : target.memberId;
    const isFreeMulti = sp.mode === 'free' && mems.length >= 2;
    const showNames = mems.length <= 4;
    // 先说等你的，再说在忙的；对话页里把这个对话的成员排在最前
    const order = busy.slice().sort((a, b) => (b.st.key === 'wait') - (a.st.key === 'wait') ||
      ((b.st.session && b.st.session.id === sessionId) - (a.st.session && a.st.session.id === sessionId)));
    const titleCap = order.length > 1 ? 14 : 22;
    const words = order.slice(0, 2).map((x) => {
      const sameThread = Boolean(session && sessionId && x.st.session && (x.st.session.id === sessionId || x.st.session.parentSessionId === sessionId));
      const liveInfo = sameThread && typeof MH.teamMemberLiveInfo === 'function' ? MH.teamMemberLiveInfo(session, x.m) : null;
      const fullTitle = (x.st.session && x.st.session.title) || '新对话';
      const statusText = sameThread && liveInfo && (liveInfo.state === 'work' || liveInfo.state === 'wait')
        ? liveInfo.label
        : (x.st.key === 'wait' ? '等你处理' : '正在做「' + compactTaskTitle(fullTitle, titleCap) + '」');
      const action = sameThread ? 'ws-jump-member' : 'ws-peek';
      const tip = sameThread
        ? '点击定位查看 ' + x.m.name + ' 的实时进展'
        : '点击查看 ' + x.m.name + ' 的状态速览 · ' + fullTitle;
      const toneCls = x.st.key === 'wait' ? 'is-wait' : 'is-run';
      return '<button class="wsp-who ' + toneCls + '" type="button" data-action="' + action + '" data-id="' + esc(x.m.id) + '" title="' + esc(tip) + '">' +
        '<b>' + esc(x.m.name) + '</b><span class="' + toneCls + '">' + esc(statusText) + '</span></button>';
    }).join('<span class="wsp-dot">·</span>');
    const faces = states.map((x) => {
      const on = !target.groupAll && x.m.id === curId;
      const stateCls = x.st.key === 'work' ? ' is-running' : x.st.key === 'wait' ? ' is-waiting' : '';
      const tip = (on ? '当前发给 ' : '点击切换发给 ') + x.m.name + (x.m.role ? '（' + x.m.role + '）' : '') + ' · ' + doingText(x.st);
      return '<button class="wsp-face' + (on ? ' is-active' : '') + (showNames ? ' has-name' : '') + stateCls + '" type="button" data-action="ws-switch-member" data-id="' + esc(x.m.id) + '" aria-pressed="' + on + '"' +
        ' data-tip="' + esc(tip) + '"' +
        ' aria-label="' + esc('切换交给 ' + x.m.name + '，' + doingText(x.st)) + '">' + SP().avatar(x.m, showNames ? 20 : 22, x.st.key) +
        (showNames ? '<span class="wsp-face-name">' + esc(x.m.name) + '</span>' : '') + '</button>';
    }).join('') + (isFreeMulti
      ? '<span class="wsp-face-sep" aria-hidden="true"></span>' +
        '<button class="wsp-face wsp-face-all' + (target.groupAll ? ' is-active' : '') + '" type="button" data-action="ws-switch-member" data-id="__all__" aria-pressed="' + target.groupAll + '"' +
        ' data-tip="切换为全体协同：所有成员都会同时收到消息并可自由接力" aria-label="切换为全体成员协同">' +
        MH.icon('users', 'ic-xs') + '<span class="wsp-face-name">全体</span></button>'
      : '');
    const isBusy = busy.length > 0 || gcPending.length > 0;
    const idle = !busy.length;
    const curMem = curId ? SP().member(sp, curId) : null;
    const nextHint = gcPending.length
      ? '<span class="wsp-dot">·</span><span class="wsp-more">接下来：' + esc(gcPending.map((p) => p.name || (SP().member(sp, p.memberId) || {}).name || '成员').join('、')) + '</span>'
      : '';
    const idleText = isFreeMulti && target.groupAll
      ? '全体协同'
      : curMem
        ? '发给 ' + curMem.name
        : '点击头像选择成员';
    const idleTip = isFreeMulti && target.groupAll
      ? '所有成员都会收到消息，点击头像可切换单聊'
      : curMem
        ? (isFreeMulti ? '当前单聊发给 ' + curMem.name + '，点击头像切换或选全体' : '点击头像切换目标成员')
        : '点击头像切换目标成员';
    const textHtml = idle
      ? (gcPending.length ? '<span class="wsp-idle">群聊接力中</span>' + nextHint : '<span class="wsp-idle" data-tip="' + esc(idleTip) + '">' + esc(idleText) + '</span>')
      : words + (order.length > 2 ? '<span class="wsp-dot">·</span><span class="wsp-more">另有 ' + (order.length - 2) + ' 位</span>' : '') + nextHint;
    const countText = isBusy ? (busy.length + '/' + mems.length + ' 在忙') : '空闲';
    const countTip = isBusy ? '' : ('共 ' + mems.length + ' 位成员，当前空闲');
    const countHtml = isBusy
      ? '<span class="wsp-count is-busy">' + countText + '</span>'
      : '<span class="wsp-count is-idle" data-tip="' + esc(countTip) + '">' + countText + '</span>';
    return {
      busy: isBusy,
      facesHtml: faces,
      textHtml,
      countHtml,
      countText,
      countTip,
      html: '<span class="wsp-faces" role="group" aria-label="快捷切换成员">' + faces + '</span>' +
        '<span class="wsp-text">' + textHtml + '</span>' +
        countHtml
    };
  }
  function presenceHtml(sp, sessionId) { return presenceData(sp, sessionId).html; }
  function revealRecipient(faces) {
    const active = faces?.querySelector('.wsp-face.is-active');
    if (!active) return;
    // 只滚动头像行，切换收件人时不改变整页或输入框的纵向位置。
    const bounds = faces.getBoundingClientRect(), target = active.getBoundingClientRect();
    if (target.left < bounds.left) faces.scrollLeft += Math.floor(target.left - bounds.left);
    else if (target.right > bounds.right) faces.scrollLeft += Math.ceil(target.right - bounds.right);
  }
  const presenceResize = typeof ResizeObserver === 'function' && new ResizeObserver((entries, observer) => {
    for (const { target } of entries) {
      if (!target.isConnected) observer.unobserve(target);
      else revealRecipient(target.querySelector('.wsp-faces'));
    }
  });
  function paintPresence(bar, data) {
    bar.classList.toggle('is-docked', !!data.html);
    bar.classList.toggle('is-busy', data.busy);
    bar.classList.toggle('is-idle', !!data.html && !data.busy);
    bar.hidden = !data.html;
    // 与成员条一样缓存模板，避免浏览器规范化 HTML 后每次刷新都替换按钮。
    if (bar._h === data.html) return;
    if (bar._h === undefined && presenceResize) presenceResize.observe(bar);
    // 流式进展文本变化但头像栏未变时，原位只更新 .wsp-text 与 .wsp-count，
    // 不销毁重建 .wsp-faces 头像按钮，也不触发 revealRecipient 同步布局读取。
    if (data.html && bar._facesHtml !== undefined && bar._facesHtml === data.facesHtml) {
      const textEl = bar.querySelector(':scope > .wsp-text');
      const countEl = bar.querySelector(':scope > .wsp-count');
      if (textEl && countEl) {
        if (bar._textHtml !== data.textHtml) {
          textEl.innerHTML = data.textHtml;
          bar._textHtml = data.textHtml;
        }
        if (bar._countHtml !== data.countHtml) {
          countEl.className = 'wsp-count ' + (data.busy ? 'is-busy' : 'is-idle');
          if (data.countTip) countEl.setAttribute('data-tip', data.countTip);
          else countEl.removeAttribute('data-tip');
          countEl.textContent = data.countText;
          bar._countHtml = data.countHtml;
        }
        bar._h = data.html;
        return;
      }
    }
    const previous = bar.querySelector('.wsp-faces');
    const previousId = previous?.querySelector('.wsp-face.is-active')?.dataset.id;
    const left = previous?.scrollLeft || 0;
    bar.innerHTML = data.html;
    bar._h = data.html;
    bar._facesHtml = data.facesHtml;
    bar._textHtml = data.textHtml;
    bar._countHtml = data.countHtml;
    const faces = bar.querySelector('.wsp-faces');
    if (!faces) return;
    if (left) faces.scrollLeft = left;
    if (faces.querySelector('.wsp-face.is-active')?.dataset.id !== previousId) revealRecipient(faces);
  }
  function syncPresence(stateCache) {
    const sp = space();
    const route = MH.state.route;
    // 首页：视图自己放好了占位
    document.querySelectorAll('[data-presence]').forEach((el) => {
      const data = sp ? presenceData(sp, route.name === 'task' ? route.params.id : null, stateCache) : { html: '', facesHtml: '', textHtml: '', countHtml: '', busy: false };
      paintPresence(el, data);
    });
    // 团队对话页：插在输入舱上方
    if (route.name !== 'task') return;
    const s = M.session(route.params.id);
    const col = document.querySelector('#view .th-foot .th-col');
    if (!col) return;
    let bar = col.querySelector(':scope > .ws-presence');
    const own = sp && s && SP().sessionSpaceId(s) === sp.id;
    if (!own) { if (bar) bar.remove(); return; }
    if (!bar) { bar = document.createElement('div'); bar.className = 'ws-presence is-thread is-docked'; col.insertBefore(bar, col.querySelector('.th-composer')); }
    paintPresence(bar, presenceData(sp, s.id, stateCache));
  }

  /* ---------- 成员条 ---------- */
  function stripData(sp, stateCache) {
    const route = MH.state.route;
    const cur = route.name === 'task' ? M.session(route.params.id) : null;
    const mems = sp.members || [];
    const states = mems.map((m) => ({ m, st: stateOf(sp, m, stateCache) }));
    let workCount = 0, waitCount = 0;
    for (let i = 0; i < states.length; i++) {
      if (states[i].st.key === 'work') workCount++;
      else if (states[i].st.key === 'wait') waitCount++;
    }
    const busy = workCount + waitCount;
    const curTarget = cur ? currentActiveTarget(sp, cur.id) : null;
    const headTone = workCount > 0 ? ' is-busy' : waitCount > 0 ? ' is-busy is-wait-only' : ' is-idle';
    const headHtml = busy
      ? '<div class="wss-head' + headTone + '" aria-hidden="true"><span class="wss-n">' + busy + '/' + mems.length + '</span><span class="wss-l">在忙</span></div>'
      : '<div class="wss-head is-idle" aria-hidden="true" title="' + esc('共 ' + mems.length + ' 位成员，当前空闲') + '"><span class="wss-n">' + mems.length + '</span><span class="wss-l">空闲</span></div>';
    return {
      busy: busy > 0,
      html: headHtml +
        '<div class="wss-list">' + states.map(({ m, st }) => {
          const here = !!(cur && curTarget && !curTarget.groupAll && curTarget.memberId === m.id);
          const on = peekId === m.id;
          const stateCls = st.key === 'work' ? ' is-running' : st.key === 'wait' ? ' is-waiting' : '';
          return '<button class="wss-mem' + (on ? ' is-on' : '') + (here ? ' is-here' : '') + stateCls + '" type="button" data-action="ws-peek" data-id="' + esc(m.id) + '" aria-expanded="' + on + '" aria-controls="ws-peek"' +
            ' data-tip="' + esc(m.name + (m.role ? ' · ' + m.role : '') + '\n' + doingText(st)) + '" data-tip-side="left" aria-label="' + esc(m.name + '，' + doingText(st) + '，查看速览') + '">' +
            SP().avatar(m, 30, st.key) + (m.id === sp.leadMemberId && sp.mode === 'lead' ? '<span class="wss-lead" aria-hidden="true">' + MH.icon('flag') + '</span>' : '') + '</button>';
        }).join('') + '</div>' +
        '<button class="wss-add" type="button" data-action="space-add-member" data-id="' + esc(sp.id) + '" data-tip="添加 / 管理成员" data-tip-side="left" aria-label="添加成员">' + MH.icon('user-plus') + '</button>'
    };
  }
  function stripHtml(sp) { return stripData(sp).html; }
  function ensureStrip() {
    if (strip && strip.isConnected) return strip;
    const body = document.querySelector('.app > .body') || document.querySelector('.body');
    if (!body) return null;
    strip = document.createElement('aside');
    strip.className = 'ws-strip'; strip.id = 'ws-strip'; strip.setAttribute('aria-label', '团队成员');
    body.appendChild(strip);
    return strip;
  }
  function syncStrip(stateCache) {
    const sp = space();
    const show = !!sp && STRIP_ROUTES.includes(MH.state.route.name) && !MH.embed;
    const el = show ? ensureStrip() : strip;
    if (!el) return;
    const wasShown = document.documentElement.hasAttribute('data-ws-strip');
    el.hidden = !show;
    document.documentElement.toggleAttribute('data-ws-strip', show);
    if (wasShown !== show) MH.emit('ws-strip', show);
    if (!show) { closePeek(); return; }
    const data = stripData(sp, stateCache);
    if (el._h !== data.html) { el.innerHTML = data.html; el._h = data.html; }
    el.classList.toggle('is-busy', data.busy);
    el.classList.toggle('is-idle', !data.busy);
    if (peek && peekId) {
      if (!SP().member(sp, peekId)) closePeek();
      else paintPeek();
    }
  }

  /* ---------- 成员速览 ---------- */
  function peekHtml(sp, m) {
    const st = stateOf(sp, m);
    const s = st.session;
    const last = s ? M.lastAgent(s) : null;
    const said = last ? firstLine(last.text || last.content || '') : '';
    const mine = M.sessions.filter((x) => x.spaceId === sp.id && x.memberId === m.id && !x.archived)
      .sort((a, b) => String(M.activityAt(b)).localeCompare(String(M.activityAt(a)))).slice(0, 4);
    const folders = sp.folders || [];
    const pill = st.key === 'wait' ? '<span class="wsk-pill is-wait">等你处理</span>' : st.key === 'work' ? '<span class="wsk-pill is-run">工作中</span>' : st.key === 'done' ? '<span class="wsk-pill is-ok">有新结果</span>' : '<span class="wsk-pill">空闲</span>';
    const sec = (title, inner) => '<section class="wsk-sec"><h3 class="wsk-h">' + esc(title) + '</h3>' + inner + '</section>';
    const now = s && st.key !== 'idle'
      ? '<a class="wsk-now" href="#/task/' + esc(s.id) + '"><b>' + esc(s.title || '新对话') + '</b>' + (said ? '<span>' + esc(said) + '</span>' : '<span class="t-3">还没有输出</span>') +
        '<span class="wsk-when">' + esc(MH.ago(M.activityAt(s))) + '</span></a>'
      : '<p class="wsk-empty">现在没有在做的事' + (s ? '，上次是「' + esc(s.title || '新对话') + '」' : '') + '</p>';
    const recent = mine.length ? '<div class="wsk-list">' + mine.map((x) => { const k = M.sessionStatus(x); return '<a class="wsk-row" href="#/task/' + esc(x.id) + '"><span class="wsk-row-t">' + esc(x.title || '新对话') + '</span><span class="wsk-row-s">' + esc(k.label || '') + ' · ' + esc(MH.ago(M.activityAt(x))) + '</span></a>'; }).join('') + '</div>'
      : '<p class="wsk-empty">还没有和 ' + esc(m.name) + ' 的对话</p>';
    const perm = '<dl class="wsk-kv"><dt>执行权限</dt><dd>' + esc(MH.modeLabel(m.executionMode || 'project')) + '</dd>' +
      '<dt>工作文件夹</dt><dd>' + (folders.length ? folders.map((f) => '<span class="wsk-mono" title="' + esc(f) + '">' + esc(SP().folderLabel(f)) + '</span>').join('') : '未设置') + '</dd>' +
      '<dt>模型</dt><dd>' + MH.tile(m.engine, 14) + esc(MH.engineName(m.engine) + ' · ' + (SP().modelLabel(m) || '默认模型')) + (m.effort ? ' · ' + esc(MH.effortLabel ? MH.effortLabel(m.effort) : m.effort) : '') + '</dd></dl>' +
      (SP().isEnforced('folders') ? '' : '<p class="wsk-note">工作文件夹目前只在界面上限制</p>');
    return '<header class="wsk-head">' + SP().avatar(m, 40, st.key) +
      '<div class="wsk-id"><b>' + esc(m.name) + '</b><span>' + esc([m.id === sp.leadMemberId && sp.mode === 'lead' ? '统筹' : '', m.role].filter(Boolean).join(' · ') || '成员') + '</span></div>' + pill +
      '<button class="icon-btn icon-btn-sm" type="button" data-action="ws-peek-close" aria-label="关闭速览" data-tip="关闭" data-kbd="Esc">' + MH.icon('x') + '</button></header>' +
      '<div class="wsk-body">' +
      sec('正在做', now) +
      (s && st.key !== 'idle' ? '<div class="wsk-acts"><a class="btn btn-tint btn-sm" href="#/task/' + esc(s.id) + '">' + MH.icon('arrow-right', 'ic-sm') + (st.key === 'wait' ? '去处理' : '接手这个对话') + '</a></div>' : '') +
      sec('最近对话', recent) +
      sec('权限与模型', perm) +
      sec('工作说明', m.brief ? '<p class="wsk-brief">' + esc(m.brief) + '</p>' : '<p class="wsk-empty">没有写工作说明</p>') +
      '</div>' +
      '<footer class="wsk-foot">' +
      (MH.state && MH.state.route && MH.state.route.name === 'task'
        ? '<button class="btn btn-primary btn-sm" type="button" data-action="ws-switch-member" data-id="' + esc(m.id) + '">发给 ' + esc(m.name) + '</button>'
        : '') +
      '<button class="btn ' + (MH.state && MH.state.route && MH.state.route.name === 'task' ? 'btn-plain' : 'btn-primary') + ' btn-sm" type="button" data-action="ws-peek-dm" data-id="' + esc(m.id) + '">' + MH.icon('compose', 'ic-sm') + '新开私聊</button>' +
      '<button class="btn btn-plain btn-sm" type="button" data-action="space-add-member" data-id="' + esc(sp.id) + '" data-member="' + esc(m.id) + '">编辑档案</button></footer>';
  }
  function paintPeek() {
    const sp = space(); const m = sp && SP().member(sp, peekId);
    if (!peek || !m) return;
    const html = peekHtml(sp, m);
    if (peek._h === html) return;
    const body = peek.querySelector('.wsk-body'); const top = body ? body.scrollTop : 0;
    peek.innerHTML = html; peek._h = html;
    const nb = peek.querySelector('.wsk-body'); if (nb) nb.scrollTop = top;
  }
  function openPeek(id) {
    const sp = space(); if (!sp || !SP().member(sp, id)) return;
    if (peekId === id && peek) { closePeek(true); return; }
    peekId = id;
    if (!peek) {
      peek = document.createElement('section');
      peek.className = 'ws-peek'; peek.id = 'ws-peek'; peek.setAttribute('role', 'dialog'); peek.setAttribute('aria-label', '成员速览');
      const body = document.querySelector('.app > .body') || document.body;
      body.appendChild(peek);
      requestAnimationFrame(() => { if (peek) peek.classList.add('is-in'); });
      document.addEventListener('keydown', peekKey, true);
      document.addEventListener('pointerdown', peekOutside, true);
    }
    peek._h = '';
    paintPeek();
    syncStrip();
    const f = peek.querySelector('.wsk-foot .btn'); if (f) f.focus({ preventScroll: true });
  }
  function closePeek(focus) {
    if (!peek) { peekId = null; return; }
    const el = peek, id = peekId; peek = null; peekId = null;
    document.removeEventListener('keydown', peekKey, true);
    document.removeEventListener('pointerdown', peekOutside, true);
    el.classList.remove('is-in'); el.classList.add('is-out');
    setTimeout(() => el.remove(), MH.motion && MH.motion.reduced() ? 0 : 180);
    if (strip && !strip.hidden) { strip._h = ''; syncStrip(); }
    if (focus && strip) { const b = strip.querySelector('[data-id="' + CSS.escape(id || '') + '"]'); if (b) b.focus({ preventScroll: true }); }
  }
  function peekKey(e) { if (e.key === 'Escape' && peek && !MH.menu.isOpen() && !document.querySelector('.modal-back, .modal')) { e.preventDefault(); e.stopPropagation(); closePeek(true); } }
  function peekOutside(e) {
    if (!peek || peek.contains(e.target)) return;
    if (e.target.closest && e.target.closest('.ws-strip, .ws-presence, .menu, .modal, .modal-back, .toast')) return;
    closePeek();
  }

  A['ws-peek'] = (el) => openPeek(el.dataset.id);
  A['ws-jump-member'] = (el) => {
    const id = el && el.dataset && el.dataset.id;
    if (!id) return;
    if (MH.thread && typeof MH.thread.jumpToMember === 'function' && MH.thread.jumpToMember(id)) return;
    openPeek(id);
  };
  A['ws-switch-member'] = (el) => {
    const id = el && el.dataset && el.dataset.id;
    if (!id) return;
    const sp = space();
    const route = MH.state && MH.state.route;
    const sid = route && route.name === 'task' ? route.params.id : null;
    activeChoice = {
      routeKey: routeKeyOf(route),
      spaceId: sp ? sp.id : null,
      sessionId: sid,
      memberId: id === '__all__' ? null : id,
      groupAll: id === '__all__',
    };
    closePeek();
    let ack = false;
    const offAck = MH.on('compose:changed', () => { ack = true; });
    try { MH.emit('compose:member', id); } finally { offAck(); }
    if (!ack && sid && sp) {
      pendingChoice = { sessionId: sid, spaceId: sp.id, id };
    } else if (ack) {
      pendingChoice = null;
    }
    const m = id !== '__all__' && sp && SP() && typeof SP().member === 'function' ? SP().member(sp, id) : null;
    if (m && m.engine === 'antigravity' && M && typeof M.prewarmRuntime === 'function' && !M.noModelCalls) {
      const s = sid ? M.session(sid) : null;
      const cwd = (s && s.project) || sp.primaryFolder || (Array.isArray(sp.folders) && sp.folders[0]) || null;
      const mode = typeof M.normalizeExecutionMode === 'function' ? M.normalizeExecutionMode('antigravity', m.executionMode) : (m.executionMode || 'full');
      if (cwd && mode === 'full') M.prewarmRuntime({ engine: 'antigravity', ...(s && s.id ? { sessionId: s.id } : {}), cwd, executionMode: mode });
    }
    sync();
  };
  A['ws-peek-close'] = () => closePeek(true);
  A['ws-peek-dm'] = (el) => {
    const id = el.dataset.id;
    closePeek();
    A['new-task']();
    setTimeout(() => MH.emit('compose:member', id), 80);
  };

  let deferSync = false, queuedUrgent = false, syncThrottleTimer = 0, lastSyncAt = 0;
  function sync(urgent, fromStream) {
    if (urgent) queuedUrgent = true;
    if (!urgent && MH && typeof MH.typingActive === 'function' && MH.typingActive()) {
      const needsReveal = !!(space() && document.querySelector('[data-presence][hidden]'));
      if (needsReveal) {
        queuedUrgent = true;
      } else {
        if (!deferSync && typeof MH.afterTyping === 'function') {
          deferSync = true;
          MH.afterTyping(() => { deferSync = false; sync(true); });
        }
        return;
      }
    }
    if (queued) return;
    if (fromStream && !urgent && !queuedUrgent) {
      const elapsed = Date.now() - lastSyncAt;
      if (elapsed < 220) {
        if (!syncThrottleTimer) {
          syncThrottleTimer = setTimeout(() => { syncThrottleTimer = 0; sync(false, false); }, 220 - elapsed);
        }
        return;
      }
    }
    if (syncThrottleTimer) { clearTimeout(syncThrottleTimer); syncThrottleTimer = 0; }
    queued = true;
    requestAnimationFrame(() => {
      const isUrgent = queuedUrgent;
      queued = false;
      queuedUrgent = false;
      if (!isUrgent && MH && typeof MH.typingActive === 'function' && MH.typingActive()) {
        if (!deferSync && typeof MH.afterTyping === 'function') {
          deferSync = true;
          MH.afterTyping(() => { deferSync = false; sync(true); });
        }
        return;
      }
      lastSyncAt = Date.now();
      const stateCache = new Map();
      syncStrip(stateCache);
      syncPresence(stateCache);
    });
  }
  MH.on('compose:changed', (info) => {
    if (info && (Object.prototype.hasOwnProperty.call(info, 'memberId') || Object.prototype.hasOwnProperty.call(info, 'groupAll'))) {
      activeChoice = {
        routeKey: routeKeyOf(),
        spaceId: info.spaceId || (space() && space().id) || null,
        sessionId: info.sessionId || null,
        memberId: info.groupAll ? null : (info.memberId || null),
        groupAll: Boolean(info.groupAll),
      };
      pendingChoice = null;
      sync(true);
    }
  });
  MH.on('route', (r) => {
    const nextKey = routeKeyOf(r);
    if (activeChoice && activeChoice.routeKey !== nextKey) activeChoice = null;
    sync(true);
  });
  let teamHoverTimer = 0, teamHoverId = '';
  function prefetchTeamSpace(spaceId) {
    if (!spaceId || typeof M.hydrateSession !== 'function') return;
    if ((MH.state && MH.state.space || null) === spaceId) return;
    const eligible = (s) => s && s.spaceId === spaceId && !s.parentSessionId && !s.panelSideChatOf &&
      !s.archived && !M.isDraftSession(s);
    let target = null;
    for (const id of (MH.state && MH.state.recentChatIds) || []) {
      const s = M.session(id);
      if (eligible(s)) { target = s; break; }
    }
    if (!target) {
      let active = false, at = '';
      for (const s of M.sessions || []) {
        if (!eligible(s)) continue;
        const live = ['running', 'waiting', 'queued', 'stopping'].includes(M.sessionStatus(s).key);
        const time = M.activityAt(s);
        if (!target || (live !== active ? live : time > at)) {
          target = s; active = live; at = time;
        }
      }
    }
    if (target && (target._summary === true || target._staleBody === true)) {
      M.hydrateSession(target.id).catch(() => {});
    }
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('pointerover', (e) => {
      const btn = e.target && e.target.closest && e.target.closest('#sidebar [data-action="space-open"]');
      if (!btn || (e.relatedTarget && btn.contains(e.relatedTarget))) return;
      const id = btn.dataset && btn.dataset.id;
      if (!id || id === teamHoverId) return;
      clearTimeout(teamHoverTimer);
      teamHoverId = id;
      teamHoverTimer = setTimeout(() => { teamHoverTimer = 0; prefetchTeamSpace(id); }, 55);
    }, { passive: true });
    document.addEventListener('pointerdown', (e) => {
      const btn = e.target && e.target.closest && e.target.closest('#sidebar [data-action="space-open"]');
      if (btn && btn.dataset && btn.dataset.id) prefetchTeamSpace(btn.dataset.id);
    }, { passive: true });
  }
  MH.on('space:changed', () => { activeChoice = null; pendingChoice = null; teamHoverId = ''; sync(true); });
  ['spaces', 'sessions', 'tasks', 'seen', 'model:ready'].forEach((e) => MH.on(e, () => sync(false, false)));
  MH.on('session', () => sync(false, true));
  MH.teamMode = { sync, openPeek, closePeek, consumePendingChoice, compactTaskTitle };
})();
