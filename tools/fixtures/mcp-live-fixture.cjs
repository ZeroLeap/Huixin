'use strict';

// Real stdio MCP fixture for integration testing. No filesystem access, outbound
// requests, secrets, or shell execution. Only JSON-RPC messages go to stdout.
// Protocol reference: https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation
const readline = require('node:readline');
const markerArg = process.argv.find((arg) => arg.startsWith('--marker='));
const marker = markerArg ? markerArg.slice(9) : 'MH_LOCAL_MCP_FIXTURE_OK';
if (!/^MH_[A-Z0-9_]{1,100}$/i.test(marker)) process.exit(2);
const versions = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const pending = new Map();
let clientCapabilities = {};
let nextId = 0;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const result = (id, value) => send({ id, result: value });
const error = (id, code, message) => send({ id, error: { code, message } });
const toolResult = (value, isError = false) => ({ content: [{ type: 'text', text: value }], isError });

function elicitation() {
  const declared = clientCapabilities.elicitation;
  if (!declared || (Object.keys(declared).length && !Object.prototype.hasOwnProperty.call(declared, 'form'))) {
    return Promise.resolve({ action: 'unsupported' });
  }
  return new Promise((resolve) => {
    const id = 'mh-elicit-' + (++nextId);
    const timer = setTimeout(() => { pending.delete(id); resolve({ action: 'timeout' }); }, 30000);
    pending.set(id, { resolve, timer });
    send({ id, method: 'elicitation/create', params: {
      mode: 'form', message: 'MH isolated fixture: choose a non-sensitive test value.',
      requestedSchema: { type: 'object', properties: {
        choice: { type: 'string', title: 'Test choice', enum: ['continue', 'stop'] },
      }, required: ['choice'] },
    } });
  });
}

async function dispatch(message) {
  if (!message || typeof message !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(message, 'id') && !message.method) {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    waiter.resolve(message.result || { action: 'error' });
    return;
  }
  if (message.id === undefined) return;
  const params = message.params || {};
  if (message.method === 'initialize') {
    clientCapabilities = params.capabilities || {};
    return result(message.id, { protocolVersion: versions.has(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
      capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'mh-live-fixture', version: '1.0.0' } });
  }
  if (message.method === 'ping') return result(message.id, {});
  if (message.method === 'tools/list') return result(message.id, { tools: [
    { name: 'marker', description: 'Returns one synthetic local verification marker. No side effects.', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
    { name: 'ask_choice', description: 'Requests a non-sensitive test choice via MCP form elicitation and returns a synthetic marker. No side effects.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  ] });
  if (message.method === 'tools/call') {
    if (params.arguments != null && (typeof params.arguments !== 'object' || Array.isArray(params.arguments) || Object.keys(params.arguments).length)) {
      return error(message.id, -32602, 'Fixture tools accept no arguments');
    }
    if (params.name === 'marker') return result(message.id, toolResult(marker));
    if (params.name === 'ask_choice') {
      const answer = await elicitation();
      if (answer.action === 'accept' && answer.content?.choice === 'continue') return result(message.id, toolResult(marker + '_FORM_ACCEPTED'));
      return result(message.id, toolResult('MH_FORM_NOT_ACCEPTED', true));
    }
    return error(message.id, -32602, 'Unknown fixture tool');
  }
  if (message.method === 'resources/list') return result(message.id, { resources: [] });
  if (message.method === 'prompts/list') return result(message.id, { prompts: [] });
  return error(message.id, -32601, 'Unsupported fixture method');
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  if (line.length > 1024 * 1024) return;
  let message;
  try { message = JSON.parse(line); } catch (_) { error(null, -32700, 'Invalid JSON'); return; }
  dispatch(message).catch(() => error(message.id ?? null, -32603, 'Fixture request failed'));
});
input.on('close', () => { for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.resolve({ action: 'cancel' }); } pending.clear(); });
