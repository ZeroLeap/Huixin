'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../v05/js/view-integrations.js'), 'utf8');
const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function setup() {
  const state = { posts: [], closed: false };
  const MH = { actions: {}, views: {}, esc, icon: () => '', api: { post: async (url, body) => { state.posts.push({ url, body }); if (state.error) throw state.error; }, get: async () => ({}) },
    emit() {}, modal: (o) => { state.modal = o; }, stKit: {}, model: { sessions: [] }, toast: (m) => { state.toast = m; } };
  const context = vm.createContext({ window: { MH }, URL, console, setTimeout, clearTimeout, Map, Set });
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.testIntegration = { serverDraft, runtimeHtml, importedServers, D }; })();'), context);
  return { MH, state, helpers: context.window.testIntegration };
}
function local(overrides = {}) { return { name: 'local_tools', transport: 'stdio', command: 'node', args: '["tool.js","--name","a b"]', envRefs: '{"TOKEN":"LOCAL_TOKEN"}', ...overrides }; }
function draft(env, fields) { return JSON.parse(JSON.stringify(env.helpers.serverDraft((key) => fields[key] || ''))); }

test('MCP form sends literal argv and environment references, without raw credentials fields', () => {
  const env = setup();
  assert.deepEqual(draft(env, local()), { name: 'local_tools', transport: 'stdio', command: 'node', args: ['tool.js', '--name', 'a b'], envRefs: { TOKEN: 'LOCAL_TOKEN' } });
});
test('rejects shell-like malformed argv and raw credential reference values', () => {
  const env = setup();
  assert.throws(() => draft(env, local({ args: 'tool.js --foo' })), /JSON/);
  assert.throws(() => draft(env, local({ args: '[42]' })), /字符串数组/);
  assert.throws(() => draft(env, local({ envRefs: '{"TOKEN":"secret-with-punctuation"}' })), /环境变量名称/);
});
test('HTTP references keep auth out of values and reject credential-bearing URLs', () => {
  const env = setup();
  assert.deepEqual(draft(env, { name: 'remote', transport: 'http', url: 'https://example.test/mcp', headerRefs: '{"Authorization":"MCP_AUTH"}' }), { name: 'remote', transport: 'http', url: 'https://example.test/mcp', headerRefs: { Authorization: 'MCP_AUTH' } });
  assert.throws(() => draft(env, { name: 'remote', transport: 'http', url: 'https://user:password@example.test' }), /用户名或密码/);
  assert.throws(() => draft(env, { name: 'remote', transport: 'http', url: 'file:///C:/secret' }), /HTTP/);
});
test('built-in browser cannot be overwritten from manual form', () => {
  const env = setup();
  assert.throws(() => draft(env, local({ name: 'mh_browser' })), /保留名称/);
});
test('native status distinguishes discovery from completed invocation and escapes server text', () => {
  const env = setup();
  const html = env.helpers.runtimeHtml({ status: 'loaded', mcpServers: [{ name: '<script>', tools: ['<tool>'] }], skills: [{ name: '<skill>' }] }, 's/1');
  assert.match(html, /已读取原生能力/);
  assert.match(html, /不代表工具已经成功执行/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|<tool>|<skill>/);
  assert.match(html, /task\/s%2F1/);
  const structured = env.helpers.runtimeHtml({
    runtime: { state: 'not_exposed', engine: 'grok' },
    mcp: { state: 'not_exposed', servers: [] },
    skills: { state: 'not_exposed', items: [] },
    limitations: ['当前智能体没有标准目录接口'],
  }, 's/1');
  assert.match(structured, /没有标准目录/);
  assert.doesNotMatch(structured, /已读取原生能力/);
});
test('saving failure preserves modal input and reports server error; duplicate submit is blocked', async () => {
  const env = setup();
  env.MH.actions['ig-mcp-new']();
  const fields = Object.fromEntries(Object.entries(local()).map(([k, value]) => [k, { value, addEventListener() {} }]));
  let handler;
  const save = { disabled: false, addEventListener: (name, fn) => { handler = fn; } };
  const error = { hidden: true, textContent: '' };
  const boxes = { '[data-config-save]': save, '[data-config-error]': error, '[data-config-stdio]': {}, '[data-config-http]': {}, '[data-ig-config]': { addEventListener() {} } };
  const dlg = { querySelector: (selector) => boxes[selector] || fields[(selector.match(/data-config="(.*?)"/) || [])[1]] };
  env.state.modal.onMount(dlg, () => { env.state.closed = true; });
  let reject;
  env.MH.api.post = () => new Promise((resolve, no) => { reject = no; env.state.posts.push(1); });
  const pending = handler({ preventDefault() {} });
  await handler({ preventDefault() {} });
  assert.equal(env.state.posts.length, 1);
  reject(new Error('环境变量不存在'));
  await pending;
  assert.equal(env.state.closed, false);
  assert.equal(fields.command.value, 'node');
  assert.equal(error.textContent, '环境变量不存在');
  assert.equal(error.hidden, false);
  assert.equal(save.disabled, false);
});
test('artifact preview retains sandbox and explicitly identifies its static behavior', () => {
  const panel = fs.readFileSync(path.join(__dirname, '../v05/js/panel.js'), 'utf8');
  assert.match(panel, /sandbox=""/);
  assert.match(panel, /静态预览 · 不运行脚本/);
  assert.match(panel, /mh_browser/);
});
