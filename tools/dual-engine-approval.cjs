'use strict';

// Helpers for the synthetic approval fixture. No command runs here.
const path = require('node:path');

const trustedReadShells = new Set([
  'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',
  'C:/Program Files/PowerShell/7/pwsh.exe',
  'C:/Users/fixture/.cache/codex-runtimes/codex-primary-runtime/dependencies/native/powershell/pwsh.exe',
].map(file => path.win32.resolve(file).toLowerCase()));
function isArtifactReadCommand(command) {
  // A matching basename is not executable identity. Accept only this exact read
  // and explicitly known shell paths; reject PATH lookups and interpolation.
  const value = String(command || '').trim();
  const read = /^Get-Content\s+-LiteralPath\s+initial\.txt\s+-Raw$/i;
  if (read.test(value)) return true;
  if (/[$`]/.test(value)) return false;
  const wrapper = /^(?:&\s+)?(?:"([^"\r\n]+)"|'([^'\r\n]+)')(?:\s+-(?:NoProfile|NoLogo|NonInteractive))*\s+-Command\s+(?:"([^"\r\n]+)"|'([^'\r\n]+)')$/i.exec(value);
  return Boolean(wrapper && trustedReadShells.has(path.win32.resolve(wrapper[1] || wrapper[2]).toLowerCase())
    && read.test(wrapper[3] || wrapper[4]));
}

function nativeApprovalHandler(onApproval, cwd, scopes) {
  return req => {
    const params = req.params || {};
    scopes.set(`${params.threadId || ''}:${req.id}`, {
      commandRequest: req.method === 'item/commandExecution/requestApproval',
      cwdMatchesProject: typeof params.cwd === 'string' && path.resolve(params.cwd) === path.resolve(cwd),
    });
    return onApproval(req);
  };
}

function isExpectedNativeReadApproval(card, scope) {
  return Boolean(card.protocol === 'codex' && card.action === '执行命令'
    && scope?.commandRequest && scope?.cwdMatchesProject && isArtifactReadCommand(card.command)
    && card.decisions?.includes('allow_once'));
}

module.exports = { isArtifactReadCommand, nativeApprovalHandler, isExpectedNativeReadApproval };
