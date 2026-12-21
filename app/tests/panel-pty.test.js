"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { openPanelPty, canUsePanelPty } = require("../lib/panel-pty");

async function waitFor(predicate, diagnostic = () => "") {
  const end = Date.now() + 8000;
  while (Date.now() < end) {
    if (predicate()) return;
    await delay(25);
  }
  assert.fail("Timed out waiting for the synthetic terminal client. " + diagnostic());
}

test("Windows PTY provides a real console, preserves argv, accepts raw keys and resizes", {
  skip: !canUsePanelPty(), timeout: 35000,
}, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "mh-panel-pty-"));
  let pty;
  t.after(async () => {
    await pty?.close();
    await fs.rmdir(cwd);
  });
  let output = "", exited;
  const code = [
    "console.log('ready-' + process.stdin.isTTY + '-' + process.stdout.isTTY + '-' + process.stdout.columns);",
    "console.log(Buffer.from(process.argv[1]).toString('hex'));",
    "process.stdin.setRawMode(true);",
    "process.stdin.on('data', b => { const screen = new (require('node:tty').WriteStream)(1); console.log('key-' + b.toString('hex') + '-' + screen.columns + '-' + screen.rows); if(b.toString()==='q')process.exit(7); });",
  ].join("\n");
  const arg = '多 字 "x" \\';
  pty = await openPanelPty({
    executable: process.execPath, cwd, args: ["-e", code, arg], cols: 105, rows: 29,
    onData: bytes => { output += bytes.toString(); }, onExit: event => { exited = event; },
  });
  await waitFor(() => output.includes("ready-true-true-105") && output.includes(Buffer.from(arg).toString("hex")), () => JSON.stringify(output));
  await pty.resize(83, 24);
  await pty.write("x");
  await waitFor(() => output.includes("key-78-83-24"), () => JSON.stringify(output));
  await pty.write("q");
  await waitFor(() => exited, () => JSON.stringify(output));
  assert.equal(exited.code, 7);
});

test("closing a Windows PTY terminates descendants, including detached console clients", {
  skip: !canUsePanelPty(), timeout: 35000,
}, async t => {
  let output = "";
  const code = "const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',windowsHide:true});console.log('descendant='+child.pid+';');setInterval(()=>{},1000);";
  const pty = await openPanelPty({ executable: process.execPath, cwd: __dirname, args: ["-e", code], onData: b => { output += b.toString(); } });
  t.after(() => pty.close());
  await waitFor(() => /descendant=\d+;/.test(output));
  const pid = Number(/descendant=(\d+);/.exec(output)[1]);
  await pty.close();
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === "ESRCH"; } });
  await assert.rejects(pty.write("x"), { code: "PTY_UNAVAILABLE" });
});

test("invalid console targets fail before open is acknowledged", { skip: !canUsePanelPty(), timeout: 35000 }, async () => {
  await assert.rejects(openPanelPty({ executable: path.join(__dirname, "no-test-terminal.exe"), cwd: __dirname }), { code: "PTY_UNAVAILABLE" });
});
