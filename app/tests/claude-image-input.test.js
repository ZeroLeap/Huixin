"use strict";

// Offline only: the sole real child is this file's inline Node stdio fixture.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ClaudeSession } = require("../lib/claude-acp-shim");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJXcAAAAASUVORK5CYII=", "base64");
const JPEG = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
const WEBP = Buffer.from("524946460400000057454250", "hex");
const image = (bytes = PNG, mimeType = "image/png") => ({ type: "image", data: bytes.toString("base64"), mimeType });

test("ACP initialize advertises implemented image transport without spawning a native CLI", { timeout: 10000 }, async t => {
  const script = `require('node:child_process').spawn=()=>{throw new Error('NO_NATIVE_CLI')};require(${JSON.stringify(require.resolve('../lib/claude-acp-shim'))}).runStdio();`;
  const child = spawn(process.execPath, ["-e", script], {cwd:os.tmpdir(),env:{SystemRoot:process.env.SystemRoot || ""},windowsHide:true,stdio:["pipe","pipe","pipe"]});
  t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill(); });
  let output = "", errors = "";
  child.stdout.on("data", bytes => output += bytes);
  child.stderr.on("data", bytes => errors += bytes);
  const exited = once(child, "exit");
  child.stdin.end(JSON.stringify({jsonrpc:"2.0",id:1,method:"initialize",params:{protocolVersion:1}}) + "\n");
  assert.equal((await exited)[0], 0, errors);
  const response = JSON.parse(output);
  assert.equal(response.result.agentCapabilities.promptCapabilities.image, true);
  assert.equal(response.result.agentCapabilities.promptCapabilities.embeddedContext, false);
});

function memorySession(t) {
  const writes = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.kill = () => {};
  child.stdin.on("data", bytes => writes.push(JSON.parse(bytes.toString())));
  const session = new ClaudeSession({ turnTimeout: 1000 }); session.child = child;
  t.after(() => session.close());
  return { session, writes };
}

test("Claude maps ACP image bytes to native base64 source and preserves text order", async t => {
  const { session, writes } = memorySession(t);
  const blocks = [{ type: "text", text: "图片\nfirst", ignored: "do not forward" }, image(), image(JPEG, "image/jpeg"), image(WEBP, "image/webp"), { type: "text", text: "last" }];
  const pending = session.prompt(blocks);
  // Observe rejection now as well, so the red test leaves no unhandled promise.
  pending.catch(() => {});
  assert.equal(writes.length, 1, "a supported image turn reaches the native stdin");
  assert.deepEqual(writes[0].message.content, [
    { type: "text", text: "图片\nfirst" },
    ...blocks.slice(1, 4).map(b => ({ type: "image", source: { type: "base64", media_type: b.mimeType, data: b.data } })),
    { type: "text", text: "last" },
  ]);
  session.receive({ type: "result", subtype: "success" });
  assert.equal((await pending).stopReason, "end_turn");
  assert.equal(blocks[1].source, undefined, "input objects are not mutated");
});

test("invalid or unsupported blocks reject the whole turn before any native write", async t => {
  const { session, writes } = memorySession(t);
  const oversized = Buffer.alloc(4 * 1024 * 1024 + 1); PNG.copy(oversized);
  const maxImage = Buffer.alloc(4 * 1024 * 1024); PNG.copy(maxImage);
  for (const bad of [null, false, {}, [], [null], [false], new Array(1), [{ type: "text", text: false }],
    [{ type: "resource", resource: { text: "unsupported" } }],
    [{ type: "image", source: { type: "url", url: "https://never.example/image.png" } }],
    [{ ...image(), data: false }], [{ ...image(), mimeType: false }],
    [{ ...image(), data: "" }], [{ ...image(), data: "!!!!" }],
    [{ ...image(), data: "iVBORw0KGgo=\n" }], [{ ...image(), data: "iVBORw0KGgp=" }],
    [image(PNG, "image/jpeg")], [image(PNG, "image/gif")], [image(Buffer.from("not an image"))],
    [image(oversized)], Array.from({ length: 9 }, () => image()), Array.from({ length: 4 }, () => image(maxImage)),
    [{ type: "text", text: "valid prefix must not be written" }, image(), { type: "audio", data: "unsupported" }],
  ]) {
    await assert.rejects(session.prompt(bad), /Claude.*(图片|上下文|内容|格式|附件)/);
    assert.equal(writes.length, 0);
    assert.equal(session.turn, null, "validation failure cannot leave an active turn");
  }
  const pending = session.prompt([{ type: "text", text: "still usable" }]);
  assert.equal(writes.length, 1);
  session.receive({ type: "result", subtype: "success" }); await pending;
});

const FAKE_NATIVE = String.raw`
const readline = require('node:readline');
const input = readline.createInterface({input:process.stdin});
function send(event) { process.stdout.write(JSON.stringify(event)+'\n'); }
input.on('line', line => {
  const event = JSON.parse(line);
  if(event.type === 'control_request') {
    send({type:'control_response',response:{subtype:'success',request_id:event.request_id,response:{models:[]}}});
  } else if(event.type === 'user') {
    const report = {rawLine:line, content:event.message.content, decoded:event.message.content.filter(b=>b.type==='image').map(b=>Buffer.from(b.source.data,'base64').toString('hex'))};
    send({type:'assistant',session_id:event.session_id,message:{content:[{type:'text',text:JSON.stringify(report)}]}});
    send({type:'result',session_id:event.session_id,subtype:'success'});
  }
});
`;

test("real fake child receives native stream-json image bytes on stdin without launching Claude", { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mh-claude-image-wire-"));
  const output = []; let child, exited;
  const session = new ClaudeSession({
    command: "synthetic-claude-never-executed", cwd: dir, turnTimeout: 5000, initTimeout: 5000,
    notify: event => output.push(event.params.update.content.text),
    spawn(command, args, options) {
      assert.equal(command, "synthetic-claude-never-executed");
      assert.ok(args.includes("stream-json")); assert.equal(options.windowsHide, true);
      const env = { SystemRoot: process.env.SystemRoot || "", HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, TMP: dir, TEMP: dir };
      child = spawn(process.execPath, ["-e", FAKE_NATIVE], {cwd:dir,env,windowsHide:true,stdio:["pipe","pipe","pipe"]});
      exited = once(child, "exit");
      return child;
    },
  });
  t.after(async () => {
    session.close(); if (exited) await exited;
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.match(path.basename(dir), /^mh-claude-image-wire-/);
    fs.rmSync(dir, {recursive:true,force:true});
  });
  await session.start();
  assert.equal((await session.prompt([{type:"text",text:"核对图片\n精确字节"},image()])).stopReason, "end_turn");
  assert.equal(output.length, 1);
  const report = JSON.parse(output[0]);
  assert.deepEqual(report.content, [{type:"text",text:"核对图片\n精确字节"},{type:"image",source:{type:"base64",media_type:"image/png",data:PNG.toString("base64")}}]);
  assert.deepEqual(report.decoded, [PNG.toString("hex")]);
  const nativeMessage = JSON.parse(report.rawLine);
  assert.equal(nativeMessage.session_id, session.id); assert.equal(nativeMessage.parent_tool_use_id, null);
  assert.equal(nativeMessage.message.role, "user");
  assert.equal(report.rawLine.includes('"mimeType"'), false);
  await assert.rejects(session.prompt([{type:"text",text:"prefix"},{...image(),data:false}]), /Claude/);
  assert.equal(output.length, 1, "invalid image never reaches the child");
  assert.equal((await session.prompt([{type:"text",text:"plain after invalid"}])).stopReason, "end_turn");
  assert.deepEqual(JSON.parse(output[1]).content, [{type:"text",text:"plain after invalid"}]);
});
