"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {createRestrictedTools} = require("../adapters/pi-tools");

async function fixture(t, extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mh-tool-pages-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const projectRoot = path.join(root, "project"), sessionRoot = path.join(root, "sessions");
  await fs.mkdir(projectRoot); await fs.mkdir(sessionRoot);
  const tools = await createRestrictedTools({projectRoot, sessionRoot, executionMode: "full", ...extra});
  return {root, projectRoot, sessionRoot, read: tools.find(t => t.name === "mh_read_file"), command: tools.find(t => t.name === "mh_run_command")};
}
function nodeCommand(source) { return `"${process.execPath}" -e "${source}"`; }
const body = value => value.content[0].text.split("\n[已显示")[0].split("\n[未显示")[0];

test("file reads page beyond the former 128 KiB limit and expose exact line continuation", async t => {
  const f = await fixture(t), lines = Array.from({length: 3000}, (_, i) => `${i + 1}:` + "a".repeat(80));
  await fs.writeFile(path.join(f.projectRoot, "large.txt"), lines.join("\n"));
  const page = await f.read.execute("r", {path: "large.txt", offset: 2001, limit: 2});
  assert.equal(body(page), lines.slice(2000, 2002).join("\n") + "\n");
  assert.equal(page.details.totalLines, 3000); assert.equal(page.details.nextOffset, 2003); assert.equal(page.details.nextColumn, 1);
  const end = await f.read.execute("r", {path: "large.txt", offset: 3000});
  assert.equal(body(end), lines[2999]); assert.equal(end.details.nextOffset, null);
  const beyond = await f.read.execute("r", {path: "large.txt", offset: 3001});
  assert.equal(body(beyond), ""); assert.equal(beyond.details.nextOffset, null);
});

test("default page is 400 lines and invalid pagination is rejected", async t => {
  const f = await fixture(t); await fs.writeFile(path.join(f.projectRoot, "lines.txt"), "x\n".repeat(401));
  const page = await f.read.execute("r", {path: "lines.txt"});
  assert.equal(body(page), "x\n".repeat(400)); assert.equal(page.details.totalLines, 401); assert.equal(page.details.nextOffset, 401);
  for (const params of [{offset: 0}, {offset: "1"}, {limit: 0}, {limit: 2001}, {column: 0}]) {
    await assert.rejects(f.read.execute("r", {path: "lines.txt", ...params}), {code: "PI_TOOL_POLICY"});
  }
  await fs.writeFile(path.join(f.projectRoot, "empty.txt"), "");
  const empty = await f.read.execute("r", {path: "empty.txt"}); assert.equal(empty.details.totalLines, 0);
});

test("UTF-8 long lines can be resumed without missing text, duplicate text, or an endless page", async t => {
  const f = await fixture(t), expected = "你好🌟".repeat(18000) + "\nlast";
  await fs.writeFile(path.join(f.projectRoot, "long.txt"), expected);
  let offset = 1, column = 1, output = "", count = 0;
  do {
    const page = await f.read.execute("r", {path: "long.txt", offset, column});
    assert.ok(Buffer.byteLength(page.content[0].text) <= 32768);
    assert.ok(!page.content[0].text.includes("\ufffd"));
    output += body(page); offset = page.details.nextOffset; column = page.details.nextColumn;
    assert.ok(++count < 20);
  } while (offset !== null);
  assert.equal(output, expected);
});

test("1 MiB command output is persisted completely and model response stays within 16 KiB", async t => {
  const f = await fixture(t), expected = "HEAD" + "x".repeat(1024 * 1024) + "TAIL";
  const result = await f.command.execute("large-output", {command: nodeCommand("process.stdout.write('HEAD'+'x'.repeat(1024*1024)+'TAIL')")});
  assert.equal(result.details.exitCode, 0); assert.equal(result.isError, false);
  assert.ok(result.content[0].text.includes("省略")); assert.ok(result.content[0].text.includes("HEAD")); assert.ok(result.content[0].text.includes("TAIL"));
  assert.ok(Buffer.byteLength(result.content[0].text) <= 16384);
  assert.equal(result.details.outputBytes, Buffer.byteLength(expected));
  assert.equal(await fs.readFile(result.details.outputPath, "utf8"), expected);
  assert.equal(result.details.outputPath, path.join(f.sessionRoot, "tool-output", "large-output.log"));
  const readOnly = await createRestrictedTools({projectRoot: f.projectRoot, sessionRoot: f.sessionRoot, executionMode: "read-only"});
  const page = await readOnly.find(t => t.name === "mh_read_file").execute("read-log", {path: result.details.outputPath});
  assert.ok(page.content[0].text.startsWith("HEAD")); assert.ok(page.details.nextColumn > 1);
  await assert.rejects(readOnly[0].execute("outside", {path: path.join(f.root, "secret.txt")}), {code: "PI_TOOL_POLICY"});
});

test("command truncation keeps valid UTF-8 and also bounds invalid UTF-8 output", async t => {
  const f = await fixture(t);
  for (const [id, source] of [["unicode", "process.stdout.write('你好🌟'.repeat(10000))"], ["binary", "process.stdout.write(Buffer.alloc(12000,255))"]]) {
    const result = await f.command.execute(id, {command: nodeCommand(source)});
    assert.ok(Buffer.byteLength(result.content[0].text) <= 16384); assert.ok(result.details.truncated);
    if (id === "unicode") assert.ok(!result.content[0].text.includes("\ufffd"));
  }
});

test("Responses composite call IDs use a stable safe log filename", async t => {
  const f = await fixture(t);
  const result = await f.command.execute("call_fixture|fc_fixture", {command: nodeCommand("process.stdout.write('composite')")});
  assert.equal(result.details.exitCode, 0);
  assert.match(path.basename(result.details.outputPath), /^call-[a-f0-9]{64}\.log$/);
  assert.equal(await fs.readFile(result.details.outputPath, "utf8"), "composite");
  const page = await f.read.execute("read", {path: result.details.outputPath}); assert.equal(body(page), "composite");
});

test("output log rejects unsafe call identities, symlink directories and existing log links", async t => {
  const f = await fixture(t), command = nodeCommand("process.stdout.write('ok')");
  for (const id of ["../bad", "a/b", "a\\b", "a:bad", ".", ""]) await assert.rejects(f.command.execute(id, {command}), {code: "PI_TOOL_POLICY"});
  const outside = path.join(f.root, "outside"); await fs.mkdir(outside);
  await fs.symlink(outside, path.join(f.sessionRoot, "tool-output"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(f.command.execute("junction", {command}), {code: "PI_TOOL_POLICY"});
  await fs.unlink(path.join(f.sessionRoot, "tool-output")); await fs.mkdir(path.join(f.sessionRoot, "tool-output"));
  const untouched = path.join(outside, "untouched.txt"); await fs.writeFile(untouched, "keep");
  await fs.link(untouched, path.join(f.sessionRoot, "tool-output", "existing.log"));
  await assert.rejects(f.command.execute("existing", {command}), {code: "EEXIST"});
  await assert.rejects(f.read.execute("read", {path: path.join(f.sessionRoot, "tool-output", "existing.log")}), {code: "PI_TOOL_POLICY"});
  assert.equal(await fs.readFile(untouched, "utf8"), "keep");
});

test("short nonzero command results retain exit status and log; cancellation and approval still gate execution", async t => {
  const f = await fixture(t);
  const failed = await f.command.execute("failure", {command: nodeCommand("process.stdout.write('message');process.exit(7)")});
  assert.equal(failed.details.exitCode, 7); assert.equal(failed.isError, true); assert.equal(failed.details.truncated, false);
  assert.equal(await fs.readFile(failed.details.outputPath, "utf8"), "message");
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.command.execute("aborted", {command: nodeCommand("process.stdout.write('no')")}, controller.signal));
  await assert.rejects(fs.access(path.join(f.sessionRoot, "tool-output", "aborted.log")));
  let approvals = 0;
  const tools = await createRestrictedTools({projectRoot: f.projectRoot, sessionRoot: f.sessionRoot, getPolicy: () => ({mode: "project"}), approve: async () => {approvals++; throw Object.assign(new Error("no"), {code: "DENIED"});}});
  await assert.rejects(tools.find(t => t.name === "mh_run_command").execute("denied", {command: nodeCommand("process.stdout.write('no')")}), {code: "DENIED"});
  assert.equal(approvals, 1); await assert.rejects(fs.access(path.join(f.sessionRoot, "tool-output", "denied.log")));
});
