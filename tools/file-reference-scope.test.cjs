'use strict';
// Public Markdown rendering with synthetic message path scopes. No services.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const MH = { actions: {}, icon: () => '', esc: s => String(s == null ? '' : s) };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/markdown.js'), 'utf8'), { window: { MH }, console, URL, Map, Set });
const render = (text, paths, extra = {}) => MH.md.render(text, { fileScope: { project: 'D:/project', paths, ...extra } });
const workbook = 'D:/project/Telegram Desktop/中文/两家订阅退款成本与毛利.xlsx';
const citation = target => `:codex-file-citation{path="${target}" artifact_kind="workbook" purpose="output"}`;
test('a Codex workbook citation displays its filename and opens the exact explicit path', () => {
  const html = render(citation(workbook), ['other/两家订阅退款成本与毛利.xlsx']);
  assert.match(html, /data-action="th-open-file" role="link" tabindex="0"/);
  assert.ok(html.includes(`data-path="${workbook}"`));
  assert.equal(html.replace(/<[^>]+>/g, '').trim(), '两家订阅退款成本与毛利.xlsx');
});
test('adjacent Codex citations keep separate Windows and slash-style paths', () => {
  const win = 'D:\\project\\Telegram Desktop\\中文\\明细.xlsx';
  const html = render(citation(win) + citation(workbook), []);
  assert.deepEqual(Array.from(html.matchAll(/data-path="([^"]+)"/g), m => m[1]), [win, workbook]);
  assert.equal((html.match(/data-action="th-open-file"/g) || []).length, 2);
});
test('a citation path keeps literal filename characters and never borrows a same-name target', () => {
  const target = 'D:/project/目录/表%20格.xlsx#L12';
  const html = render(citation(target) + citation('报表.xlsx'), ['other/报表.xlsx']);
  assert.ok(html.includes('data-path="' + target + '"'));
  assert.ok(html.includes('data-path="报表.xlsx"'));
  assert.doesNotMatch(html, /data-line=|data-file-resolve/);
});
test('Codex examples, disabled paths and unsafe or malformed citations stay inert', () => {
  const sample = citation(workbook);
  const cases = [
    '`' + sample + '`', '```\n' + sample + '\n```', sample.slice(0, -1),
    citation('javascript:alert(1)'), citation('https://example.org/report.xlsx'),
    citation('../outside.xlsx'), citation('D:/project/../outside.xlsx'), citation('D:/project/.artifacts/hidden.xlsx'),
    `:codex-file-citation{path="${workbook}" path="D:/project/other.xlsx"}`,
    `:codex-file-citation{title="see path='${workbook}'"}`,
    `:codex-file-citation{title='see path="${workbook}"'}`,
  ];
  for (const html of [MH.md.render(sample, { paths: false }), ...cases.map(raw => render(raw, []))]) {
    assert.doesNotMatch(html, /data-action="th-open-file"|is-path|<a\b[^>]*\bhref=/);
  }
});
test('a short label preserves its explicit full destination and exact root-relative href', () => {
  const html = render('[model.js](v05/js/model.js:12:3) [报告](model.js)', ['other/model.js']);
  assert.match(html, /data-path="v05\/js\/model.js"[^>]*data-line="12"[^>]*data-col="3"/);
  assert.match(html, /data-path="model\.js"[^>]*><span class="md-path-text">报告<\/span><\/span>/); assert.doesNotMatch(html, /data-file-resolve/);
});
test('bare inline filenames open the one canonical execution target without filesystem search', () => {
  const html = render('`model.js:9:2`', ['v05/js/model.js', 'D:/project/v05/js/model.js', './v05/js/model.js']);
  assert.match(html, /data-path="v05\/js\/model.js"[^>]*data-line="9"[^>]*data-col="2"/);
  assert.match(html, />model.js:9:2<\/code>/); assert.doesNotMatch(html, /data-file-resolve/);
});
test('missing ambiguous and incomplete scope cannot create a misleading inline file action', () => {
  for (const [paths, extra] of [[[], {}], [['one/model.js', 'two/model.js'], {}], [['one/model.js'], { complete: false }]]) {
    const html = render('`model.js`', paths, extra); assert.doesNotMatch(html, /data-action="th-open-file"|is-path/); assert.match(html, /文件尚未唯一定位/);
  }
});
test('out-of-project and traversing scope entries are never promoted to basename links', () => {
  for (const target of ['D:/project-neighbor/model.js', 'E:/project/model.js', '../model.js', 'src/../model.js', 'D:/project/../model.js']) {
    assert.doesNotMatch(render('`model.js`', [target]), /data-action="th-open-file"/);
  }
  assert.match(render('`model.js`', ['D:/project/src/model.js']), /data-path="src\/model.js"/);
  assert.match(MH.md.render('`model.js`', { fileScope: { project: 'D:/', paths: ['D:/src/model.js'] } }), /data-path="src\/model.js"/);
  assert.match(MH.md.render('`model.js`', { fileScope: { project: '/', paths: ['/src/model.js'] } }), /data-path="src\/model.js"/);
});
test('scope filesystem paths preserve literal percent characters while href decodes exactly once', () => {
  const html = render('`a%20b.js`', ['src/a b.js', 'src/a%20b.js']);
  assert.match(html, /data-path="src\/a%20b.js"/); assert.doesNotMatch(html, /data-path="src\/a b.js"/);
  assert.match(render('[file](src/model%2520.js)', []), /data-path="src\/model%20.js"/);
  assert.match(render('`file:///D%3A/project/src/a%20b.js:3`', []), /data-path="D:\/project\/src\/a b.js"[^>]*data-line="3"/);
  assert.match(render('`file://server/share/a%20b.js`', []), /data-path="\/\/server\/share\/a b.js"/);
  assert.doesNotMatch(render('`file:///D%3A/project/src/a%00b.js`', []), /data-action="th-open-file"/);
});
test('unlocated and ambiguous inline basenames do not carry data-ft file-chip styling', () => {
  const localMH = { actions: {}, icon: () => '', esc: s => String(s == null ? '' : s) };
  const ctx = vm.createContext({ window: { MH: localMH }, document: { addEventListener() {} }, console, URL, Map, Set });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/icons.js'), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../v05/js/markdown.js'), 'utf8'), ctx);
  const renderWithMeta = (text, paths) => localMH.md.render(text, { fileScope: { project: 'D:/project', paths } });
  for (const paths of [[], ['a/tokens.css', 'b/tokens.css']]) {
    const html = renderWithMeta('`tokens.css`', paths);
    assert.doesNotMatch(html, /is-path|data-ft=/);
    assert.match(html, /title="文件尚未唯一定位"/);
  }
  const unique = renderWithMeta('`tokens.css`', ['v05/css/tokens.css']);
  assert.match(unique, /class="code-inline is-path"/);
  assert.match(unique, /data-ft="css"/);
  assert.match(unique, /data-path="v05\/css\/tokens\.css"/);
  const explicit = renderWithMeta('`v05/css/tokens.css`', []);
  assert.match(explicit, /class="code-inline is-path"/);
  assert.match(explicit, /data-ft="css"/);
  assert.match(explicit, /data-path="v05\/css\/tokens\.css"/);
});
