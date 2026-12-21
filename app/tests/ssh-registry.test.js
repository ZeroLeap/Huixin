"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { createSshWorkspace } = require("../lib/ssh-workspace");
const { parseSshSlashTokens, normalizeSshHostIds, resolveSshTargets, sshTargetsContext } = require("../lib/ssh-chat");

async function fixture(t, overrides = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mh-ssh-registry-"));
  const sshDir = path.join(dataDir, ".ssh");
  await fs.mkdir(sshDir);
  const filename = path.join(dataDir, "ssh-hosts.json");
  const options = { dataDir, sshDir, spawnProcess() { assert.fail("registry must not connect"); }, ...overrides };
  const workspace = createSshWorkspace(options);
  t.after(async () => {
    await workspace.closeAll();
    await fs.rm(dataDir, { force: true, recursive: true });
  });
  return { sshDir, filename, workspace, options,
    save: body => workspace.dispatch("POST", "/api/ssh/hosts/save", body),
    remove: id => workspace.dispatch("POST", "/api/ssh/hosts/remove", { id }),
    discovery: () => workspace.dispatch("GET", "/api/ssh/discovery"),
    read: () => fs.readFile(filename, "utf8"),
    resolve: (ids, text) => resolveSshTargets(workspace, ids, text),
  };
}

test("concurrent first access and updates see committed host lists, including after reload and a failed write", async t => {
  let writable = true;
  const f = await fixture(t, { assertWritable() { if (!writable) throw Error("ownership lost"); } });
  const legacy = { id: "legacy", alias: "old", host: "old.invalid" };
  await fs.writeFile(f.filename, JSON.stringify([legacy]));
  const calls = Array.from({ length: 12 }, (_, i) => f.save({ alias: "h" + i, host: "h" + i + ".invalid" }));
  const [during, ...created] = await Promise.all([f.discovery(), ...calls]);
  assert.ok(during.savedHosts.some(h => h.id === "legacy"));
  assert.deepEqual(created.map(r => r.savedHosts.length).sort((a, b) => a-b), Array.from({ length: 12 }, (_, i) => i+2));
  const dup = await Promise.allSettled(["a", "b"].map(host => f.save({ alias: "dup", host })));
  assert.equal(dup.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(dup.find(r => r.status === "rejected").reason.code, "ssh_host_alias_exists");
  await Promise.all([f.remove("legacy"), ...created.slice(0, 3).map(r => f.remove(r.host.id))]);
  const before = await f.read();
  const json = JSON.parse(before);
  assert.equal(json.hosts.length, 10);
  const restarted = createSshWorkspace(f.options);
  t.after(() => restarted.closeAll());
  assert.deepEqual(await restarted.listCatalog(), (await f.discovery()).catalog);
  writable = false;
  await assert.rejects(f.save({ host: "denied.invalid" }), /ownership lost/);
  await assert.rejects(f.remove(json.hosts[0].id), /ownership lost/);
  assert.equal(await f.read(), before);
  assert.deepEqual(await restarted.listCatalog(), (await f.discovery()).catalog);
});

test("damaged, unexpected, oversized or linked host data cannot be silently replaced, even after an earlier successful read", async t => {
  const f = await fixture(t);
  await f.save({ host: "original.invalid" });
  const original = JSON.parse(await f.read()).hosts[0];
  const invalid = { statusCode: 409, code: "ssh_hosts_invalid" };
  for (const input of [
    "{secret-fragment", "{}", " ".repeat(512 * 1024 + 1),
    JSON.stringify({ version: 2, hosts: [] }),
    JSON.stringify({ version: 1, hosts: [original], unknown: "secret-fragment" }),
    JSON.stringify([original, { ...original, id: "different" }]),
    JSON.stringify([original, { host: "bad host" }]),
    JSON.stringify([{ ...original, password: "secret-fragment" }]),
    JSON.stringify([{ ...original, notes: "密码: secret-fragment" }]),
  ]) {
    await fs.writeFile(f.filename, input);
    await assert.rejects(f.discovery(), invalid);
    await assert.rejects(f.save({ host: "new.invalid" }), invalid);
    await assert.rejects(f.remove(original.id), invalid);
    assert.equal(await f.read(), input);
  }
  await fs.writeFile(f.filename, JSON.stringify([original]));
  await fs.link(f.filename, f.filename + ".alias");
  await assert.rejects(f.discovery(), invalid);
  await assert.rejects(f.save({ host: "new.invalid" }), invalid);
});

test("registry rejects secret-shaped metadata, nested fields, invalid identity names, and internal ids", async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.sshDir, "my_deploy"), "synthetic");
  await fs.writeFile(path.join(f.sshDir, "my_deploy.pub"), "synthetic");
  const host = "example.invalid";
  const privateId = "9d301210-b265-4a51-a99b-6ba5389d75ec";
  for (const bad of [
    { identity: "not-discovered" }, { identity: "my_deploy", notes: "use my_deploy" },
    { tags: ["key", { privateKey: "secret-fragment" }] }, { tags: ["Bearer secret-fragment"] },
    { notes: "line\nPassword: secret-fragment" }, { label: "密码：secret-fragment" },
    { os: "-----BEGIN OPENSSH PRIVATE KEY-----" }, { remotePath: "~/.ssh/id_ed25519" },
    { label: "ssh://admin:secret-fragment@host" }, { alias: "secret-fragment.pem" },
    { notes: "connectionId=" + privateId }, { notes: privateId }, { port: [22] },
  ]) {
    await assert.rejects(f.save({ host, ...bad }), e => e.statusCode === 400 && !/secret-fragment|my_deploy/.test(e.message));
  }
  await assert.rejects(f.read(), { code: "ENOENT" });
  const { host: entry, catalog } = await f.save({ host, identity: "my_deploy", notes: "first line\nsecond line" });
  const targets = await f.resolve([entry.id], "/ssh example.invalid");
  const ctx = sshTargetsContext(targets);
  assert.equal(targets.length, 1);
  assert.doesNotMatch(JSON.stringify(catalog) + JSON.stringify(targets) + ctx, /identity|my_deploy|connectionId/);
  assert.ok(ctx.includes("first line\\nsecond line"));
  assert.ok(!ctx.includes("\nsecond line"));
  assert.throws(() => normalizeSshHostIds([privateId]), { statusCode: 400 });
  const malformed = sshTargetsContext([{ host, identity: "my_deploy", connectionId: privateId, label: privateId,
    notes: "password: secret-fragment", remotePath: "my_deploy", tags: ["secret-fragment.pem"], os: { privateKey: "secret-fragment" } }]);
  assert.doesNotMatch(malformed, /secret-fragment|my_deploy|9d301210/);
});

test("same address with different Unix users or a conflicting OpenSSH alias requires disambiguation", async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.sshDir, "config"), "Host web\n  HostName other.invalid\n  User dev\n");
  const first = (await f.save({ host: "web.invalid", user: "Dev", alias: "web" })).host;
  await f.save({ host: "web.invalid", user: "dev", alias: "frontend" });
  const ambiguous = { statusCode: 409, code: "SSH_HOST_AMBIGUOUS" };
  await assert.rejects(f.resolve([], "/ssh web"), ambiguous);
  await assert.rejects(f.resolve([], "/ssh web.invalid"), ambiguous);
  await assert.rejects(f.resolve([], "/ssh frontend /ssh web.invalid"), ambiguous);
  await assert.rejects(f.resolve([first.id], "/ssh unrelated"), { code: "SSH_HOST_NOT_FOUND" });
  assert.deepEqual((await f.resolve([first.id], "/ssh web /ssh web.invalid")).map(t => t.user), ["Dev"]);
  assert.deepEqual((await f.resolve(["web"], "/ssh web")).map(t => t.host), ["other.invalid"]);
  assert.deepEqual((await f.resolve([], "/ssh Dev@web.invalid:22 /ssh dev@web.invalid")).map(t => t.user), ["Dev", "dev"]);
  await f.save({ alias: "测试库", host: "2001:db8::1", user: "ops", port: 2222 });
  const ipv6 = await f.resolve([], "@全体成员 /ssh 测试库 /ssh ops@[2001:db8::1]:2222");
  assert.equal(ipv6.length, 1);
  assert.match(sshTargetsContext(ipv6), /ops@\[2001:db8::1\]:2222/);
});

test("active connection ids never become composer references or model metadata", async t => {
  const f = await fixture(t, { spawnProcess() {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.kill = () => { setImmediate(() => child.emit("close", 0)); return true; };
    setImmediate(() => child.stdout.write("MH_SSH_READY\n"));
    return child;
  } });
  const { id } = await f.workspace.dispatch("POST", "/api/ssh/connect", { host: "live.invalid" });
  const [entry] = (await f.discovery()).catalog;
  assert.ok(entry.connected && entry.id !== id);
  const targets = await f.resolve([entry.id], "/ssh live.invalid");
  assert.equal(targets.length, 1);
  assert.ok(!JSON.stringify({ entry, targets, prompt: sshTargetsContext(targets) }).includes(id));
  await assert.rejects(f.resolve([id], ""), { statusCode: 400 });
  assert.equal((await f.workspace.resolveHostRefs([id])).resolved.length, 0);
});

test("SSH parsing skips quoted or incomplete code, does not truncate tokens and enforces a combined target cap", async t => {
  const f = await fixture(t);
  const code = ["> /ssh quoted", "    /ssh indented", "/ssh `sample` wrong", "~~~~", "/ssh inside", "~~~", "/ssh still-inside"];
  assert.deepEqual(parseSshSlashTokens(code.join("\n")), []);
  assert.deepEqual(parseSshSlashTokens("[/ssh h1] /ssh /ssh h2"), ["h1", "h2"]);
  assert.deepEqual(await resolveSshTargets(null, [], "普通对话"), []);
  await assert.rejects(f.resolve([], "@全体成员 /ssh"), { statusCode: 400 });
  assert.throws(() => parseSshSlashTokens("/ssh " + "x".repeat(326)), { statusCode: 400 });
  const refs = Array.from({ length: 9 }, (_, n) => "h" + n);
  assert.throws(() => parseSshSlashTokens(refs.map(h => "/ssh " + h).join(" ")), { statusCode: 400 });
  for (const alias of refs) await f.save({ alias, host: alias + ".invalid" });
  await assert.rejects(f.resolve(refs.slice(0, 8), "/ssh h8"), { statusCode: 400 });
});
