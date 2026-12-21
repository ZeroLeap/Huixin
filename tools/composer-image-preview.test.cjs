'use strict';
// Production preview/render/upload/remove functions, synthetic Files and metadata only.
// No server, credentials, user history, browser storage or model calls.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../v05/js/composer.js'), 'utf8');
const id = 'a_0123456789abcdef';
const escape = value => String(value ?? '').replace(/[&<>"']/g, x => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[x]));
function section(a, b) {
  const start = source.indexOf(a), end = source.indexOf(b, start);
  assert.ok(start >= 0 && end > start, a); return source.slice(start, end);
}
function fixture(options = {}) {
  const created = [], revoked = [], modals = [], errors = [];
  const URL = {createObjectURL(file) { const url = 'blob:synthetic-' + (created.length + 1); created.push({file, url}); return url; }, revokeObjectURL(url) { revoked.push(url); }};
  if (options.noObjectURL) delete URL.createObjectURL;
  let uidSeq = 0;
  const MH = {model:{}, esc:escape, icon:()=>'[icon]', imageAnnotator: options.imageAnnotator ?? false, uid:()=> 'key-' + (++uidSeq), modal(o) {
    const record = {o, closed:false}; modals.push(record); return () => { record.closed = true; o.onClose(); };
  }};
  const env = {window:{MH}, URL, setTimeout, clearTimeout}; vm.createContext(env);
  vm.runInContext(source.replace(/\}\)\(\);\s*$/, 'window.helpers = {createAttachmentPreviews, attKind, isImageAttachment}; })();'), env);
  const st = {files:[], refs:[], skillNames:[], mcpServerNames:[], target:{kind:'agent',id:'codex'}, sending:false};
  const M = {session:()=>({id:'synthetic-session'}), upload:async()=>({id,kind:'image'}), removeAttachment:async()=>{}, ...options.model};
  const attachmentUploads = new WeakMap();
  Object.assign(env, {MH,M,st,esc:escape,attachmentUploads,...env.window.helpers,filesEl:{innerHTML:'',hidden:true},bytes:n=>String(n),imageProblem:()=>'',imageInputState:()=>({reason:'supported'}),
    renderBar:()=>{},setError:e=>errors.push(e),getSession:()=>({id:'synthetic-session'}),local:false,thread:options.thread ?? true,
    ATT_MAX_FILE:4*1024*1024,ATT_MAX_COUNT:8,ATT_MAX_TOTAL:12*1024*1024,fileKind:()=> 'text'});
  vm.runInContext(section('    const attachmentPreviews = createAttachmentPreviews();', '    function renderFoot()') +
    section('    function addFiles(list)', '    /* ---------- 首页：按需创建会话') +
    '\nthis.render=renderFiles;this.add=addFiles;this.upload=upload;this.retry=retryFile;this.remove=removeFile;this.previews=attachmentPreviews;', env);
  return {env,st,M,attachmentUploads,created,revoked,modals,errors,render(){env.render(); return env.filesEl.innerHTML;}, add:env.add,upload:env.upload,retry:env.retry,remove:env.remove,previews:env.previews};
}
function file(type='image/png', name='synthetic.png') { return {name,type,size:1234}; }
function pending(f, key='image-key') { return {key,file:f,name:f.name,kind:'image',size:f.size,status:'pending'}; }

test('PNG/JPEG/WebP paste or upload selection renders owned thumbnails; text remains a file chip', () => {
  const f = fixture({thread:false});
  for (const [type,name] of [['image/png','p.png'],['image/jpeg','p.jpg'],['image/webp','p.webp']]) f.add([file(type,name)]);
  f.add([file('text/plain','notes.txt')]);
  const html=f.render();
  assert.equal(f.created.length,3); assert.equal((html.match(/class="cmp-image-preview"/g)||[]).length,3);
  assert.match(html,/data-cmp="preview-image"/); assert.match(html,/notes.txt/);
  assert.equal(f.st.files.length,4); assert.equal(f.st.files[3].kind,'text');
  assert.ok(f.st.files.every(x => !Object.hasOwn(x,'preview') && !Object.hasOwn(x,'objectURL')));
  f.render(); assert.equal(f.created.length,3,'rerender reuses object URLs');
});
test('restored ready uploads and image references use only canonical same-origin attachment routes', () => {
  const f=fixture(); f.st.files=[{key:id,id,kind:'image',name:'restored.webp',status:'ready',preview:'https://untrusted.invalid/image'}];
  f.st.refs=[{id:'a_fedcba9876543210',kind:'image',name:'reference.png',path:'C:/synthetic/reference.png'}];
  assert.match(f.render(),new RegExp('/api/files/'+id)); assert.equal(f.created.length,0);
  assert.equal((f.render().match(/class="cmp-image-preview"/g)||[]).length,2);
  for(const bad of ['../../private','javascript:alert(1)','file:///private','https://remote.invalid/a','a_0123456789abcdef?x=1']){
    f.st.files=[{key:bad,id:bad,kind:'image',name:'image.png',status:'ready',preview:'/api/files/'+id}];f.st.refs=[];
    assert.doesNotMatch(f.render(),/<img /);
  }
});
test('uploading has a thumbnail and spinner, success switches to server URL and releases local URL', async () => {
  let finish; const f=fixture({model:{upload:()=>new Promise(resolve=>finish=resolve)}}), entry=pending(file());
  f.st.files.push(entry); const run=f.upload(entry);
  assert.match(f.render(),/blob:synthetic-1/); assert.match(f.render(),/spinner/); assert.equal(entry.status,'uploading');
  finish({id,kind:'image'});await run;
  assert.match(f.render(),new RegExp('/api/files/'+id));assert.deepEqual(f.revoked,['blob:synthetic-1']);assert.equal(entry.status,'ready');
});
test('failed image upload retains local thumbnail, shows 1-click retry without annotate, and releases URL on retry/remove', async () => {
  let fail = true;
  const f = fixture({
    imageAnnotator: true,
    model: {
      upload: async () => {
        if (fail) throw Object.assign(Error('synthetic upload failure'), { status: 400 });
        return { id, kind: 'image' };
      }
    }
  });
  const entry = pending(file());
  f.st.files.push(entry);
  await f.upload(entry);
  assert.equal(entry.status, 'error');
  assert.equal(f.created.length, 1);
  assert.deepEqual(f.revoked, []);
  const errHtml = f.render();
  assert.match(errHtml, /<img src="blob:synthetic-1"/);
  assert.match(errHtml, /data-cmp="retry-file"/);
  assert.doesNotMatch(errHtml, /data-cmp="annotate-image"/);
  assert.match(errHtml, /synthetic upload failure/);
  assert.equal(f.created.length, 1, 'rerender reuses existing blob URL');
  assert.match(f.errors[0], /synthetic upload failure/);

  // 1-click retry switches to server URL and releases local blob URL
  fail = false;
  f.retry(entry.key);
  await f.attachmentUploads.get(entry);
  assert.equal(entry.status, 'ready');
  assert.deepEqual(f.revoked, ['blob:synthetic-1']);
  const okHtml = f.render();
  assert.match(okHtml, new RegExp('/api/files/' + id));
  assert.doesNotMatch(okHtml, /data-cmp="retry-file"/);
  assert.match(okHtml, /data-cmp="annotate-image"/);
});
test('failed non-thumbnail file pill shows readable status and inline retry button', async () => {
  const f = fixture({
    noObjectURL: true,
    model: { upload: async () => { throw Object.assign(Error('disk busy'), { status: 413 }); } }
  });
  const entry = pending(file('text/plain', 'report.txt'));
  entry.kind = 'text';
  f.st.files.push(entry);
  await f.upload(entry);
  const html = f.render();
  assert.equal(entry.status, 'error');
  assert.match(html, /上传失败/);
  assert.match(html, /data-cmp="retry-file"/);
  assert.match(html, /disk busy/);
});
test('addFiles serializes multi-image uploads sequentially while showing all uploading thumbnails immediately', async () => {
  let active = 0, maxActive = 0;
  const resolvers = [];
  const f = fixture({
    thread: true,
    model: {
      upload: (_sid, fileObj) => {
        active++;
        maxActive = Math.max(maxActive, active);
        return new Promise((resolve) => {
          resolvers.push(() => {
            active--;
            resolve({ id: 'a_' + String(resolvers.length).padStart(16, '0'), kind: 'image', name: fileObj.name });
          });
        });
      }
    }
  });
  f.add([file('image/png', 'one.png'), file('image/png', 'two.png'), file('image/png', 'three.png')]);
  assert.equal(f.st.files.length, 3);
  assert.ok(f.st.files.every((x) => x.status === 'uploading'));
  assert.equal(f.created.length, 3, 'all thumbnails render immediately');
  assert.equal(active, 1, 'only first upload starts immediately');
  assert.equal(resolvers.length, 1);

  resolvers[0]();
  await f.attachmentUploads.get(f.st.files[0]);
  assert.equal(f.st.files[0].status, 'ready');
  assert.equal(active, 1, 'second upload starts only after first completes');
  assert.equal(resolvers.length, 2);

  resolvers[1]();
  await f.attachmentUploads.get(f.st.files[1]);
  assert.equal(f.st.files[1].status, 'ready');
  assert.equal(resolvers.length, 3);

  resolvers[2]();
  await f.attachmentUploads.get(f.st.files[2]);
  assert.equal(f.st.files[2].status, 'ready');
  assert.equal(maxActive, 1, 'uploads never overlap concurrently');
});
test('transient 500/503/network upload errors auto-retry once while 4xx client errors do not', async () => {
  for (const status of [0, 500, 503]) {
    let attempts = 0;
    const f = fixture({
      model: {
        upload: async () => {
          attempts++;
          if (attempts === 1) throw Object.assign(Error('transient ' + status), { status });
          return { id, kind: 'image' };
        }
      }
    });
    const entry = pending(file());
    f.st.files.push(entry);
    await f.upload(entry);
    assert.equal(attempts, 2, 'status ' + status + ' should auto-retry once');
    assert.equal(entry.status, 'ready');
    assert.equal(f.errors.length, 0);
  }
  for (const status of [400, 409, 413]) {
    let attempts = 0;
    const f = fixture({
      model: {
        upload: async () => {
          attempts++;
          throw Object.assign(Error('client ' + status), { status });
        }
      }
    });
    const entry = pending(file());
    f.st.files.push(entry);
    await f.upload(entry);
    assert.equal(attempts, 1, 'client status ' + status + ' must not auto-retry');
    assert.equal(entry.status, 'error');
    assert.equal(f.errors.length, 1);
  }
});
test('removing a failed image releases its preview URL and cancels pending transient retry', async () => {
  const f = fixture({
    model: { upload: async () => { throw Object.assign(Error('failed'), { status: 400 }); } }
  });
  const entry = pending(file());
  f.st.files.push(entry);
  await f.upload(entry);
  assert.deepEqual(f.revoked, []);
  await f.remove(entry.key);
  assert.deepEqual(f.revoked, ['blob:synthetic-1']);

  let attempts = 0;
  let rejectFirst;
  const f2 = fixture({
    model: {
      upload: () => new Promise((_, reject) => {
        attempts++;
        rejectFirst = reject;
      })
    }
  });
  const e2 = pending(file());
  f2.st.files.push(e2);
  const run = f2.upload(e2);
  rejectFirst(Object.assign(Error('transient 503'), { status: 503 }));
  await f2.remove(e2.key);
  await run;
  assert.equal(attempts, 1, 'removed file must not fire transient retry');
});
test('remove during upload immediately releases preview and preserves cancellation semantics for late result', async () => {
  let finish,cancelled;const f=fixture({model:{upload:(_,__,opts)=>new Promise(resolve=>{cancelled=opts.isCancelled;finish=resolve;})}}),entry=pending(file());
  f.st.files.push(entry);const run=f.upload(entry);await f.remove(entry.key);
  assert.equal(cancelled(),true);assert.equal(f.st.files.length,0);assert.deepEqual(f.revoked,['blob:synthetic-1']);
  finish({id,kind:'image'});await run;assert.equal(f.st.files.length,0);assert.equal(f.created.length,1);
});
test('server remove failure restores the ready image rather than losing its chip or preview', async () => {
  const f=fixture({model:{removeAttachment:async()=>{throw Error('synthetic delete failure');}}});
  f.st.files=[{key:id,id,kind:'image',name:'restored.png',status:'ready'}];await f.remove(id);
  assert.equal(f.st.files.length,1);assert.match(f.render(),new RegExp('/api/files/'+id));assert.match(f.errors[0],/synthetic delete failure/);
});
test('draft restoration creates per-composer URLs; destroying one does not revoke another composer preview', () => {
  const a=fixture(),b=fixture(),entry=pending(file());a.st.files.push(entry);b.st.files.push(entry);a.render();b.render();
  a.previews.destroy();assert.equal(a.revoked.length,1);assert.equal(b.revoked.length,0);assert.match(b.render(),/<img /);
  assert.doesNotMatch(a.render(),/<img /);assert.equal(a.created.length,1,'late repaint after unmount cannot recreate URLs');
  b.previews.destroy();assert.equal(b.revoked.length,1);
});
test('enlarged image uses escaped modal content and closes before removal or destroy revokes its URL', async () => {
  const f=fixture(),entry=pending(file('image/png','<synthetic>.png'));f.st.files.push(entry);f.render();f.previews.open(entry);
  assert.match(f.modals[0].o.body,/&lt;synthetic&gt;.png/);assert.doesNotMatch(f.modals[0].o.body,/<synthetic>/);
  await f.remove(entry.key);assert.equal(f.modals[0].closed,true);assert.equal(f.revoked.length,1);
  f.st.files.push(pending(file(),'other'));f.render();f.previews.open(f.st.files[0]);f.previews.destroy();assert.equal(f.modals[1].closed,true);assert.equal(f.revoked.length,2);
});
test('successful send/external removal reconciliation clears previews; missing browser preview API does not block upload', async () => {
  const f=fixture(),entry=pending(file());f.st.files.push(entry);f.render();f.st.files=[];f.render();assert.equal(f.revoked.length,1);
  const fallback=fixture({noObjectURL:true}),next=pending(file());fallback.st.files.push(next);assert.doesNotMatch(fallback.render(),/<img /);
  await fallback.upload(next);assert.equal(next.status,'ready');assert.match(fallback.render(),new RegExp('/api/files/'+id));
});

function pasteFixture(text, files, itemFiles=files) {
  const f=fixture({thread:false});let handler,prevented=0;
  f.env.maybePrewarmAntigravity=()=>{};
  f.env.input={value:'before ',addEventListener:(type,fn)=>{assert.equal(type,'paste');handler=fn;}};
  vm.runInContext(section("    input.addEventListener('paste',", "    fileInput.addEventListener('change'"),f.env);
  const cd={files,items:itemFiles.map(value=>({kind:'file',getAsFile:()=>value})),getData:type=>type==='text/plain'?text:''};
  handler({clipboardData:cd,preventDefault:()=>prevented++});
  // The browser's default paste occurs only when the production handler leaves it enabled.
  if(!prevented)f.env.input.value+=text;
  return{...f,prevented,text:f.env.input.value};
}
test('pure image paste adds one thumbnail even when clipboard exposes both files and file items',()=>{
  const image=file(),f=pasteFixture('',[image]);assert.equal(f.prevented,1);assert.equal(f.st.files.length,1);
  assert.match(f.render(),/<img /);assert.equal(f.text,'before ');
});
test('mixed text and image paste keeps default text insertion once and attaches each item once',()=>{
  const image=file(),f=pasteFixture('copied caption',[image]);assert.equal(f.prevented,0);assert.equal(f.text,'before copied caption');
  assert.equal(f.st.files.length,1);assert.match(f.render(),/<img /);
  const itemOnly=pasteFixture('caption',[],[image]);assert.equal(itemOnly.st.files.length,1);assert.equal(itemOnly.text,'before caption');
});
test('pure text paste stays native and does not add attachments or create preview URLs',()=>{
  const f=pasteFixture('ordinary text',[]);assert.equal(f.prevented,0);assert.equal(f.text,'before ordinary text');
  assert.equal(f.st.files.length,0);assert.equal(f.created.length,0);
});
