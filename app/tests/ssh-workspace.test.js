"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough, Writable } = require("node:stream");
const { createSshWorkspace } = require("../lib/ssh-workspace");

function uint(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }
function field(value) { const b = Buffer.from(value); return Buffer.concat([uint(b.length), b]); }
const filename = "with spaces;*.md";
function fakeServer(onSftp) {
  const processes = [];
  const files = new Map([[filename, Buffer.from("原始正文\n")]]);
  let rejectLogin = false;
  let rename = true;
  let lostAck = false;
  function spawnProcess(binary,args,options) {
    assert.ok(path.isAbsolute(binary));
    assert.equal(options.shell,false);
    const child = Object.assign(new EventEmitter(), { args, stdout:new PassThrough(), stderr:new PassThrough(), exitCode:null, input:[] });
    processes.push(child);
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        setImmediate(() => { child.stdout.end(); child.stderr.end(); child.emit("close", null, "SIGKILL"); });
      }
      return true;
    };
    if (onSftp && args.includes("-s")) {
      child.stdin = new PassThrough();
      child.stdin.once("data", init => setImmediate(() => onSftp(child, init)));
      return child;
    }
    let listed = false;
    function respond(packet) {
      const type = packet[4];
      let i = 9;
      const int = () => { const n = packet.readUInt32BE(i); i += 4; return n; };
      function string() { const n = int(); const b = packet.subarray(i,i+n); i += n; return b; }
      function send(type, ...items) {
        const b = Buffer.concat([Buffer.from([type]), ...(type === 2 ? [] : [packet.subarray(5,9)]), ...items]);
        child.stdout.write(Buffer.concat([uint(b.length),b]));
      }
      function attrs(name) {
        const size = Buffer.alloc(8);
        size.writeBigUInt64BE(BigInt(files.get(name)?.length || 0));
        return Buffer.concat([uint(7), size, uint(1001), uint(1001), uint(0o100640)]);
      }
      if (type === 1) { send(2,uint(3), ...(rename ? [field("posix-rename@openssh.com"),field("1")] : [])); return; }
      const name = string().toString();
      switch (type) {
        case 11: send(102,field("dir")); return;
        case 12:
          if (listed) send(101,uint(1));
          else send(104,uint(1),field(filename),field("unused"),attrs(filename));
          listed = true; return;
        case 3: {
          const mode = int();
          if (mode === 0x2a && !files.has(name)) files.set(name,Buffer.alloc(0));
          else if (!files.has(name)) { send(101,uint(2)); return; }
          send(102,field(name)); return;
        }
        case 16: {
          const value = name === "." ? "/home/demo" : name === "linked.md" ? "/home/demo/.ssh/config" : "/home/demo/"+name;
          send(104,uint(1),field(value),field(""),uint(0)); return;
        }
        case 7:
        case 8: send(105,attrs(name)); return;
        case 5: {
          const offset = Number(packet.readBigUInt64BE(i)); i += 8;
          const chunk = files.get(name).subarray(offset,offset + int());
          if (chunk.length) send(103,field(chunk)); else send(101,uint(1));
          return;
        }
        case 6: i += 8; files.set(name,Buffer.concat([files.get(name),string()])); send(101,uint(0)); return;
        case 4:
        case 10: send(101,uint(0)); return;
        case 13: files.delete(name); send(101,uint(0)); return;
        case 200: {
          assert.equal(name, "posix-rename@openssh.com");
          const from = string().toString(), to = string().toString();
          files.set(to, files.get(from)); files.delete(from);
          if (lostAck) {
            child.stderr.write("Permission denied (publickey).\n");
            child.stdout.end(); return;
          }
          send(101,uint(0)); return;
        }
        default: throw new Error("unexpected fixture request");
      }
    }
    child.stdin = new Writable({ write(b,_enc,cb) {
      if (args.includes("-s")) respond(b);
      else child.input.push(b.toString());
      cb();
    } });
    const command = args.at(-1);
    if (command.includes("MH_SSH_READY")) setImmediate(() => {
      if (rejectLogin) { child.stderr.end("Host key verification failed."); child.emit("close",255); }
      else child.stdout.write("MH_SSH_READY\n");
    });
    if (command.includes("/proc/stat")) setImmediate(() => {
      child.stdout.end("100 70 10000 1000 1\n200 110 13000 1500 2\n4000 1000\n8000 4000\n");
      child.exitCode = 0; child.emit("close",0);
    });
    return child;
  }
  return { processes, files, spawnProcess, rejectLogin() { rejectLogin = true; }, disableRename() { rename = false; }, loseRenameAck() { lostAck = true; } };
}
async function fixture(t, onSftp) {
  const sshDir = await fs.mkdtemp(path.join(os.tmpdir(),"mh-ssh-test-"));
  const fake = fakeServer(onSftp);
  const service = createSshWorkspace({ sshDir, spawnProcess:fake.spawnProcess, timeoutMs:1500 });
  t.after(async () => { await service.closeAll(); await fs.rm(sshDir,{recursive:true,force:true}); });
  const dispatch = (action,data,method="POST") => service.dispatch(method,"/api/ssh/"+action,data);
  const connect = async () => (await dispatch("connect",{host:"example.invalid"})).id;
  return { ...fake, service, sshDir, dispatch, connect };
}

test("discovery reads simple host presets and key metadata without starting a client", async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.sshDir,"id_ed25519"),"fixture");
  await fs.writeFile(path.join(f.sshDir,"config"),"Host demo\n  HostName example.invalid\n  User dev\n Port 2222\nIdentityFile ~/.ssh/id_ed25519\n");
  await fs.writeFile(path.join(f.sshDir,"known_hosts"),"fixture");
  const data = await f.dispatch("discovery",{},"GET");
  assert.deepEqual(data.hosts,[{id:"demo",host:"example.invalid",user:"dev",port:2222,identity:"id_ed25519"}]);
  assert.deepEqual(data.keys,[{id:"id_ed25519",label:"id_ed25519"}]);
  assert.deepEqual(data.sessions,[]);
  await assert.rejects(f.dispatch("connect",{host:"-p80"}),/invalid_ssh_destination/);
  await assert.rejects(f.dispatch("connect",{host:"example.invalid",identity:"../other"}),/invalid_ssh_identity/);
  assert.equal(f.processes.length,0);
});

test("connection errors surface, host key policy and executable cannot be overridden", async t => {
  const f = await fixture(t); f.rejectLogin();
  await assert.rejects(f.connect(),/ssh_host_key_untrusted/);
  assert.ok(f.processes[0].args.includes("StrictHostKeyChecking=yes"));
  assert.ok(f.processes[0].args.includes("BatchMode=yes"));
  assert.ok(f.processes[0].args.includes("none"));
  assert.ok(f.processes[0].args.includes("IdentityAgent=none"));
  assert.ok(f.processes[0].args.includes("IdentityFile=none"));
  assert.ok(f.processes[0].args.some(a => a.includes(f.sshDir.replaceAll("\\", "/") + "/known_hosts")));
  assert.deepEqual((await f.dispatch("discovery",{},"GET")).sessions,[]);
});

test("SSH discovery refuses a config hardlink without reading its contents", async t => {
  const f = await fixture(t);
  const source = path.join(f.sshDir,"synthetic.txt");
  await fs.writeFile(source,"Host should-not-be-returned");
  await fs.link(source,path.join(f.sshDir,"config"));
  await assert.rejects(f.dispatch("discovery",{},"GET"),/config_not_regular/);
  assert.equal(f.processes.length,0);
});

test("metrics coalesce, terminal accepts raw input, forward readiness is verified and disconnect releases children", async t => {
  const f = await fixture(t), sessionId = await f.connect();
  const call = (action,data={}) => f.dispatch(action,{sessionId,...data});
  assert.equal(f.processes.length,1);
  const [a,b] = await Promise.all([call("metrics"),call("metrics")]);
  assert.deepEqual(a,b); assert.equal(a.cpu.percent,60); assert.equal(a.network.rxBytesPerSecond,3000);
  assert.equal(f.processes.length,2);
  await call("terminal/open");
  const terminal = f.processes.at(-1); assert.ok(terminal.args.includes("-tt"));
  terminal.stdout.write("hello"); await call("terminal/input",{input:"abc\r"});
  assert.deepEqual(terminal.input,["abc\r"]); assert.equal((await call("terminal/output")).output,"hello");
  await assert.rejects(call("tunnels/open",{direction:"local",listenPort:0,targetPort:80}),/invalid_ssh_port/);
  const tunnel = await call("tunnels/open",{direction:"reverse",listenPort:3200,targetPort:8100});
  assert.ok(f.processes.at(-1).args.includes("127.0.0.1:3200:127.0.0.1:8100"));
  assert.equal((await call("tunnels/list")).tunnels[0].id,tunnel.id);
  await call("tunnels/close",{tunnelId:tunnel.id}); assert.deepEqual((await call("tunnels/list")).tunnels,[]);
  await call("disconnect");
  assert.ok(terminal.killed); assert.throws(() => f.service.getConnection(sessionId),/unavailable/);
});

test("working metrics do not hide SFTP subsystem rejection even when stderr arrives after stdout EOF", async t => {
  const f = await fixture(t, (child, init) => {
    assert.deepEqual(child.args.slice(-4), ["-T", "-s", "example.invalid", "sftp"]);
    assert.deepEqual(init, Buffer.from("000000050100000003", "hex"));
    child.stdout.end();
    setImmediate(() => {
      if (child.killed) return;
      child.stderr.write("synthetic-private-text\nsubsystem request fai");
      child.stderr.end("led on channel 0\r\n");
      child.exitCode = 255;
      child.emit("close", 255);
    });
  });
  const sessionId = await f.connect();
  assert.equal((await f.dispatch("metrics", { sessionId })).cpu.percent, 60);
  await assert.rejects(f.dispatch("files/list", { sessionId }), {
    message: "sftp_subsystem_rejected", code: "sftp_subsystem_rejected", statusCode: 502,
  });
  assert.equal(f.processes.at(-1).killed, undefined);
  assert.equal(f.service.getConnection(sessionId).status, "connected");
});

test("SSH setup failures become fixed diagnostics without reflecting server or stream text", async t => {
  let diagnostic, spawnCode;
  const f = await fixture(t, child => {
    if (spawnCode) child.emit("error", Object.assign(Error("synthetic-private-text"), { code: spawnCode }));
    child.stderr.end("synthetic-private-text\n" + diagnostic);
    child.stdout.end();
    child.exitCode = 255;
    child.emit("close", 255);
  });
  const sessionId = await f.connect();
  for (const [line, code, statusCode, spawn] of [
    ["Host key verification failed.", "ssh_host_key_untrusted", 409],
    ["fixture@example.invalid: Permission denied (publickey).", "ssh_authentication_failed", 403],
    ["sh: 1: /usr/lib/openssh/sftp-server: Permission denied", "sftp_subsystem_rejected", 502],
    ["sftp-server.exe: No such file or directory", "sftp_subsystem_rejected", 502],
    ["ssh: connect to host fixture.invalid port 22: Permission denied", "ssh_channel_failed", 502],
    ["Received disconnect: Too many authentication failures", "ssh_too_many_authentication_failures", 403],
    ["Exceeded MaxStartups", "ssh_remote_connection_limit", 429],
    ["Too many sessions (MaxSessions reached)", "ssh_remote_session_limit", 429],
    ["banner: MaxSessions=10 MaxStartups=10:30:100", "sftp_channel_closed", 502],
    ["channel 0: open failed: administratively prohibited: open failed", "ssh_session_rejected", 502],
    ["ssh: connect to host fixture.invalid port 22: Connection timed out", "ssh_operation_timeout", 504],
    ["kex_exchange_identification: Connection closed by remote host", "ssh_channel_failed", 502],
    ["", "openssh_client_missing", 503, "ENOENT"],
    ["", "openssh_client_start_failed", 503, "EACCES"],
    ["arbitrary banner", "sftp_channel_closed", 502],
  ]) {
    diagnostic = line;
    spawnCode = spawn;
    await assert.rejects(f.dispatch("files/preview", { sessionId, path: "note.txt" }),
      { message: code, code, statusCode });
  }
});

test("SFTP stream errors, text before VERSION and transfer failures have distinct diagnoses", async t => {
  let respond;
  const f = await fixture(t, child => respond(child));
  const sessionId = await f.connect();
  for (const [reply, code] of [
    [child => child.stdout.end("Welcome to synthetic-private-text\r\n"), "sftp_unexpected_output"],
    [child => child.stdout.end("欢迎登录\r\n"), "sftp_unexpected_output"],
    [child => child.stdout.end("OK\n"), "sftp_unexpected_output"],
    [child => child.stdout.end(Buffer.from([0,0,0])), "sftp_channel_closed"],
    [child => child.stdout.end(Buffer.from("0d0a000000050200000003", "hex")), "sftp_unexpected_output"],
    [child => child.stdout.end(Buffer.from([255, 0, 0, 1])), "sftp_invalid_packet_size"],
    [child => child.stdout.destroy(new Error("synthetic-private-text")), "sftp_channel_closed"],
    [child => { child.stderr.destroy(Error("synthetic-private-text")); child.stdout.end(); }, "sftp_channel_closed"],
    [child => {
      child.stdin.destroy(Object.assign(Error("synthetic-private-text"), { code: "EPIPE" }));
      child.stderr.end("subsystem request failed on channel 0\n");
    }, "sftp_subsystem_rejected"],
    [child => {
      child.stderr.write("subsystem request failed on channel 0\n");
      child.stdout.end(Buffer.from("000000050200000003", "hex"));
    }, "sftp_transfer_interrupted"],
  ]) {
    respond = reply;
    await assert.rejects(f.service.readText(sessionId, filename), { message: code, code, statusCode: 502 });
  }
});

test("duplicate SFTP reads share only in-flight requests for the same connection, action and literal path", async t => {
  const f = await fixture(t);
  const first = await f.connect(), second = await f.connect();
  const list = (sessionId = first, path = ".") => f.dispatch("files/list", { sessionId, path });
  const results = await Promise.all([...Array.from({ length: 16 }, () => list()), list(second), list(first, "./"),
    f.dispatch("files/preview", { sessionId: first, path: filename }), list(first, filename)]);
  assert.equal(results[0].entries[0].name, filename);
  assert.equal(results[18].content, "原始正文\n");
  assert.equal(f.processes.length, 2 + 5);
  await list();
  assert.equal(f.processes.length, 2 + 6);
});

test("SFTP lists literal paths, previews UTF-8, and compares the original before publishing an approved patch", async t => {
  const f = await fixture(t), sessionId = await f.connect();
  const {entries} = await f.dispatch("files/list",{sessionId,path:"."});
  assert.equal(entries[0].path,filename); assert.equal(entries[0].kind,"file");
  await assert.rejects(f.service.readText(sessionId,"linked.md"),/symlink_refused/);
  const preview = await f.service.readText(sessionId,filename);
  assert.equal(preview.content,"原始正文\n"); assert.equal(preview.revision.length,64);
  const apply = (revision, opts) => f.service.replaceText(sessionId,filename,revision,"新正文\n",opts);
  await assert.rejects(apply("0".repeat(64)),/revision_conflict/);
  await assert.rejects(apply(preview.revision,{assertCurrent() { throw Error("binding_changed"); }}),/binding_changed/);
  assert.deepEqual([...f.files.keys()],[filename]); assert.equal(f.files.get(filename).toString(),preview.content);
  const updated = await apply(preview.revision);
  assert.equal(updated.revision,(await f.service.readText(sessionId,filename)).revision);
  assert.equal(f.files.get(filename).toString(),"新正文\n");
  assert.deepEqual([...f.files.keys()],[filename]);
  f.disableRename();
  await assert.rejects(apply(updated.revision),/atomic_replace_unsupported/);
});

test("SFTP previews bound large files and reject binary data", async t => {
  const f = await fixture(t), id = await f.connect();
  f.files.set(filename,Buffer.alloc(150000,65));
  const limited = await f.service.readText(id,filename);
  assert.equal(limited.content.length,128*1024); assert.equal(limited.truncated,true); assert.equal(limited.revision,null);
  f.files.set(filename,Buffer.from([0,1,2])); await assert.rejects(f.service.readText(id,filename),/requires_utf8/);
});

test("shutdown waits for confirmed process exit and concurrent calls share cleanup", async t => {
  const f = await fixture(t), sessionId = await f.connect();
  await f.dispatch("terminal/open",{sessionId});
  const terminal = f.processes.at(-1);
  terminal.kill = () => { terminal.killed = true; return true; };
  const shutdown = f.service.closeAll();
  assert.equal(shutdown,f.service.closeAll());
  let resolved = false;
  shutdown.then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(resolved,false);
  terminal.emit("close",0);
  assert.deepEqual(await shutdown,{closed:true});
  await assert.rejects(f.connect(),/workspace_closed/);
});

test("a lost rename acknowledgement requires re-reading the file", async t => {
  const f = await fixture(t), id = await f.connect();
  const {revision} = await f.service.readText(id,filename);
  f.loseRenameAck();
  const before = f.processes.length;
  await assert.rejects(f.service.replaceText(id,filename,revision,"changed"),/commit_outcome_unknown_reopen_preview/);
  assert.equal(f.processes.length, before + 1);
  assert.equal(f.files.get(filename).toString(),"changed");
});
