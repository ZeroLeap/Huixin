"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { parseSshSlashTokens, normalizeSshHostIds, sshTargetsContext } = require("../lib/ssh-chat");
const { extractPromptDirective } = require("../lib/native-commands");
const { waitUntil } = require("./helpers");

function httpReq(port, method, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: route,
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: `http://127.0.0.1:${port}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
    }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); }
        catch (_) { resolve({ status: res.statusCode, body: raw }); }
      });
    });
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("HTTP_TIMEOUT")));
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function createFixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "mh-ssh-slash-"));
  const project = path.join(home, "project");
  const dataDir = path.join(home, "state");
  const sshDir = path.join(dataDir, ".ssh");
  await fs.mkdir(project, { recursive: true });
  await fs.mkdir(sshDir, { recursive: true });
  await fs.writeFile(path.join(sshDir, "id_ed25519"), "SYNTHETIC_PRIVATE_KEY_DO_NOT_LEAK");
  await fs.writeFile(
    path.join(sshDir, "config"),
    "Host cfg-db\n  HostName 10.0.0.20\n  User postgres\n  Port 2200\n  IdentityFile ~/.ssh/id_ed25519\n",
  );

  const prompts = [];
  let serial = 0;
  const relay = createRelay({
    dataDir,
    libraryHome: home,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    projectMenu: { timer: false },
    skillRoots: [],
    mcpSources: [],
    integrationEnv: {},
    nativeHistory: { home, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
    harnessScanner: { peek: () => [], subscribe: () => () => {}, status: () => ({}), async close() {} },
    git: { run: async () => ({ ok: false, stderr: "synthetic" }) },
    createCodex: () => {
      const id = `codex-t-${++serial}`;
      return {
        async initialize() {},
        async start() {},
        async close() { return { exited: true, processExitConfirmed: true }; },
        async threadStart() { return { thread: { id } }; },
        async threadResume({ threadId }) { return { thread: { id: threadId } }; },
        async runTurn(input) {
          prompts.push({ engine: "codex", text: input.input?.[0]?.text || input.text });
          return { status: "completed", text: "codex ok", completed: { status: "completed" } };
        },
      };
    },
    createGrok: (opts) => {
      const id = `acp-s-${++serial}`;
      return {
        engine: opts?.engine || "antigravity",
        async start() {},
        async initialize() { return { agentCapabilities: { loadSession: true } }; },
        async authenticate() { return {}; },
        async close() { return { exited: true, processExitConfirmed: true }; },
        async sessionNew() { return { sessionId: id }; },
        async sessionLoad({ sessionId }) { return { sessionId }; },
        listCommands() { return [{ name: "swarm", description: "Swarm mode" }]; },
        async waitForCommandCatalog() {},
        async sessionPrompt(input) {
          const text = Array.isArray(input.prompt)
            ? input.prompt.map(p => p?.text || "").join("\n")
            : (input.text || "");
          prompts.push({ engine: opts?.engine || "antigravity", text });
          return { status: "completed", text: "acp ok", stopReason: "end_turn" };
        },
      };
    },
  });
  relay.store.state.connections.antigravity = { id: "antigravity", protocol: "acp", enabled: true, command: "synthetic-agy" };
  relay.store.state.connections.claude = { id: "claude", protocol: "acp", enabled: true, command: "synthetic-claude" };
  relay.store.state.settings.autoCollectArtifacts = false;

  const server = createAppServer({ relay, port: 0, publicDir: path.join(__dirname, "../public") });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  t.after(async () => {
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await relay.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  const api = (method, route, body) => httpReq(port, method, route, body);
  return { home, project, dataDir, sshDir, relay, server, port, api, prompts };
}

test("command catalog exposes rich basic, workflow and SSH commands across all engines and group chat", async t => {
  const f = await createFixture(t);
  const expectedCore = [
    "help", "clear", "new", "compact", "status", "model", "effort", "permissions",
    "stop", "plan", "goal", "ssh", "skills", "mcp", "plugins", "team", "team-new",
    "review", "diff", "rename", "resume", "copy",
  ];

  for (const engine of ["codex", "antigravity", "claude", "pi"]) {
    const res = await f.api("GET", `/api/commands?engine=${engine}`);
    assert.equal(res.status, 200, engine);
    const names = new Set(res.body.commands.map(c => c.name));
    for (const cmd of expectedCore) {
      assert.ok(names.has(cmd), `${engine} should expose /${cmd}`);
    }
    const plan = res.body.commands.find(c => c.name === "plan");
    assert.equal(plan.supported, true, `${engine} plan supported`);
    assert.equal(plan.enabled, true, `${engine} plan enabled`);
    const ssh = res.body.commands.find(c => c.name === "ssh");
    assert.equal(ssh.kind, "local");
    assert.equal(ssh.enabled, true);
    assert.equal(ssh.allowInGroup, true);
    assert.equal(ssh.allowMidPrompt, true);
    if (engine === "antigravity") {
      const swarm = res.body.commands.find(c => c.name === "swarm");
      assert.ok(swarm && swarm.enabled, "fresh antigravity catalog exposes /swarm");
    }
    if (engine !== "codex") {
      const goal = res.body.commands.find(c => c.name === "goal");
      assert.ok(goal && goal.enabled, `${engine} fresh catalog enables /goal workflow`);
    } else {
      const goal = res.body.commands.find(c => c.name === "goal");
      assert.equal(goal.kind, "native");
      assert.equal(goal.nativeRpc, true);
      assert.equal(goal.promptPassthrough, true);
      assert.equal(goal.enabled, false, "codex native goal still requires bound thread for RPC");
    }
  }

  // Group chat with Antigravity + Codex members
  const space = f.relay.createSpace({
    name: "命令协作测试组",
    mode: "free",
    folders: [f.project],
    members: [
      { name: "Codex", role: "后端", engine: "codex", executionMode: "project" },
      { name: "Antigravity", role: "全栈", engine: "antigravity", executionMode: "full" },
    ],
  }).space;
  const groupSession = f.relay.createSession({ project: f.project, engine: "codex", spaceId: space.id });
  const groupRes = await f.api("GET", `/api/commands?engine=group&sessionId=${groupSession.id}`);
  assert.equal(groupRes.status, 200);
  assert.equal(groupRes.body.engine, "group");
  assert.equal(groupRes.body.groupContext, true);
  for (const name of [...expectedCore, "swarm"]) {
    const row = groupRes.body.commands.find(c => c.name === name);
    assert.ok(row, `group catalog should include /${name}`);
    if (name !== "compact") assert.equal(row.enabled, true, `group /${name} should be enabled`);
  }

  // Group chat WITHOUT Antigravity member disables /swarm cleanly
  const codexOnly = f.relay.createSpace({
    name: "纯后端组",
    mode: "free",
    folders: [f.project],
    members: [{ name: "CodexA", engine: "codex", executionMode: "project" }],
  }).space;
  const codexGroup = f.relay.createSession({ project: f.project, engine: "codex", spaceId: codexOnly.id });
  const codexGroupRes = await f.api("GET", `/api/commands?engine=group&sessionId=${codexGroup.id}`);
  const swarmRow = codexGroupRes.body.commands.find(c => c.name === "swarm");
  assert.equal(swarmRow.enabled, false);
  assert.match(swarmRow.reason, /Antigravity/);
});

test("SSH saved hosts persist safely, reject secrets, and merge into discovery catalog", async t => {
  const f = await createFixture(t);

  // Reject secret fields
  for (const bad of [
    { host: "192.168.1.10", password: "secret" },
    { host: "192.168.1.10", privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    { host: "bad host!", alias: "bad" },
  ]) {
    const rejected = await f.api("POST", "/api/ssh/hosts/save", bad);
    assert.equal(rejected.status, 400);
  }

  // Save a host
  const saved = await f.api("POST", "/api/ssh/hosts/save", {
    alias: "prod-web",
    label: "生产 Web",
    host: "192.168.1.10",
    user: "ubuntu",
    port: 2222,
    identity: "id_ed25519",
    remotePath: "/srv/www",
    os: "Ubuntu 24.04",
    notes: "Nginx + Node API",
    tags: ["prod", "web"],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.host.alias, "prod-web");
  assert.equal(saved.body.host.port, 2222);

  // Duplicate alias rejected with 409
  const dup = await f.api("POST", "/api/ssh/hosts/save", {
    alias: "PROD-WEB",
    host: "192.168.1.99",
  });
  assert.equal(dup.status, 409);

  // Discovery keeps legacy hosts exact and adds savedHosts + unified catalog without secrets
  const disc = await f.api("GET", "/api/ssh/discovery");
  assert.equal(disc.status, 200);
  assert.deepEqual(disc.body.hosts, [{ id: "cfg-db", host: "10.0.0.20", user: "postgres", port: 2200, identity: "id_ed25519" }]);
  assert.equal(disc.body.savedHosts.length, 1);
  assert.equal(disc.body.catalog.length, 2);
  const webEntry = disc.body.catalog.find(h => h.alias === "prod-web");
  const dbEntry = disc.body.catalog.find(h => h.alias === "cfg-db");
  assert.ok(webEntry && dbEntry);
  assert.equal(webEntry.source, "saved");
  assert.equal(webEntry.remotePath, "/srv/www");
  assert.equal(webEntry.os, "Ubuntu 24.04");
  assert.equal(Object.hasOwn(webEntry, "identity"), false, "catalog must not expose identity filename");
  assert.equal(Object.hasOwn(dbEntry, "identity"), false, "catalog must not expose identity filename");

  // Persists on disk in dataDir/ssh-hosts.json
  const persisted = JSON.parse(await fs.readFile(path.join(f.dataDir, "ssh-hosts.json"), "utf8"));
  assert.equal(persisted.hosts.length, 1);
  assert.equal(persisted.hosts[0].alias, "prod-web");

  // Remove host
  const removed = await f.api("POST", "/api/ssh/hosts/remove", { id: saved.body.host.id });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.removed, true);
  assert.equal(removed.body.savedHosts.length, 0);
  assert.equal(removed.body.catalog.length, 1);
});

test("parseSshSlashTokens and extractPromptDirective ignore code spans and parse single/multi/group syntax", () => {
  assert.deepEqual(parseSshSlashTokens("/ssh prod-web 检查日志"), ["prod-web"]);
  assert.deepEqual(parseSshSlashTokens("@全体成员 /ssh prod-web /ssh cfg-db 对比配置"), ["prod-web", "cfg-db"]);
  assert.deepEqual(parseSshSlashTokens("排查一下\n／ssh 192.168.1.10，看看内存"), ["192.168.1.10"]);
  assert.deepEqual(parseSshSlashTokens("路径 /usr/ssh/config 和 `/ssh inline-code` 以及\n```\n/ssh fenced-host\n```"), []);

  assert.deepEqual(normalizeSshHostIds(["prod-web", "PROD-WEB", "cfg-db"]), ["prod-web", "cfg-db"]);
  assert.throws(() => normalizeSshHostIds("not-an-array"), { statusCode: 400 });

  const goalDir = extractPromptDirective("@全体成员 排查线上\n/goal 把 P99 降到 100ms");
  assert.deepEqual(goalDir.kinds, ["goal"]);
  assert.match(goalDir.promptSuffix, /把 P99 降到 100ms/);

  const comboDir = extractPromptDirective("/ssh prod-web /plan 升级 Nginx");
  assert.deepEqual(comboDir.kinds, ["plan"]);
  assert.match(comboDir.promptSuffix, /计划模式/);

  const codeOnly = extractPromptDirective("```\n/goal fake\n/plan fake\n```");
  assert.equal(codeOnly, null);

  const ctx = sshTargetsContext([{ label: "Web", alias: "prod-web", host: "192.168.1.10", port: 22, user: "ubuntu", identity: "SECRET_KEY_NAME", password: "LEAK" }]);
  assert.match(ctx, /prod-web/);
  assert.match(ctx, /ubuntu@192\.168\.1\.10:22/);
  assert.doesNotMatch(ctx, /SECRET_KEY_NAME|LEAK|identity|password/);
});

test("single chat and group chat inject structured safe SSH host context via /ssh and sshHostIds, plus /goal /plan /review directives", async t => {
  const f = await createFixture(t);
  await f.api("POST", "/api/ssh/hosts/save", {
    alias: "prod-web",
    label: "生产 Web",
    host: "192.168.1.10",
    user: "ubuntu",
    port: 2222,
    identity: "id_ed25519",
    remotePath: "/srv/www",
    os: "Ubuntu 24.04",
    notes: "Nginx + API",
    tags: ["prod"],
  });

  // 1. Single chat inline /ssh <alias>
  const single = f.relay.createSession({ project: f.project, engine: "codex" });
  const r1 = await f.api("POST", `/api/sessions/${single.id}/tasks`, { text: "/ssh prod-web 检查 nginx 502" });
  assert.equal(r1.status, 202);
  await waitUntil(() => f.relay.getTask(r1.body.task.id).status === "completed", 5000);
  const p1 = f.prompts.at(-1).text;
  assert.match(p1, /\[本轮关联 SSH 目标主机\]/);
  assert.match(p1, /ubuntu@192\.168\.1\.10:2222/);
  assert.match(p1, /\/srv\/www/);
  assert.doesNotMatch(p1, /id_ed25519|SYNTHETIC_PRIVATE_KEY/);
  assert.equal(single.messages.find(m => m.role === "user").text, "/ssh prod-web 检查 nginx 502");

  // 2. Single chat explicit composer sshHostIds attachment + /plan collaborationMode
  const r2 = await f.api("POST", `/api/sessions/${single.id}/tasks`, {
    text: "检查数据库连接池配置",
    sshHostIds: ["cfg-db"],
    collaborationMode: "plan",
  });
  assert.equal(r2.status, 202);
  await waitUntil(() => f.relay.getTask(r2.body.task.id).status === "completed", 5000);
  const p2 = f.prompts.at(-1).text;
  assert.match(p2, /postgres@10\.0\.0\.20:2200/);
  assert.match(p2, /\[计划模式要求\]/);
  assert.doesNotMatch(p2, /id_ed25519|SYNTHETIC_PRIVATE_KEY/);

  // 3. Unknown SSH references must fail before a task or message is created.
  const beforeCount = f.prompts.length;
  const beforeTasks = Object.keys(f.relay.store.state.tasks);
  const beforeMessages = single.messages.map(m => m.id);
  for (const input of [
    { text: "检查不存在的机器", sshHostIds: ["ghost-server"] },
    { text: "/ssh ghost-server 检查日志" },
    { text: "/ssh ghost-server 检查日志", sshHostIds: ["prod-web"] },
  ]) {
    const rBad = await f.api("POST", `/api/sessions/${single.id}/tasks`, input);
    assert.equal(rBad.status, 400);
    assert.equal(rBad.body.code, "SSH_HOST_NOT_FOUND");
    assert.match(rBad.body.error, /未找到已录入的 SSH 主机/);
    assert.doesNotMatch(JSON.stringify(rBad.body), /ghost-server/);
  }
  assert.deepEqual(Object.keys(f.relay.store.state.tasks), beforeTasks);
  assert.deepEqual(single.messages.map(m => m.id), beforeMessages);
  assert.equal(f.prompts.length, beforeCount);

  // 4. Team/Group chat (@全体成员 broadcast) with explicit sshHostIds + multiline /goal
  const space = f.relay.createSpace({
    name: "命令协作测试组",
    mode: "free",
    folders: [f.project],
    members: [
      { name: "Codex", role: "后端", engine: "codex", executionMode: "project", brief: "负责后端排查，不要误触发 /plan 或 /ssh cfg-db" },
      { name: "Antigravity", role: "全栈", engine: "antigravity", executionMode: "full", brief: "负责前端与架构" },
    ],
  }).space;
  const group = f.relay.createSession({ project: f.project, engine: "codex", spaceId: space.id });
  const beforeGroup = f.prompts.length;
  const rGroup = await f.api("POST", `/api/sessions/${group.id}/tasks`, {
    text: "@全体成员 排查线上接口超时\n/goal 找到根因并给出修复方案",
    groupBroadcast: true,
    sshHostIds: ["prod-web"],
  });
  assert.equal(rGroup.status, 202);
  assert.equal(rGroup.body.task.groupTaskIds.length, 2);
  for (const tid of rGroup.body.task.groupTaskIds) {
    await waitUntil(() => ["completed", "failed"].includes(f.relay.getTask(tid).status), 5000);
    assert.equal(f.relay.getTask(tid).status, "completed", f.relay.getTask(tid).error);
  }
  const groupPrompts = f.prompts.slice(beforeGroup);
  assert.equal(groupPrompts.length, 2);
  for (const entry of groupPrompts) {
    assert.match(entry.text, /\[本轮关联 SSH 目标主机\]/, `${entry.engine} lane receives SSH context`);
    assert.match(entry.text, /ubuntu@192\.168\.1\.10:2222/, `${entry.engine} lane receives prod-web`);
    assert.match(entry.text, /\[本轮核心目标要求\]/, `${entry.engine} lane receives /goal directive`);
    assert.doesNotMatch(entry.text, /10\.0\.0\.20/, `${entry.engine} must NOT parse /ssh from member brief`);
    assert.doesNotMatch(entry.text, /\[计划模式要求\]/, `${entry.engine} must NOT parse /plan from member brief`);
    assert.doesNotMatch(entry.text, /id_ed25519|SYNTHETIC_PRIVATE_KEY/);
  }
  assert.equal(
    group.messages.find(m => m.role === "user").text,
    "@全体成员 排查线上接口超时\n/goal 找到根因并给出修复方案",
  );

  // 5. Team/Group chat inline /ssh <alias> + /review without sshHostIds
  const beforeInlineGroup = f.prompts.length;
  const rInlineGroup = await f.api("POST", `/api/sessions/${group.id}/tasks`, {
    text: "@全体成员 /ssh cfg-db /review 检查慢查询优化脚本",
    groupBroadcast: true,
  });
  assert.equal(rInlineGroup.status, 202);
  for (const tid of rInlineGroup.body.task.groupTaskIds) {
    await waitUntil(() => ["completed", "failed"].includes(f.relay.getTask(tid).status), 5000);
    assert.equal(f.relay.getTask(tid).status, "completed", f.relay.getTask(tid).error);
  }
  const inlineGroupPrompts = f.prompts.slice(beforeInlineGroup);
  assert.equal(inlineGroupPrompts.length, 2);
  for (const entry of inlineGroupPrompts) {
    assert.match(entry.text, /postgres@10\.0\.0\.20:2200/);
    assert.match(entry.text, /\[代码审查要求\]/);
  }
});

test("direct steer removes sent draft attachments and matching draft text on session and group parent", async t => {
  const f = await createFixture(t);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX7cAAAAASUVORK5CYII=",
    "base64",
  ).toString("base64");

  // Single-session direct steer with image attachment
  const single = f.relay.createSession({ project: f.project, engine: "codex" });
  const keepAtt = f.relay.addAttachment(single.id, { name: "keep.txt", mime: "text/plain", data: Buffer.from("keep").toString("base64") });
  const imgAtt = f.relay.addAttachment(single.id, { name: "shot.png", mime: "image/png", data: png });
  single.draft = "看看这张截图";
  single.busy = true;
  f.relay.jobs.set(single.id, {
    sessionId: single.id,
    engine: "codex",
    protocol: "codex",
    nativeId: "thread-steer-1",
    turnId: "turn-steer-1",
    consumeEvents: true,
    pendingApprovals: new Map(),
    adapter: { canSteer: true, async turnSteer(params) { return { turnId: params.expectedTurnId }; } },
  });
  await f.relay.steer(single.id, {
    text: "看看这张截图",
    attachments: [imgAtt.id],
    expectedTurnId: "turn-steer-1",
    clientRequestId: "steer-img-clean-1",
  });
  assert.deepEqual(single.draftAttachments.map(a => a.id), [keepAtt.id], "sent image removed while unrelated draft attachment kept");
  assert.equal(single.draft, "", "matching draft text cleared");
  f.relay.jobs.delete(single.id);
  single.busy = false;

  // Group-chat direct steer from parent session into member lane clears parent.draftAttachments
  const space = f.relay.createSpace({
    name: "插话清理组",
    mode: "free",
    folders: [f.project],
    members: [{ name: "Codex", engine: "codex", executionMode: "project" }],
  }).space;
  const member = space.members[0];
  const parent = f.relay.createSession({ project: f.project, engine: "codex", spaceId: space.id, memberId: member.id });
  const lane = f.relay.createSession({ project: f.project, engine: "codex", spaceId: space.id, memberId: member.id, parentSessionId: parent.id });
  lane.groupLane = { parentSessionId: parent.id, memberId: member.id };
  parent.groupLanes = { [member.id]: lane.id };
  const grpImg = f.relay.addAttachment(parent.id, { name: "group-shot.png", mime: "image/png", data: png });
  parent.draft = "补充一张群聊截图";
  lane.busy = true;
  f.relay.jobs.set(lane.id, {
    sessionId: lane.id,
    engine: "codex",
    protocol: "codex",
    memberId: member.id,
    nativeId: "thread-lane-1",
    turnId: "turn-lane-1",
    consumeEvents: true,
    pendingApprovals: new Map(),
    adapter: { canSteer: true, async turnSteer(params) { return { turnId: params.expectedTurnId }; } },
  });
  await f.relay.steer(parent.id, {
    laneSessionId: lane.id,
    memberId: member.id,
    text: "补充一张群聊截图",
    attachments: [grpImg.id],
    expectedTurnId: "turn-lane-1",
    clientRequestId: "steer-group-img-clean-1",
  });
  assert.deepEqual(parent.draftAttachments, [], "group parent draftAttachments cleared after direct steer");
  assert.equal(parent.draft, "", "group parent matching draft text cleared");
  f.relay.jobs.delete(lane.id);
  lane.busy = false;
});
