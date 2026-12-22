'use strict';
// 语音输入前端模块、设置页 UI 与 Electron 麦克风权限守卫的回归测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');

function loadVoiceScripts(envOverrides = {}) {
  const listeners = new Map();
  const winListeners = new Map();
  const toasts = [];
  const navigated = [];

  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag || 'div').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.dataset = {};
      this.attributes = new Map();
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.selectionStart = 0;
      this.selectionEnd = 0;
      this._classSet = new Set();
      this._events = new Map();
      this._innerHTML = '';
      this.isConnected = true;
    }
    get className() { return Array.from(this._classSet).join(' '); }
    set className(v) { this._classSet = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
    get classList() {
      const s = this._classSet;
      return {
        add: (...c) => c.forEach((x) => s.add(x)),
        remove: (...c) => c.forEach((x) => s.delete(x)),
        contains: (c) => s.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !s.has(c) : Boolean(force);
          if (on) s.add(c); else s.delete(c);
          return on;
        }
      };
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) { this._innerHTML = String(v ?? ''); }
    setAttribute(k, v) { this.attributes.set(k, String(v)); }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
    insertBefore(child, ref) {
      child.parentNode = this;
      const idx = this.children.indexOf(ref);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    remove() {
      this.isConnected = false;
      if (this.parentNode) {
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) this.parentNode.children.splice(i, 1);
        this.parentNode = null;
      }
    }
    addEventListener(name, fn) {
      if (!this._events.has(name)) this._events.set(name, []);
      this._events.get(name).push(fn);
    }
    removeEventListener(name, fn) {
      const list = this._events.get(name);
      if (list) this._events.set(name, list.filter((f) => f !== fn));
    }
    dispatchEvent(ev) {
      const list = this._events.get(ev.type) || [];
      list.slice().forEach((fn) => fn(ev));
      return true;
    }
    setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; }
    focus() {}
    querySelectorAll() { return []; }
    querySelector() { return null; }
    matches() { return false; }
    closest() { return null; }
  }

  const MH = {
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    icon: (name) => '<svg data-ic="' + name + '"></svg>',
    toast: (msg) => toasts.push(msg),
    go: (hash) => navigated.push(hash),
    emit: (ev, payload) => { (listeners.get(ev) || []).forEach((fn) => fn(payload)); },
    on: (ev, fn) => {
      const list = listeners.get(ev) || [];
      list.push(fn);
      listeners.set(ev, list);
      return () => listeners.set(ev, (listeners.get(ev) || []).filter((x) => x !== fn));
    },
    api: envOverrides.api || {}
  };

  const windowObj = {
    MH,
    location: { protocol: 'http:', host: '127.0.0.1:8809' },
    addEventListener(name, fn) {
      if (!winListeners.has(name)) winListeners.set(name, []);
      winListeners.get(name).push(fn);
    },
    removeEventListener(name, fn) {
      const list = winListeners.get(name) || [];
      winListeners.set(name, list.filter((f) => f !== fn));
    },
    AudioContext: envOverrides.AudioContext
  };

  const documentObj = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag)
  };

  const sandbox = {
    window: windowObj,
    document: documentObj,
    location: windowObj.location,
    navigator: envOverrides.navigator || { mediaDevices: null },
    WebSocket: envOverrides.WebSocket,
    Event: class Event { constructor(type, init) { this.type = type; this.bubbles = !!(init && init.bubbles); } },
    AbortController,
    URL,
    Blob,
    Float32Array,
    Int16Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    Math,
    Date,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: envOverrides.fetch
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'v05/js/voice-input.js'), 'utf8'), ctx, { filename: 'v05/js/voice-input.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'v05/js/voice-settings-ui.js'), 'utf8'), ctx, { filename: 'v05/js/voice-settings-ui.js' });

  return { MH, FakeElement, toasts, navigated, winListeners, sandbox };
}

test('DSP helpers: continuous 48k->16k resampler and 16k WAV encoder produce valid PCM WAV', () => {
  const { MH } = loadVoiceScripts();
  const { createResampler, encodeWav16k, computeRms } = MH.voiceInput._internal;

  const resampler = createResampler(48000, 16000);
  const a = new Float32Array(480).fill(0.5);
  const b = new Float32Array(480).fill(0.5);
  const outA = resampler.push(a);
  const outB = resampler.push(b);
  assert.ok(outA.length + outB.length >= 318 && outA.length + outB.length <= 321);
  assert.ok(Math.abs(outA[0] - 0.5) < 1e-5);
  assert.ok(Math.abs(outB[outB.length - 1] - 0.5) < 1e-5);
  assert.ok(Math.abs(computeRms(outA) - 0.5) < 1e-5);

  for (const rate of [48000, 44100]) {
    const streaming = createResampler(rate, 16000);
    const ramp = Float32Array.from({ length: rate }, (_, i) => i / rate);
    const actual = [];
    for (let start = 0; start < ramp.length; start += 128) {
      actual.push(...streaming.push(ramp.subarray(start, start + 128)));
    }
    assert.equal(actual.length, 16000);
    assert.ok(actual.every((sample, i) => Math.abs(sample - i / 16000) < 1e-6));
  }

  const wav = encodeWav16k([new Float32Array([-1.5, 0, 0.5, 2.0])], 16000);
  assert.equal(wav.byteLength, 44 + 8);
  const view = new DataView(wav);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  assert.equal(riff, 'RIFF');
  assert.equal(wave, 'WAVE');
  assert.equal(view.getUint16(22, true), 1);       // mono
  assert.equal(view.getUint32(24, true), 16000);   // 16kHz
  assert.equal(view.getUint16(34, true), 16);      // 16-bit
  assert.equal(view.getInt16(44, true), -32768);   // clamped -1.5
  assert.equal(view.getInt16(46, true), 0);
  assert.equal(view.getInt16(50, true), 32767);    // clamped 2.0
});

test('Streaming segment composition and cursor-preserving live splice work cleanly', () => {
  const { MH } = loadVoiceScripts();
  const { composeSegments, applyLiveText, matchesShortcut } = MH.voiceInput._internal;

  const segs = new Map([
    [0, '帮 我 看 下 API 接 口'],
    [1, '然后重构 server']
  ]);
  const composed = composeSegments(segs);
  assert.equal(composed, '帮我看下 API 接口，然后重构 server');

  const anchor = { originalValue: '请看这里结束', start: 2, end: 4, prefix: '请看', suffix: '结束', liveEnd: 2 };
  const step1 = applyLiveText(anchor, '你好', false);
  assert.equal(step1.value, '请看你好结束');
  assert.equal(step1.caret, 4);
  const step2 = applyLiveText(anchor, '你好彗心', false);
  assert.equal(step2.value, '请看你好彗心结束');
  assert.equal(step2.caret, 6);

  assert.equal(matchesShortcut({ altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, key: 'v', code: 'KeyV' }, 'Alt+V'), true);
  assert.equal(matchesShortcut({ altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, key: 'v', isComposing: true }, 'Alt+V'), false);
  assert.equal(matchesShortcut({ altKey: false, ctrlKey: true, shiftKey: true, metaKey: false, key: 'V', code: 'KeyV' }, 'Ctrl+Shift+V'), true);
});

function mountVoiceFixture(t, overrides = {}) {
  const wsInstances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      wsInstances.push(this);
    }
    send(data) { this.sent.push(data); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen(); }
    text(text) { this.onmessage({ data: JSON.stringify({ segment: 0, text }) }); }
    close() { this.readyState = FakeWebSocket.CLOSED; if (this.onclose) this.onclose({ code: 1000 }); }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CLOSED = 3;

  let audioCb = null;
  let tracksStopped = 0;
  class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.state = 'running'; }
    createMediaStreamSource() {
      if (overrides.setupError) throw new Error('Audio setup failed');
      return { connect() {}, disconnect() {} };
    }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      const node = {
        connect() {},
        disconnect() {},
        set onaudioprocess(fn) { audioCb = fn; }
      };
      return node;
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }

  const fakeApi = {
    voice: {
      getConfig: async () => ({
        ok: true,
        config: { enabled: true, provider: 'sherpa-paraformer', triggerMode: 'toggle', shortcut: 'Alt+V', insertSpace: false },
        localStatus: { installed: true, runtimeInstalled: true, modelInstalled: true, running: true, port: 6006 }
      }),
      localStatus: async () => ({ ok: true, localStatus: { installed: true, running: true, port: 6006 } })
    }
  };

  Object.assign(fakeApi.voice, overrides.api);
  const env = loadVoiceScripts({
    api: fakeApi,
    WebSocket: FakeWebSocket,
    AudioContext: FakeAudioContext,
    navigator: {
      mediaDevices: {
        getUserMedia: overrides.getUserMedia || (async () => ({ getTracks: () => [{ stop: () => { tracksStopped++; } }] }))
      }
    }
  });

  const { MH, FakeElement } = env;
  const slot = new FakeElement('span');
  const barHost = new FakeElement('div');
  const input = new FakeElement('textarea');
  input.value = '前缀后缀';
  input.setSelectionRange(2, 2);

  const ctrl = MH.voiceInput.mount({ slotEl: slot, barHostEl: barHost, input });
  t.after(() => ctrl.destroy());
  return { ...env, ctrl, input, slot, barHost, wsInstances, FakeWebSocket,
    tracksStopped: () => tracksStopped,
    sendAudio: (samples) => audioCb({ inputBuffer: { getChannelData: () => samples } })
  };
}

test('Streaming Paraformer end-to-end: pre-connect PCM buffer, live partial update, Done flush and Esc rollback', async (t) => {
  const { ctrl, input, wsInstances, FakeWebSocket, tracksStopped, sendAudio, winListeners } = mountVoiceFixture(t);
  let inputEvents = 0;
  input.addEventListener('input', () => { inputEvents++; });
  await ctrl.start();

  assert.equal(wsInstances.length, 1);
  assert.equal(wsInstances[0].url, 'ws://127.0.0.1:8809/api/voice/stream');
  assert.equal(ctrl.getPhase(), 'connecting');

  // 模拟冷启动连接前就产生音频：应被缓冲并在 onopen 时立即补发
  const samples = new Float32Array(2048).fill(0.25);
  sendAudio(samples);
  assert.equal(wsInstances[0].sent.length, 0);

  wsInstances[0].readyState = FakeWebSocket.OPEN;
  wsInstances[0].onopen();
  assert.equal(ctrl.getPhase(), 'recording');
  assert.ok(wsInstances[0].sent.length >= 1, 'pre-connect PCM buffer must flush onopen');
  assert.ok(wsInstances[0].sent[0] instanceof ArrayBuffer);

  // 实时边说边逐字上屏
  wsInstances[0].onmessage({ data: JSON.stringify({ segment: 0, text: '你好' }) });
  assert.equal(input.value, '前缀你好后缀');
  wsInstances[0].onmessage({ data: JSON.stringify({ segment: 0, text: '你好彗心' }) });
  assert.equal(input.value, '前缀你好彗心后缀');
  wsInstances[0].onmessage({ data: JSON.stringify({ segment: 1, text: '离线流式' }) });
  assert.equal(input.value, '前缀你好彗心，离线流式后缀');

  // 完成录音：发送 "Done" 并在收到 "Done!" 后落盘
  const finishing = ctrl.finish();
  assert.equal(wsInstances[0].sent[wsInstances[0].sent.length - 1], 'Done');
  wsInstances[0].onmessage({ data: 'Done!' });
  await finishing;
  assert.equal(ctrl.getPhase(), 'idle');
  assert.equal(input.value, '前缀你好彗心，离线流式后缀');
  assert.equal(tracksStopped(), 1);
  assert.ok(inputEvents >= 1);

  // 再次开始录音，验证取消（Esc）完整回滚刚输入的实时文本
  input.setSelectionRange(input.value.length, input.value.length);
  const beforeCancel = input.value;
  await ctrl.start();
  wsInstances[1].readyState = FakeWebSocket.OPEN;
  wsInstances[1].onopen();
  wsInstances[1].onmessage({ data: JSON.stringify({ segment: 0, text: '误触的一句话' }) });
  assert.equal(input.value, beforeCancel + '误触的一句话');
  winListeners.get('keydown')[0]({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(ctrl.getPhase(), 'idle');
  assert.equal(input.value, beforeCancel);
  ctrl.destroy();
});

test('Release while the engine is cold stops capture and flushes all frames after the handshake', async (t) => {
  const { ctrl, input, wsInstances, sendAudio, tracksStopped } = mountVoiceFixture(t);
  await ctrl.start();
  const [socket] = wsInstances;
  for (let i = 0; i < 190; i++) sendAudio(new Float32Array(2048).fill((i + 1) / 256));
  sendAudio(new Float32Array(100).fill(0.8));
  const finished = ctrl.finish();
  assert.equal(tracksStopped(), 1);
  assert.equal(ctrl.getPhase(), 'flushing');
  assert.equal(socket.sent.length, 0);
  socket.open();
  assert.equal(socket.sent.length, 192);
  assert.equal(new Float32Array(socket.sent[0])[0], 1 / 256);
  assert.equal(socket.sent.at(-2).byteLength, 400);
  assert.equal(socket.sent.at(-1), 'Done');
  socket.text('短句');
  socket.onmessage({ data: 'Done!' });
  await finished;
  assert.equal(input.value, '前缀短句后缀');
  assert.equal(ctrl.getPhase(), 'idle');
});

test('Cancel or release while configuration is loading prevents late capture and duplicate starts', async (t) => {
  const gate = Promise.withResolvers();
  let requests = 0;
  const { ctrl, wsInstances } = mountVoiceFixture(t, {
    api: { getConfig: () => gate.promise },
    getUserMedia() { requests++; throw new Error('unexpected microphone request'); }
  });
  const first = ctrl.start();
  const second = ctrl.start();
  await ctrl.finish();
  gate.resolve({ config: {}, localStatus: { installed: true } });
  await Promise.all([first, second]);
  assert.equal(requests, 0);
  assert.equal(wsInstances.length, 0);
  assert.equal(ctrl.getPhase(), 'idle');
});

test('Late permission grants release only their own tracks and setup failures release the microphone', async (t) => {
  const pending = Promise.withResolvers();
  const stopped = [];
  const stream = id => ({ getTracks: () => [{ stop: () => stopped.push(id) }] });
  let calls = 0;
  const { ctrl, wsInstances } = mountVoiceFixture(t, {
    getUserMedia: async () => ++calls === 1 ? pending.promise : stream(2)
  });
  const first = ctrl.start();
  await new Promise(setImmediate);
  ctrl.cancel();
  await Promise.all([ctrl.start(), ctrl.start()]);
  assert.equal(calls, 2);
  pending.resolve(stream(1));
  await first;
  assert.deepEqual(stopped, [1]);
  assert.equal(wsInstances.length, 1);
  assert.equal(ctrl.getPhase(), 'connecting');
  ctrl.destroy();
  assert.deepEqual(stopped, [1, 2]);
  const failed = mountVoiceFixture(t, { setupError: true });
  await failed.ctrl.start();
  assert.equal(failed.ctrl.getPhase(), 'error');
  assert.equal(failed.tracksStopped(), 1);
});

test('User edits, send and cancel during a flush never revive or overwrite a draft', async (t) => {
  const { ctrl, input, wsInstances, tracksStopped } = mountVoiceFixture(t);
  await ctrl.start();
  wsInstances[0].open();
  wsInstances[0].text('听写');
  input.value = '手动修改';
  input.dispatchEvent({ type: 'input' });
  assert.equal(tracksStopped(), 1);
  assert.equal(input.value, '手动修改');
  await ctrl.start();
  wsInstances[1].open();
  wsInstances[1].text('新内容');
  const finishing = ctrl.finish();
  const before = input.value;
  ctrl.commitDraft();
  assert.equal(input.value, before);
  input.value = '';
  await finishing;
  ctrl.cancel();
  assert.equal(input.value, '');
  await ctrl.start();
  wsInstances[2].open();
  input.value = '发送后新草稿';
  wsInstances[2].text('迟到');
  assert.equal(input.value, '发送后新草稿');
  assert.equal(ctrl.getPhase(), 'idle');
});

test('A disconnect before Done! is surfaced and a cancelled flush cannot tear down the next capture', async (t) => {
  const { ctrl, wsInstances, tracksStopped } = mountVoiceFixture(t);
  await ctrl.start();
  wsInstances[0].open();
  wsInstances[0].text('部分');
  const first = ctrl.finish();
  wsInstances[0].close();
  await first;
  assert.equal(ctrl.getPhase(), 'error');
  await ctrl.start();
  const second = ctrl.finish();
  ctrl.cancel();
  await Promise.all([second, ctrl.start()]);
  assert.equal(ctrl.getPhase(), 'connecting');
  assert.equal(tracksStopped(), 2);
});

test('Handshake and finalization deadlines release resources and report incomplete recognition', async (t) => {
  const { ctrl, sandbox, wsInstances, tracksStopped, barHost } = mountVoiceFixture(t);
  const pending = new Map();
  sandbox.setTimeout = (fn, ms) => { pending.set(ms, fn); return ms; };
  sandbox.clearTimeout = id => pending.delete(id);
  await ctrl.start();
  const cold = ctrl.finish();
  pending.get(48000)();
  await cold;
  assert.equal(ctrl.getPhase(), 'error');
  assert.match(barHost.children[0].innerHTML, /启动超时/);
  assert.equal(wsInstances[0].readyState, 3);
  await ctrl.start();
  wsInstances[1].open();
  assert.equal(pending.size, 0);
  wsInstances[1].text('半句');
  const finishing = ctrl.finish();
  pending.get(10000)();
  await finishing;
  assert.equal(ctrl.getPhase(), 'error');
  assert.match(barHost.children[0].innerHTML, /不完整/);
  assert.equal(tracksStopped(), 2);
  assert.equal(pending.size, 0);
});

test('A failed status poll retries with backoff and stops after installation', async () => {
  const timers = [];
  let attempts = 0;
  const { MH, sandbox } = loadVoiceScripts({ api: { voice: { localStatus: async () => {
    if (++attempts === 1) throw new Error('transient timeout');
    return { localStatus: { installed: true } };
  } } } });
  sandbox.setTimeout = (callback, ms) => timers.push({ callback, ms });
  MH.voiceInput.setSnapshot({ localStatus: { installJob: { state: 'downloading' } } });
  const first = timers.shift();
  await first.callback();
  const retry = timers.shift();
  assert.ok(retry.ms > first.ms);
  await retry.callback();
  assert.equal(MH.voiceInput.getSnapshot().localStatus.installed, true);
  assert.equal(timers.length, 0);
});

test('Hold keyboard release while loading, focus loss and pointer cancellation never upload audio', async (t) => {
  const gate = Promise.withResolvers();
  const { ctrl, MH, winListeners, wsInstances, slot, tracksStopped } = mountVoiceFixture(t, {
    api: { getConfig: () => gate.promise }
  });
  const snapshot = { config: { triggerMode: 'hold' }, localStatus: { installed: false } };
  MH.voiceInput.setSnapshot(snapshot);
  const event = { key: 'v', altKey: true, preventDefault() {}, stopPropagation() {} };
  winListeners.get('keydown')[0](event);
  assert.equal(ctrl.getPhase(), 'preparing');
  winListeners.get('keyup')[0](event);
  gate.resolve({ ...snapshot, localStatus: { installed: true } });
  await new Promise(setImmediate);
  assert.equal(ctrl.getPhase(), 'idle');
  assert.equal(wsInstances.length, 0);
  winListeners.get('keydown')[0](event);
  await new Promise(setImmediate);
  winListeners.get('blur')[0]();
  assert.equal(ctrl.getPhase(), 'idle');
  const pointer = { pointerId: 7, button: 0, preventDefault() {} };
  slot.children[0].dispatchEvent({ ...pointer, type: 'pointerdown' });
  await new Promise(setImmediate);
  slot.children[0].dispatchEvent({ ...pointer, type: 'pointercancel' });
  assert.equal(ctrl.getPhase(), 'idle');
  assert.equal(tracksStopped(), 2);
  assert.ok(wsInstances.every(ws => !ws.sent.length));
});

test('Cloud transcriptions abort on draft edits, ignore late results and cannot follow a changed destination', async (t) => {
  const destination = id => ({ provider: 'openai-compat', openai: {
    preset: 'custom', baseUrl: 'https://example.org/v1', model: 'test', destinationId: id
  } });
  const uploaded = [];
  const result = Promise.withResolvers();
  const { ctrl, MH, sendAudio, input, barHost } = mountVoiceFixture(t, { api: {
    getConfig: async () => ({ config: destination('old'), localStatus: { installed: true } }),
    transcribe: async (_, options) => {
      uploaded.push(options);
      if (uploaded.length === 1) return result.promise;
      throw new Error('transient');
    }
  } });
  await ctrl.start();
  sendAudio(new Float32Array(2048).fill(0.25));
  const stale = ctrl.finish();
  input.value = '更新后的草稿';
  input.dispatchEvent({ type: 'input' });
  assert.equal(uploaded[0].signal.aborted, true);
  assert.equal(uploaded[0].destinationId, 'old');
  await ctrl.start();
  result.resolve({ text: '迟到的回执' });
  await stale;
  assert.equal(ctrl.getPhase(), 'recording');
  assert.equal(input.value, '更新后的草稿');
  sendAudio(new Float32Array(2048).fill(0.25));
  await ctrl.finish();
  assert.equal(ctrl.getPhase(), 'error');
  assert.match(barHost.children[0].innerHTML, /重试识别/);
  MH.voiceInput.setSnapshot({ config: destination('new') });
  assert.equal(ctrl.getPhase(), 'idle');
  assert.doesNotMatch(barHost.children[0].innerHTML, /重试识别/);
  assert.equal(uploaded.length, 2);
});

test('Both the main and standalone APIs use the original recording destination header', async () => {
  const { MH, sandbox } = loadVoiceScripts({ fetch: async (url, request) => {
    assert.equal(url, '/api/voice/transcribe');
    assert.equal(request.headers['X-Voice-Destination'], 'test-id');
    return { ok: true, json: async () => ({ text: 'ok' }) };
  } });
  await MH.voiceInput.api().transcribe(new ArrayBuffer(0), { destinationId: 'test-id' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'v05/js/api.js'), 'utf8'), sandbox);
  assert.equal(MH.voiceInput.api(), MH.api.voice);
  await MH.voiceInput.api().transcribe(new ArrayBuffer(0), { destinationId: 'test-id' });
});

test('Uninstalled local plugin transitions to install-needed CTA without throwing', async () => {
  let installCalled = 0;
  const fakeApi = {
    voice: {
      getConfig: async () => ({
        ok: true,
        config: { enabled: true, provider: 'sherpa-paraformer', triggerMode: 'toggle', shortcut: 'Alt+V' },
        localStatus: { installed: false, runtimeInstalled: false, modelInstalled: false, running: false }
      }),
      localInstall: async () => {
        installCalled++;
        return { ok: true, localStatus: { installed: false, installJob: { state: 'downloading', stageLabel: '下载运行库', percent: 20, downloadedBytes: 6000000, totalBytes: 30000000 } } };
      },
      localStatus: async () => ({ ok: true, localStatus: { installed: false, installJob: { state: 'idle' } } })
    }
  };
  const { MH, FakeElement } = loadVoiceScripts({ api: fakeApi });
  const slot = new FakeElement('span');
  const barHost = new FakeElement('div');
  const input = new FakeElement('textarea');
  const ctrl = MH.voiceInput.mount({ slotEl: slot, barHostEl: barHost, input });
  await ctrl.start();
  assert.equal(ctrl.getPhase(), 'install-needed');
  assert.match(barHost.children[0].innerHTML, /一键下载安装/);
  await MH.voiceInput.triggerLocalInstall();
  assert.equal(installCalled, 1);
  ctrl.destroy();
});

test('Voice settings UI render() returns a deterministic static shell so SSE repaints never detach mounted controls', () => {
  const { MH } = loadVoiceScripts();
  const html1 = MH.voiceSettingsUI.render();
  const html2 = MH.voiceSettingsUI.render();
  assert.equal(html1, html2);
  assert.match(html1, /data-voice-settings-root/);
  assert.match(html1, /data-vs-dynamic/);
  assert.match(html1, /data-vs-test-input/);
});

test('OpenAI-compat batch mode caches WAV on failure and succeeds cleanly on retry', async () => {
  let audioCb = null;
  let transcribeAttempts = 0;
  class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.state = 'running'; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      return {
        connect() {},
        disconnect() {},
        set onaudioprocess(fn) { audioCb = fn; }
      };
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }

  const fakeApi = {
    voice: {
      getConfig: async () => ({
        ok: true,
        config: {
          enabled: true,
          provider: 'openai-compat',
          triggerMode: 'toggle',
          shortcut: 'Alt+V',
          language: 'zh',
          prompt: 'Huixin',
          openai: { preset: 'siliconflow', baseUrl: 'https://api.siliconflow.cn/v1', model: 'FunAudioLLM/SenseVoiceSmall', hasApiKey: true, destinationId: 'saved-id' }
        },
        localStatus: { installed: false }
      }),
      transcribe: async (wavBuf, options) => {
        assert.equal(options.destinationId, 'saved-id');
        assert.ok(wavBuf instanceof ArrayBuffer);
        assert.ok(wavBuf.byteLength > 44);
        transcribeAttempts++;
        if (transcribeAttempts === 1) throw new Error('临时限流');
        return { ok: true, text: '重试成功上屏' };
      }
    }
  };

  const { MH, FakeElement } = loadVoiceScripts({
    api: fakeApi,
    AudioContext: FakeAudioContext,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] })
      }
    }
  });

  const slot = new FakeElement('span');
  const barHost = new FakeElement('div');
  const input = new FakeElement('textarea');
  input.value = '内容：';
  input.setSelectionRange(3, 3);

  const ctrl = MH.voiceInput.mount({ slotEl: slot, barHostEl: barHost, input });
  await ctrl.start();
  assert.equal(ctrl.getPhase(), 'recording');
  audioCb({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.3) } });
  await ctrl.finish();

  assert.equal(ctrl.getPhase(), 'error');
  assert.match(barHost.children[0].innerHTML, /重试识别/);

  // 触发重试按钮点击
  const fakeRetryBtn = { dataset: { voiceAct: 'retry' }, disabled: false, closest: () => fakeRetryBtn };
  barHost.children[0].dispatchEvent({ type: 'click', target: fakeRetryBtn, preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  assert.equal(transcribeAttempts, 2);
  assert.equal(ctrl.getPhase(), 'idle');
  assert.equal(input.value, '内容：重试成功上屏');
  ctrl.destroy();
});

test('Desktop main.cjs permission guard allows same-origin audio only and rejects camera or cross-origin', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop/main.cjs'), 'utf8');
  const origin = 'http://127.0.0.1:8809';
  const external = 'https://example.org/';
  let onRequest, onCheck;
  const wc = { getURL: () => origin + '/', session: {
    setPermissionRequestHandler(fn) { onRequest = fn; },
    setPermissionCheckHandler(fn) { onCheck = fn; }
  } };
  const guard = src.slice(src.indexOf('  const mainSes ='), src.indexOf('  if (typeof win.webContents.setWindowOpenHandler'));
  const sameOrigin = src.slice(src.indexOf('const sameOrigin ='), src.indexOf('const shotPath ='));
  vm.runInNewContext(sameOrigin + guard, { URL, origin, win: { webContents: wc } });
  function request(sender, details) {
    const replies = [];
    onRequest(sender, 'media', granted => replies.push(granted), details);
    assert.equal(replies.length, 1);
    return replies[0];
  }
  const audio = { isMainFrame: true, mediaTypes: ['audio'], requestingUrl: origin + '/#/settings/voice' };
  const check = { isMainFrame: true, mediaType: 'audio' };
  assert.equal(request(wc, audio), true);
  assert.equal(request(wc, { ...audio, requestingUrl: undefined, securityOrigin: origin }), true);
  assert.equal(onCheck(wc, 'media', origin, check), true);
  for (const sender of [null, { ...wc }]) {
    assert.equal(request(sender, audio), false);
    assert.equal(onCheck(sender, 'media', origin, check), false);
  }
  for (const mediaTypes of [undefined, [], ['video'], ['audio', 'video']]) {
    assert.equal(request(wc, { ...audio, mediaTypes }), false);
  }
  for (const mediaType of [undefined, 'video', 'unknown']) {
    assert.equal(onCheck(wc, 'media', origin, { ...check, mediaType }), false);
  }
  assert.equal(request(wc, { ...audio, isMainFrame: false }), false);
  assert.equal(request(wc, { ...audio, isMainFrame: undefined }), false);
  assert.equal(request(wc, { ...audio, requestingUrl: undefined }), false);
  assert.equal(request(wc, { ...audio, requestingUrl: external }), false);
  assert.equal(request(wc, { ...audio, securityOrigin: external }), false);
  assert.equal(onCheck(wc, 'media', origin, { ...check, embeddingOrigin: external }), false);
  assert.equal(onCheck(wc, 'media', origin, { ...check, isMainFrame: false }), false);
  assert.equal(onCheck(wc, 'media', origin, { ...check, isMainFrame: undefined }), false);
  assert.equal(onCheck(wc, 'media', external, check), false);
});

test('Active voice dictation uses inline reactive sound-wave pill with zero top banner and reacts to audio + live text', async (t) => {
  let layoutChanges = 0;
  const wsInstances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.sent = [];
      wsInstances.push(this);
    }
    send(data) { this.sent.push(data); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen(); }
    text(text) { this.onmessage({ data: JSON.stringify({ segment: 0, text }) }); }
    close() { this.readyState = FakeWebSocket.CLOSED; if (this.onclose) this.onclose({ code: 1000 }); }
  }
  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CLOSED = 3;

  let audioCb = null;
  class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.state = 'running'; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createScriptProcessor() {
      return {
        connect() {},
        disconnect() {},
        set onaudioprocess(fn) { audioCb = fn; }
      };
    }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }

  const env = loadVoiceScripts({
    api: {
      voice: {
        getConfig: async () => ({
          ok: true,
          config: { enabled: true, provider: 'sherpa-paraformer', triggerMode: 'toggle', shortcut: 'Alt+V', insertSpace: false },
          localStatus: { installed: true, runtimeInstalled: true, modelInstalled: true, running: false, port: 6006 }
        }),
        localStatus: async () => ({ ok: true, localStatus: { installed: true, running: true, port: 6006 } })
      }
    },
    WebSocket: FakeWebSocket,
    AudioContext: FakeAudioContext,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] })
      }
    }
  });

  const { MH, FakeElement } = env;
  const { extractWaveLevels } = MH.voiceInput._internal;
  const quietLevels = extractWaveLevels(new Float32Array(1024).fill(0.0005), 0.0005, null);
  const loudSamples = Float32Array.from({ length: 1024 }, (_, i) => Math.sin(i * 0.25) * 0.32);
  const loudLevels = extractWaveLevels(loudSamples, 0.22, null);
  assert.equal(quietLevels.length, 5);
  assert.equal(loudLevels.length, 5);
  assert.ok(quietLevels.every((v) => v < 0.05), 'silence should produce near-zero wave levels');
  assert.ok(loudLevels[2] > 0.5 && loudLevels[2] > quietLevels[2], 'speech energy should drive higher wave levels');

  const slot = new FakeElement('span');
  const barHost = new FakeElement('div');
  const input = new FakeElement('textarea');
  const ctrl = MH.voiceInput.mount({
    slotEl: slot,
    barHostEl: barHost,
    input,
    onLayoutChange: () => { layoutChanges++; }
  });
  t.after(() => ctrl.destroy());

  const btn = slot.children[0];
  const barEl = barHost.children[0];
  assert.equal(btn.classList.contains('is-active'), false);
  assert.equal(barEl.hidden, true);

  await ctrl.start();
  assert.equal(ctrl.getPhase(), 'connecting');
  assert.equal(barEl.hidden, true, 'no horizontal bar during connecting');
  assert.equal(barEl.innerHTML, '');
  assert.equal(btn.classList.contains('is-active'), true);
  assert.equal(layoutChanges, 1);
  const waveWrap = btn.children.find((c) => c.classList.contains('cmp-voice-wave'));
  const statusEl = btn.children.find((c) => c.classList.contains('cmp-voice-status'));
  assert.ok(waveWrap && waveWrap.children.length === 5, 'active pill renders 5 wave bars');
  assert.equal(statusEl.textContent, '加载中…');

  wsInstances[0].open();
  assert.equal(ctrl.getPhase(), 'recording');
  assert.equal(barEl.hidden, true, 'no horizontal bar during recording');
  assert.equal(statusEl.textContent, '聆听中');

  const scaleOf = (node) => {
    const m = /scaleY\(([\d.]+)\)/.exec(String(node.style.transform || ''));
    return m ? Number(m[1]) : 0;
  };
  const beforeCenter = scaleOf(waveWrap.children[2]);

  // 发送可听语音 PCM，声波柱高度与 is-speaking 必须实时响应
  audioCb({ inputBuffer: { getChannelData: () => loudSamples } });
  const afterCenter = scaleOf(waveWrap.children[2]);
  assert.ok(afterCenter > beforeCenter + 0.15, `expected wave bar to rise (${beforeCenter} -> ${afterCenter})`);
  assert.equal(btn.classList.contains('is-speaking'), true);
  assert.ok(Number(btn.dataset.voiceLevel) > 0.2);

  // 实时文字上屏：文案从「聆听中」切到「识别中」，依然无顶部横幅
  wsInstances[0].text('你好彗心');
  assert.equal(input.value, '你好彗心');
  assert.equal(statusEl.textContent, '识别中');
  assert.equal(barEl.hidden, true, 'no horizontal bar during live recognition');

  const finishing = ctrl.finish();
  assert.equal(ctrl.getPhase(), 'flushing');
  assert.equal(statusEl.textContent, '收尾中');
  assert.equal(barEl.hidden, true, 'no horizontal bar during flushing');

  wsInstances[0].onmessage({ data: 'Done!' });
  await finishing;
  assert.equal(ctrl.getPhase(), 'idle');
  assert.equal(btn.classList.contains('is-active'), false);
  assert.equal(btn.classList.contains('is-speaking'), false);
  assert.equal(barEl.hidden, true);
  assert.equal(layoutChanges, 2);
});

test('Voice error without barHostEl falls back to actionable toast instead of silent failure', async (t) => {
  const toasts = [];
  const env = loadVoiceScripts({
    api: {
      voice: {
        getConfig: async () => ({
          ok: true,
          config: { enabled: true, provider: 'sherpa-paraformer', triggerMode: 'toggle', shortcut: 'Alt+V' },
          localStatus: { installed: true, runtimeInstalled: true, modelInstalled: true, running: true }
        })
      }
    },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          const e = new Error('Permission denied');
          e.name = 'NotAllowedError';
          throw e;
        }
      }
    }
  });
  env.MH.toast = (msg, opts) => toasts.push({ msg, opts });
  const slot = new env.FakeElement('span');
  const input = new env.FakeElement('textarea');
  const ctrl = env.MH.voiceInput.mount({ slotEl: slot, input });
  t.after(() => ctrl.destroy());

  await ctrl.start();
  assert.equal(ctrl.getPhase(), 'error');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].msg, /麦克风权限被拒绝/);
  assert.equal(toasts[0].opts.action.label, '前往设置配置语音');
  toasts[0].opts.action.run();
  assert.deepEqual(env.navigated, ['#/settings/voice']);
});

test('Incomplete managed voice plugin shows one-click repair download in both composer bar and settings UI', async (t) => {
  let installCalls = 0;
  const partialStatus = {
    installed: false,
    managedInstalled: true,
    managedIncomplete: true,
    usingCustomPaths: false,
    platformSupported: true,
    runtimeInstalled: false,
    modelInstalled: true,
    diskBytes: 246492205,
    installDir: 'H:\\HuixinData\\data\\voice\\sherpa-paraformer',
    running: false,
    installJob: null,
    lastError: ''
  };
  const fakeApi = {
    voice: {
      getConfig: async () => ({
        ok: true,
        config: {
          enabled: true,
          provider: 'sherpa-paraformer',
          triggerMode: 'toggle',
          shortcut: 'Alt+V',
          local: { mirror: 'auto', numThreads: 2, idleShutdownMinutes: 10, customBinaryPath: '', customModelDir: '' },
          openai: { preset: 'siliconflow', baseUrl: '', model: '' }
        },
        localStatus: partialStatus
      }),
      localInstall: async () => {
        installCalls++;
        return {
          ok: true,
          localStatus: {
            ...partialStatus,
            installJob: {
              state: 'downloading',
              stageLabel: '补齐下载 sherpa-onnx v2.0.4 运行库',
              percent: 42,
              downloadedBytes: 13600000,
              totalBytes: 32427158
            }
          }
        };
      },
      localStatus: async () => ({ ok: true, localStatus: partialStatus })
    }
  };

  // 1. Composer mic click enters install-needed with 一键修复下载 (~31 MB) instead of dead-end error
  const env = loadVoiceScripts({ api: fakeApi });
  const slot = new env.FakeElement('span');
  const barHost = new env.FakeElement('div');
  const input = new env.FakeElement('textarea');
  const ctrl = env.MH.voiceInput.mount({ slotEl: slot, barHostEl: barHost, input });
  t.after(() => ctrl.destroy());

  await ctrl.start();
  assert.equal(ctrl.getPhase(), 'install-needed');
  assert.match(barHost.children[0].innerHTML, /一键修复下载/);
  assert.match(barHost.children[0].innerHTML, /约 31 MB/);

  // 2. Settings UI shows 文件不完整 badge, missing runtime hint, and 一键修复下载（约 31 MB） button
  const settings = env.MH.createVoiceSettingsUI();
  const root = new env.FakeElement('section');
  root.setAttribute('data-voice-settings-root', '');
  const dyn = new env.FakeElement('div');
  dyn.setAttribute('data-vs-dynamic', '');
  root.appendChild(dyn);
  root.matches = (sel) => sel === '[data-voice-settings-root]';
  root.querySelector = (sel) => (sel === '[data-vs-dynamic]' ? dyn : null);
  const unmount = settings.mount(root);
  t.after(() => unmount());
  await new Promise((r) => setTimeout(r, 20));

  assert.match(dyn.innerHTML, /文件不完整/);
  assert.match(dyn.innerHTML, /data-vs-act="local-install"/);
  assert.match(dyn.innerHTML, /一键修复下载（约 31 MB）/);
  assert.match(dyn.innerHTML, /onnxruntime\.dll/);

  // 3. Triggering repair updates UI into live progress bar
  await env.MH.voiceInput.triggerLocalInstall('auto');
  assert.equal(installCalls, 1);
  assert.match(dyn.innerHTML, /vs-progress-wrap/);
  assert.match(dyn.innerHTML, /42%/);
  assert.match(barHost.children[0].innerHTML, /42%/);
});
