'use strict';
// Isolated Chrome, synthetic HTML and intercepted synthetic PNGs. No service, real history, credentials, or models.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { deflateSync } = require('node:zlib');
const { chromium } = require('./node_modules/playwright-core');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, 'v05', name), 'utf8');
const composerSource = read('js/composer.js');
const composerPreviewStart = composerSource.indexOf('    const attachmentPreviews = createAttachmentPreviews();');
const composerPreviewEnd = composerSource.indexOf('    function renderFoot()', composerPreviewStart);
assert.ok(composerPreviewStart >= 0 && composerPreviewEnd > composerPreviewStart);
function png() {
  const crc = buffer => { let value = 0xffffffff; for (const byte of buffer) { value ^= byte; for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; } return (value ^ 0xffffffff) >>> 0; };
  const chunk = (name, data) => { const type = Buffer.from(name), size = Buffer.alloc(4), sum = Buffer.alloc(4); size.writeUInt32BE(data.length); sum.writeUInt32BE(crc(Buffer.concat([type, data]))); return Buffer.concat([size, type, data, sum]); };
  const width = 1024, height = 768, header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  const pixels = Buffer.alloc((width * 3 + 1) * height, 180); for (let row = 0; row < height; row++) pixels[row * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

test('sent and historical thumbnails open an accessible large preview and unavailable assets remain visible on desktop and narrow dark layouts', { timeout: 30000 }, async t => {
  const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  const image = png(), errors = [], requests = [], media = new Map();
  await context.route('**/*', route => {
    const url = new URL(route.request().url()); requests.push(url.pathname);
    if (url.origin === 'https://synthetic.invalid' && /^\/api\/(?:files\/a_[a-f0-9]{16}|native-sessions\/nh_[a-f0-9]{64}\/images\/ni_[a-f0-9]{64})$/.test(url.pathname)) {
      const asset = media.get(url.pathname);
      return url.pathname.includes('ni_' + 'd'.repeat(64)) ? route.fulfill({ status: 404, contentType: 'text/plain', body: 'Synthetic missing image' }) : route.fulfill({ status: 200, contentType: asset ? asset.mime : 'image/png', body: asset ? asset.body : image });
    }
    return route.abort();
  });
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<base href="https://synthetic.invalid/"><main id="images"></main>');
  for (const css of ['css/tokens.css', 'css/base.css', 'css/components.css', 'css/thread.css', 'css/composer.css']) await page.addStyleTag({ content: read(css) });
  await page.addStyleTag({ content: 'body{padding:16px}#images{display:flex;flex-direction:column;gap:24px;max-width:760px;margin:auto}.um-files{max-width:100%}' });
  await page.addScriptTag({ content: read('js/core.js') });
  await page.addScriptTag({ content: read('js/icons.js') });
  await page.evaluate(() => { MH.model = { settings: {}, modelInfo: () => null, modelSource: () => null }; MH.views = {}; MH.engineName = String; });
  await page.addScriptTag({ content: read('js/agent-view.js') });
  await page.addScriptTag({ content: read('js/view-thread.js').replace(/\}\)\(\);\s*$/, 'window.imageTest={nativeMessageHtml};})();') });
  await page.addScriptTag({ content: composerSource.replace(/\}\)\(\);\s*$/, 'window.composerImageHelpers={createAttachmentPreviews,isImageAttachment};})();') });
  const syntheticFormats = await page.evaluate(() => {
    const canvas = document.createElement('canvas'); canvas.width = 240; canvas.height = 160;
    const brush = canvas.getContext('2d'); brush.fillStyle = '#5678a0'; brush.fillRect(0, 0, 240, 160);
    return ['image/jpeg', 'image/webp'].map(mime => ({ mime, data: canvas.toDataURL(mime).split(',')[1] }));
  });
  for (let i = 0; i < syntheticFormats.length; i++) media.set('/api/files/a_' + String(i + 1).repeat(16), { mime: syntheticFormats[i].mime, body: Buffer.from(syntheticFormats[i].data, 'base64') });
  await page.evaluate(() => {
    const sourceId = 'nh_' + 'a'.repeat(64), sourceRevision = 'b'.repeat(64), id = 'ni_' + 'c'.repeat(64);
    const native = { id, kind: 'image', name: 'Synthetic history screenshot', mime: 'image/png', sourceId, sourceRevision,
      readonly: true, status: 'available', preview: '/api/native-sessions/' + sourceId + '/images/' + id + '?sourceRevision=' + sourceRevision };
    const missingId = 'ni_' + 'd'.repeat(64), missing = { ...native, id: missingId, name: 'Synthetic expired image',
      preview: '/api/native-sessions/' + sourceId + '/images/' + missingId + '?sourceRevision=' + sourceRevision };
    MH.msg.bindImagePreviews(document.getElementById('images'));
    document.getElementById('images').innerHTML = MH.msg.userHtml({ id: 'sent', text: 'Synthetic sent image', attachments: [
      { id: 'a_0123456789abcdef', kind: 'image', name: 'Synthetic sent screenshot', mime: 'image/png', preview: '/api/files/a_0123456789abcdef' }
    ] }) + imageTest.nativeMessageHtml({ id: 'historical', role: 'user', engine: 'codex', text: '', attachments: [native, missing] }, sourceId, false, sourceRevision);
  });
  await page.addScriptTag({ content: `(async()=>{
    const MH=window.MH,esc=MH.esc, {createAttachmentPreviews,isImageAttachment}=window.composerImageHelpers;
    const canvas=document.createElement('canvas');canvas.width=240;canvas.height=160;canvas.getContext('2d').fillRect(0,0,240,160);
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    const pendingFile=new File([blob],'Synthetic pending.png',{type:'image/png'});
    const st={files:[{key:'pending-png',file:pendingFile,name:pendingFile.name,kind:'image',size:pendingFile.size,status:'pending'},
      {key:'ready-jpeg',id:'a_1111111111111111',name:'Synthetic ready.jpg',kind:'image',status:'ready'}],
      refs:[{id:'a_2222222222222222',name:'Synthetic reference.webp',path:'C:/synthetic/reference.webp',kind:'image'}],
      target:{kind:'agent',id:'codex'},skillNames:[],mcpServerNames:[],sending:false};
    const filesEl=document.createElement('div');filesEl.id='composer-images';filesEl.className='cmp-files';
    document.getElementById('images').prepend(filesEl);const imageProblem=()=>'',bytes=String;
    ${composerSource.slice(composerPreviewStart, composerPreviewEnd)}
    filesEl.addEventListener('click',event=>{const button=event.target.closest('[data-cmp="preview-image"]');if(button){const file=st.files.concat(st.refs).find(file=>(file.key||file.id)===button.dataset.key);attachmentPreviews.open(file);}});
    renderFiles();window.syntheticComposer={previews:attachmentPreviews,state:st};
  })();` });
  await page.locator('#composer-images .cmp-image-preview').nth(2).waitFor();
  await page.locator('.um-img.is-unavailable').waitFor();
  const evidence = path.join(root, '.artifacts/mh-image-preview-mode-20261101/evidence/frontend-images');
  fs.mkdirSync(evidence, { recursive: true });
  for (const [width, theme] of [[1100, 'light'], [390, 'dark']]) {
    await page.setViewportSize({ width, height: 760 });
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    const composerThumbs = page.locator('#composer-images .cmp-image-preview');
    assert.equal(await composerThumbs.count(), 3);
    await page.waitForFunction(() => Array.from(document.querySelectorAll('#composer-images .cmp-image-preview')).every(button => Math.abs(button.getBoundingClientRect().width - 56) < 0.01));
    for (let index = 0; index < 3; index++) {
      await composerThumbs.nth(index).locator('img').evaluate(img => img.decode());
      const dimensions = await composerThumbs.nth(index).evaluate(button => { const style = getComputedStyle(button); return [style.width, style.height]; });
      assert.deepEqual(dimensions, ['56px', '56px']);
    }
    await composerThumbs.first().click();
    await page.locator('[role="dialog"].cmp-image-modal img').evaluate(img => img.decode());
    assert.match(await page.locator('[role="dialog"].cmp-image-modal img').getAttribute('src'), /^blob:/);
    await page.keyboard.press('Escape'); await page.locator('[role="dialog"].cmp-image-modal').waitFor({ state: 'detached' });
    const thumb = page.locator('[data-action="msg-image-preview"]:not([disabled])').first();
    await thumb.locator('img').evaluate(img => img.decode());
    const size = await thumb.boundingBox(); assert.ok(size.width <= 220 && size.width >= 100); assert.ok(size.height <= 200);
    await thumb.click();
    const dialog = page.locator('[role="dialog"][aria-modal="true"]'); await dialog.waitFor();
    await dialog.locator('img').evaluate(img => img.decode());
    const dialogBox = await dialog.boundingBox();
    const full = await dialog.locator('img').boundingBox();
    assert.ok(full.width > size.width);
    assert.ok(full.height <= 760 - 60, 'image fits cleanly inside viewport without clipping: ' + full.height);
    assert.ok(dialogBox.width <= width - 20 && dialogBox.height <= 760 - 20, 'dialog fits inside viewport: ' + JSON.stringify(dialogBox));
    assert.ok(dialogBox.x >= 0 && dialogBox.y >= 0 && dialogBox.x + dialogBox.width <= width + 1 && dialogBox.y + dialogBox.height <= 760 + 1, 'dialog stays inside viewport bounds: ' + JSON.stringify(dialogBox));
    assert.ok(Math.abs((dialogBox.x + dialogBox.width / 2) - width / 2) <= 2 && Math.abs((dialogBox.y + dialogBox.height / 2) - 760 / 2) <= 2, 'dialog stays dead-centered in viewport: ' + JSON.stringify(dialogBox));
    assert.ok(Math.abs(dialogBox.width - full.width) <= 2, 'dialog hugs image horizontally without dead gutters: ' + JSON.stringify({ dialogBox, full }));
    assert.equal(await dialog.getAttribute('aria-labelledby') != null, true);
    await dialog.screenshot({ path: path.join(evidence, 'image-enlarged-' + width + '-' + theme + '.png') });
    await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'detached' });
    assert.equal(await thumb.evaluate(element => element === document.activeElement), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.waitForFunction(() => !document.querySelector('.modal.is-leaving,.backdrop.is-leaving'));
    await page.screenshot({ path: path.join(evidence, 'message-and-composer-' + width + '-' + theme + '.png'), fullPage: true });
  }
  const nativeThumb = page.locator('.th-native-message [data-action="msg-image-preview"]:not([disabled])');
  await nativeThumb.click(); await page.locator('[role="dialog"].message-image-modal img').evaluate(img => img.decode());
  assert.match(await page.locator('[role="dialog"].message-image-modal img').getAttribute('src'), /^\/api\/native-sessions\/nh_/);
  await page.locator('[role="dialog"].message-image-modal [data-close]').click();
  assert.match(await page.locator('.um-img.is-unavailable').innerText(), /图片暂不可用/);
  assert.equal(await page.locator('.um-img.is-unavailable').isDisabled(), true);
  assert.deepEqual(errors, []); assert.ok(requests.filter(url => url.startsWith('/api/')).length >= 3);
  assert.ok(requests.every(url => url.startsWith('/api/') || /\.(?:woff2?|ttf)$/.test(url)), JSON.stringify(requests));
  await page.evaluate(() => syntheticComposer.previews.destroy());
});
