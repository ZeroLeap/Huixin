'use strict';
// Runs deterministic hotfix tests only; no provider credentials or model calls.
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const tests=[
'app/tests/pi-images.test.js','app/tests/pi-live-permissions.test.js','app/tests/pi-model-metadata.test.js',
'app/tests/model-sources.test.js','app/tests/dual-engine-core.test.js','app/tests/session-metadata-contract.test.js',
'app/tests/settings-capabilities.test.js','app/tests/message-result.test.js',
'probes/tests/pi-sdk.test.js','probes/tests/pi-images.test.js','probes/tests/pi-runtime-hotfix-wire.test.js',
 'tools/pi-image-ui.test.cjs','tools/dual-engine-ui.test.cjs','tools/model-sources-ui.test.cjs','tools/recovery-ui.test.cjs'];
const cwd=path.resolve(__dirname,'..');
for(const args of [['--test','--test-concurrency=4',...tests],['--test','--test-name-pattern=manual native to Pi handoff','app/tests/commands-handoff-contract.test.js']]){
 const result=spawnSync(process.execPath,args,{cwd,stdio:'inherit',env:process.env,timeout:180000});
 if(result.error){console.error(result.error.message);process.exitCode=1;break;}
 if(result.status!==0){process.exitCode=result.status||1;break;}
}
