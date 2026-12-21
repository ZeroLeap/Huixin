'use strict';

// Deliberate allowlist: the legacy wildcard suite contains tests that scan real
// credentials and write to user skill directories. Never substitute a wildcard.
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const root = process.env.MH_RELAY_TEST_ROOT
  ? path.resolve(process.env.MH_RELAY_TEST_ROOT)
  : path.resolve(__dirname, '..');
const tests = [
  'app/tests/backend-v05-http.test.js',
  'app/tests/workflow-parallel.test.js',
  'app/tests/workflow-public.test.js',
  'app/tests/queue-reasons.test.js',
  'app/tests/approval-decision-reasons.test.js',
  'app/tests/models-cache.test.js',
  'app/tests/native-models-cache.test.js',
  'app/tests/harnesses-async.test.js',
  'app/tests/engine-discovery.test.js',
  'app/tests/discovery-review.test.js',
  'app/tests/store-activity.test.js',
  'app/tests/protocol-capabilities.test.js',
  'app/tests/native-agent-projection.test.js',
  'app/tests/user-input.test.js',
  'app/tests/runtime-recovery.test.js',
  'app/tests/acp-content-compatibility.test.js',
  'probes/tests/resolve-cli-async.test.js',
  'probes/tests/cleanup-redact-exit.test.js',
  'probes/tests/harness-lifecycle.test.js',
];
for (const test of tests) {
  if (!fs.existsSync(path.join(root, test))) {
    throw new Error(`缺少测试文件 ${test}，请检查工作目录或指定 MH_RELAY_TEST_ROOT。`);
  }
}
const result = spawnSync(process.execPath,
  ['--test', '--test-isolation=none', '--test-reporter=tap', ...tests],
  { cwd: root, stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status === null ? 1 : result.status;
