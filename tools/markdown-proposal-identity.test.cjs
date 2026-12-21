'use strict';
// Isolated rendering regression: no browser, engine, credentials or network.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
function fixture() {
  const cards = [];
  const M = { settings: {}, modelInfo: () => null, task: () => null, isLiveMessage: () => true };
  const MH = { model: M, actions: {}, views: {}, esc: x => String(x || ''), icon: () => '', sym: () => '', engineName: String,
    tile: () => '', tokens: String, duration: String, basename: String, rich: String,
    teamRun: { parse: text => JSON.parse(text), proposalHtml: (value, opts) => { cards.push({ value, ...opts }); return '<section>proposal</section>'; } } };
  const context = vm.createContext({ window: { MH }, URL, console, setTimeout, clearTimeout, Map, Set });
  for (const name of ['markdown.js', 'agent-view.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '../v05/js', name), 'utf8'), context);
  return { MH, cards };
}
const fence = '```mh-team\n{"name":"same","steps":[]}\n```';

test('identical proposal blocks in one message have separate stable identities through stream redraws', () => {
  const f = fixture(); const text = fence + '\n\n' + fence;
  f.MH.md.render(text, { proposalScope: 'session/message/text' });
  const keys = f.cards.map(card => card.cardKey);
  assert.equal(keys.length, 2); assert.notEqual(keys[0], keys[1]);
  f.cards.length = 0;
  f.MH.md.render(text + '\n\n追加内容', { proposalScope: 'session/message/text' });
  assert.deepEqual(f.cards.map(card => card.cardKey), keys);
});

test('nested quoted code blocks share the render counter and cannot alias top-level proposals', () => {
  const f = fixture();
  f.MH.md.render(fence.split('\n').map(line => '> ' + line).join('\n') + '\n\n' + fence, { proposalScope: 'session/message/text' });
  assert.equal(f.cards.length, 2);
  assert.notEqual(f.cards[0].cardKey, f.cards[1].cardKey);
});

test('agent renderer supplies session, message and body identities to proposal cards', () => {
  const f = fixture();
  const render = (sid, mid) => f.MH.msg.agentHtml({ id: mid, engine: 'codex', status: 'streaming', text: fence,
    execution: { thoughts: [{ text: fence }] } }, { session: { id: sid }, ui: { [mid + ':thoughts']: true } });
  render('s', 'first'); render('s', 'second'); render('other', 'first');
  assert.equal(f.cards.length, 6);
  assert.equal(new Set(f.cards.map(card => card.cardKey)).size, 6);
  const original = f.cards.slice(0, 2).map(card => card.cardKey); f.cards.length = 0;
  render('s', 'first'); assert.deepEqual(f.cards.map(card => card.cardKey), original);
});
