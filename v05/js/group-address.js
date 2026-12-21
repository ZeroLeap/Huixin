/* Shared by the composer and the task dispatcher. No DOM or session state. */
(function () {
  'use strict';
  const ALL = '全体成员';
  const escapeName = s => s.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');

  function memberIndex(space, { reply = false } = {}) {
    const byName = new Map();
    for (const m of space.members) {
      const key = String(m.name || '').trim().toLowerCase();
      if (key) byName.set(key, byName.has(key) ? null : m);
    }
    // Public replies can use engine names even after a teammate is renamed.
    // Keep the composer's existing address boundaries for saved user drafts.
    function alias(engine, names) {
      const matches = space.members.filter(m => m.engine === engine);
      if (!matches.length) return;
      for (const name of names) {
        if (!byName.has(name)) byName.set(name, matches.length === 1 ? matches[0] : null);
      }
    }
    alias('antigravity', reply ? ['反重力', 'antigravity'] : ['反重力']);
    if (reply) alias('codex', ['gpt', 'codex']);
    return byName;
  }

  function memberMentionPattern(space, byName = memberIndex(space)) {
    const names = [ALL, ...byName.keys()].sort((a, b) => b.length - a.length).map(escapeName);
    // Keep email, paths and qualified names literal. Chinese does not require spaces.
    return new RegExp('(^|[\\s\\p{Script=Han},，。！？!?:：;；、（）「」【】])[@＠](' + names.join('|') +
      ')(?=$|[\\s\\p{Script=Han},，。！？!?：:;；、（）「」【】])', 'giu');
  }

  function mentions(space, text) {
    const byName = memberIndex(space), marks = [], pattern = memberMentionPattern(space, byName);
    let fence = '';
    for (const line of text.matchAll(/[^\n]+/g)) {
      const block = /^\s*(`{3,}|~{3,})/.exec(line[0])?.[1];
      if (fence) {
        if (block?.startsWith(fence) && line[0].trim() === block) fence = '';
        continue;
      }
      if (block) { fence = block; continue; }
      if (/^(?:\s*>| {4}|\t)/.test(line[0]) || !/[@＠]/.test(line[0])) continue;
      const visible = line[0].replace(/`+[^`]*(?:`+|$)/g, code => '_'.repeat(code.length));
      for (const match of visible.matchAll(pattern)) {
        const start = line.index + match.index + match[1].length;
        const name = match[2], all = name === ALL;
        const member = all ? null : byName.get(name.toLowerCase());
        marks.push({ start, end: start + 1 + name.length, all, member });
      }
    }
    return marks;
  }

  // "A @B task @C @D task" addresses the default member, B, then C and D
  // together. The wire format pins member IDs and both ends of each address.
  // Neither the client nor the server needs to transmit a second copy of the text.
  function plan(space, text, defaultMemberId) {
    if (!space?.members?.length || !/[@＠]/.test(text) || /^[/／]/.test(text.trimStart())) return null;
    const groups = [];
    for (const mark of mentions(space, text)) {
      const last = groups[groups.length - 1];
      const join = last && /^(?:\s*[,，、和与及]\s*|\s+)$/.test(text.slice(last.end, mark.start));
      // An inline @all should never silently expand a private selection.
      const leading = !last && /^\s*(?:请[ \t]*)?$/.test(text.slice(0, mark.start));
      if (mark.all && !(join ? last.leading : leading)) continue;
      if (!mark.all && !mark.member) return { error: '无法唯一确定 @ 的成员，请使用团队中的完整成员名' };
      const group = join ? last : { start: mark.start, leading, members: new Set() };
      if (!join) groups.push(group);
      group.end = mark.end;
      if (mark.all) { group.all = true; space.members.forEach(m => group.members.add(m)); }
      else group.members.add(mark.member);
    }
    if (!groups.length) return null;
    const first = groups[0];
    const rows = new Map();
    let count = 0;
    function assign(members, start, end, body) {
      count++;
      for (const m of members) {
        if (!rows.has(m.id)) rows.set(m.id, { member: m, at: [], parts: [] });
        const row = rows.get(m.id);
        row.at.push(start, end);
        row.parts.push(body);
      }
    }
    const before = text.slice(0, first.start);
    if (!first.leading) {
      const defaults = defaultMemberId ? space.members.filter(m => m.id === defaultMemberId) : [];
      if (!defaults.length) return { error: '请先选择一位团队成员接收 @ 前的内容，或在开头点名' };
      assign(defaults, 0, 0, before.trim());
    }
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const keep = i === 0 && first.leading ? before.trimStart() : '';
      const suffix = text.slice(g.end, groups[i + 1]?.start);
      const body = suffix.trim() ? (keep + suffix).trim() : '';
      if (/^[/／]swarm(?:\s|$)/.test(body)) return { error: '请单独选择 Antigravity 并从行首发送 /swarm' };
      if (!body && (count || i + 1 < groups.length)) return { error: '请在 @成员 后填写要发送的内容' };
      assign(g.members, g.start, g.end, body);
    }
    const ordered = Array.from(rows.values());
    return {
      members: ordered.map(r => r.member),
      addresses: ordered.map(r => ({ id: r.member.id, engine: r.member.engine, at: r.at })),
      memberTexts: new Map(ordered.map(r => [r.member.id, r.parts.join('\n\n')])),
      all: Boolean(first.all), split: count > 1
    };
  }

  // Queue withdrawal restores just the addressed lane. Its role brief belongs
  // to the adapter, and should never become part of the next user draft.
  function recallText(task) {
    const text = String(task.input?.text || '');
    if (!task.groupTurn?.addressed) return text;
    const member = task.memberSnapshot;
    if (!member?.name || member.memberId !== task.memberId) return null;
    return ('@' + member.name + ' ' + text.slice(task.groupTurn.briefLength || 0)).trimEnd();
  }

  function canAppend(space, current, queued, memberId) {
    const prefix = current ? current + '\n' : '';
    const draft = plan(space, prefix + queued, memberId);
    if (!draft?.addresses) return false;
    // There must be one independent address at the join, not a continuation
    // of an earlier @ list, command, example or edited multi-member task.
    let found = false;
    for (const row of draft.addresses) {
      for (let i = 0; i < row.at.length; i += 2) {
        if (row.at[i] < prefix.length) continue;
        if (found || row.id !== memberId || row.at[i] !== prefix.length) return false;
        found = true;
      }
    }
    return found;
  }

  const api = { memberIndex, memberMentionPattern, mentions, plan, recallText, canAppend };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.MH.groupAddress = api;
})();
