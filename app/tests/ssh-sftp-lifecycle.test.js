"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { PassThrough } = require("node:stream");
const { setImmediate: nextTurn } = require("node:timers/promises");
const path = require("node:path");
const { createSshWorkspace } = require("../lib/ssh-workspace");

const timeoutMs = 1500;

function frame(type, ...words) {
  const buffer = Buffer.alloc(5 + 4 * words.length);
  buffer.writeUInt32BE(buffer.length - 4);
  buffer[4] = type;
  words.forEach((word, index) => buffer.writeUInt32BE(word, 5 + 4 * index));
  return buffer;
}

// The first child is the keepalive. Each file child waits at SFTP INIT until
// the test explicitly replies, drops it or shuts down the workspace.
async function fixture(t) {
  const children = [], live = new Set();
  function spawnProcess(_binary, args) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), packets: [],
      finish(code = 255, data) {
        if (!live.delete(child)) return;
        child.exitCode = code;
        child.stdout.end(data);
        child.stderr.end();
        child.emit("close", code);
      },
      kill() {
        child.killed = true;
        if (!child.holdExit) setImmediate(() => child.finish());
        return true;
      },
    });
    children.push(child);
    live.add(child);
    if (args.includes("-s")) child.stdin.on("data", packet => child.packets.push(packet));
    else setImmediate(() => child.stdout.write("MH_SSH_READY\n"));
    return child;
  }
  const service = createSshWorkspace({ sshDir: path.join(__dirname, "synthetic-home"), spawnProcess, timeoutMs });
  t.after(async () => {
    for (const child of live) child.finish();
    await service.closeAll();
  });
  const { id } = await service.dispatch("POST", "/api/ssh/connect", { host: "fixture.invalid" });
  const call = (action, data) => service.dispatch("POST", "/api/ssh/" + action, { sessionId: id, ...data });
  return { service, id, call, children, live };
}

test("SFTP timeout settles without stdout EOF, shutdown still waits for confirmed process exit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = await fixture(t);
  let error;
  const listing = f.call("files/list").catch(e => { error = e; });
  await nextTurn();
  const [keepalive, child] = f.children;
  assert.equal(child.packets[0][4], 1);
  child.holdExit = true;
  t.mock.timers.tick(timeoutMs);
  await nextTurn();
  assert.equal(child.killed, true);
  assert.equal(error?.code, "ssh_operation_timeout");
  assert.equal(error.statusCode, 504);
  await listing;
  assert.equal(f.service.getConnection(f.id).status, "connected");
  const released = once(keepalive, "close");
  let done = false;
  const shutdown = f.service.closeAll().then(() => { done = true; });
  await released;
  await nextTurn();
  assert.equal(done, false);
  child.finish();
  await shutdown;
  assert.equal(f.live.size, 0);
});

for (const method of ["disconnect", "closeAll"]) {
  test(method + " cancels in-flight SFTP reads and never starts a replacement child", async t => {
    const f = await fixture(t);
    const reads = Promise.allSettled([f.call("files/list"), f.call("files/preview", { path: "note.txt" })]);
    await nextTurn();
    assert.equal(f.live.size, 3);
    if (method === "disconnect") await f.call(method);
    else await f.service.closeAll();
    for (const result of await reads) {
      assert.equal(result.status, "rejected");
      assert.equal(result.reason.code, "ssh_session_closed");
      assert.equal(result.reason.statusCode, 410);
    }
    assert.equal(f.children.length, 3);
    assert.equal(f.live.size, 0);
    assert.throws(() => f.service.getConnection(f.id), { code: "ssh_session_unavailable" });
  });
}

test("a file permission status takes precedence over an unrelated SSH diagnostic", async t => {
  const f = await fixture(t);
  const denied = assert.rejects(f.call("files/list"), { code: "sftp_status_3", statusCode: 403 });
  await nextTurn();
  const child = f.children[1];
  child.stderr.write("subsystem request failed on channel 0\n");
  child.stdout.write(frame(2, 3)); // VERSION 3
  await nextTurn();
  assert.equal(child.packets[1][4], 11); // OPENDIR
  child.finish(255, frame(101, child.packets[1].readUInt32BE(5), 3, 0, 0)); // STATUS: permission denied
  await denied;
  await nextTurn();
  assert.equal(f.children.length, 2);
  assert.equal(f.live.size, 1);
});

test("the 12-child limit includes keepalive, rejects before spawn and releases a slot on close", async t => {
  const f = await fixture(t);
  const list = n => f.call("files/list", { path: "dir-" + n });
  const pending = Promise.allSettled(Array.from({ length: 11 }, (_, i) => list(i)));
  await nextTurn();
  assert.equal(f.live.size, 12);
  await assert.rejects(list(11), { code: "ssh_channel_limit", statusCode: 429 });
  assert.equal(f.children.length, 12);
  f.children[1].finish();
  const replacement = assert.rejects(list(12), { code: "sftp_channel_closed", statusCode: 502 });
  await nextTurn();
  assert.equal(f.children.length, 13);
  assert.equal(f.live.size, 12);
  for (const child of f.children.slice(2)) child.finish();
  await replacement;
  for (const result of await pending) assert.equal(result.reason.code, "sftp_channel_closed");
  assert.equal(f.live.size, 1);
  assert.ok(f.live.has(f.children[0]));
});
