'use strict';

const http = require('node:http');
const { randomBytes } = require('node:crypto');

// Keep the host secret and command stream entirely in the main process.
// Node http does not use a renderer cookie jar or follow redirects.
function createBrowserHost({ electron, win, serverOrigin, notify,
  createBrowserViews = require('./browser-views.cjs').createBrowserViews,
  makeDriver = require('./browser-driver.cjs').makeDriver }) {
  const endpoint = new URL(serverOrigin);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' ||
      endpoint.username || endpoint.password || endpoint.port === '0' ||
      endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
    throw Error('MH_LOOPBACK_ORIGIN_REQUIRED');
  }
  endpoint.pathname = '/api/desktop/browser-bridge';
  const token = randomBytes(32).toString('hex');
  const pending = new Set();
  let closed = false, retryTimer, views, epoch, failures = 0;

  function post(body) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request(endpoint, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
        'X-MH-Browser-Host': token,
      } }, res => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Object.assign(Error('Browser host unavailable'), { status: res.statusCode }));
          return;
        }
        let size = 0;
        const chunks = [];
        res.on('data', chunk => {
          if ((size += chunk.length) > 2 * 1024 * 1024) res.destroy(Error('Browser command too large'));
          else chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch (err) { reject(err); }
        });
      });
      pending.add(req);
      const timeout = body.op === 'poll' ? 30000 : body.op === 'detach' ? 800 : 6000;
      const timer = setTimeout(() => req.destroy(Error('Browser bridge timeout')), timeout);
      req.once('error', reject);
      req.once('close', () => { pending.delete(req); clearTimeout(timer); });
      req.end(data);
    });
  }

  function reset() {
    const old = views;
    views = null;
    return old?.dispose();
  }

  async function publish(owner, body, event) {
    if (closed || views !== owner) return;
    try {
      await post(body);
      if (!closed && views === owner && event) {
        const { sessionId, generation, action, stopRequested } = event;
        notify?.({ sessionId, generation, action, ...(stopRequested ? { stopRequested: true } : {}) });
      }
    } catch (err) {
      if (closed || views !== owner) return;
      if (err.status === 410) reset();
      // Never replay a command on ambiguous delivery. Backend expires its own request.
      else if (err.status !== 409) console.warn('[browser-host] update failed', err.status || err.code || 'transport');
    }
  }

  function openViews() {
    const owner = createBrowserViews({ electron, win, serverOrigin, makeDriver,
      onState(event) {
        const { sessionId, generation, ...state } = event;
        void publish(owner, { op: 'state', sessionId, generation, state }, event);
      },
    });
    return owner;
  }

  async function execute(owner, command) {
    const body = { op: 'result', id: command.id };
    try {
      const { result, state } = await owner.run(command);
      body.result = result;
      body.state = state;
    } catch (err) {
      body.error = String(err.message || '浏览器操作失败').slice(0, 512);
    }
    await publish(owner, body, command);
  }

  async function poll() {
    while (!closed) {
      try {
        const reply = await post({ op: 'poll' });
        if (closed) return;
        if (!Array.isArray(reply?.commands)) throw Error('Invalid browser command stream');
        if (epoch !== reply.epoch) {
          reset();
          epoch = reply.epoch;
        }
        if (!views) views = openViews();
        failures = 0;
        // Keep polling during navigation so stopAI can abort an in-flight operation.
        for (const command of reply.commands) {
          if (command?.id) void execute(views, command);
        }
      } catch (err) {
        if (closed) return;
        if (err.status === 410 || err.status === 409) reset();
        retryTimer = setTimeout(poll, Math.min(10000, 500 * 2 ** failures++));
        return;
      }
    }
  }
  void poll();
  return {
    layout(box) {
      if (box?.visible && (![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
          !box.sessionId || !box.generation)) return;
      views?.layout(box);
    },
    isFocused: () => !!views?.isFocused(),
    dispose() {
      if (closed) return Promise.resolve();
      closed = true;
      clearTimeout(retryTimer);
      for (const req of pending) req.destroy(Error('Browser host closed'));
      const flushed = Promise.resolve(reset()).catch(() => {});
      const detached = post({ op: 'detach' }).catch(err => {
        if (!err.status) console.warn('[browser-host] detach failed', err.code || 'transport');
      });
      return Promise.all([flushed, detached]).then(() => {});
    },
  };
}

module.exports = { createBrowserHost };
