"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("../lib/relay");
const { createMemoryVault } = require("../lib/model-sources");
const { ContextEvidenceProxy } = require("../lib/context-evidence-mcp");
const { waitUntil } = require("./helpers");

test("slow viewers get only the latest browser action and lose access immediately after lane reassignment", t => {
  const { createSessionPush } = require("../lib/session-push");
  const { EventEmitter } = require("node:events");
  const parent = { id: "parent", spaceId: "team", groupLanes: { a: "lane" } };
  const lane = { id: "lane", spaceId: "team", parentSessionId: "parent", groupLane: { parentSessionId: "parent", memberId: "a" } };
  const push = createSessionPush({ lookup: id => ({ parent, lane })[id] });
  const frames = [];
  const res = Object.assign(new EventEmitter(), { writableNeedDrain: true, write(frame) { frames.push(frame); return true; } });
  t.after(push.subscribe(parent.id, res));
  const action = revision => push.emitBrowserActivity(lane, { generation: "page", revision, op: "snapshot", at: 5000 + revision });
  action(1);
  action(2);
  assert.equal(frames.length, 0);
  res.writableNeedDrain = false;
  res.emit("drain");
  assert.equal(frames.length, 1);
  assert.match(frames[0], /"revision":2/);
  res.writableNeedDrain = true;
  action(3);
  parent.groupLanes.a = "replacement";
  res.writableNeedDrain = false;
  res.emit("drain");
  action(4);
  assert.equal(frames.length, 1);
});

// Use the actual team scheduler and the per-thread loopback resource transport.
// Only the model adapter and page driver are simulated. No browser or CLI starts.
test("two concurrent Codex members keep independent mh_browse pages, live pointers and Stop controls",
  { timeout: 20000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "huixin-team-browser-"));
    const project = path.join(root, "project"), home = path.join(root, "empty-home");
    const rows = [{ id: "codex", found: true }];
    const scanner = { peek: () => rows, status: () => ({ scanning: false }), subscribe: () => () => {},
      async commandFor() { return "synthetic-never-executed"; }, async close() {},
      async scan() { assert.fail("unexpected CLI scan"); } };
    const clients = new Map(), release = Promise.withResolvers();
    const clicks = [];
    let relay, threadNumber = 0, pages = 0;
    t.after(async () => {
      release.resolve();
      try { await relay?.close(); }
      finally {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
        assert.match(path.basename(root), /^huixin-team-browser-/);
        await fs.rm(root, { recursive: true, force: true });
      }
    });
    await fs.mkdir(project);
    await fs.mkdir(home);
    relay = createRelay({
      dataDir: path.join(root, "data"), libraryHome: home, integrationEnv: {}, skillRoots: [], mcpSources: [],
      nativeHistory: { home, env: {}, roots: { codex: [], grok: [], claude: [], kimi: [], kimi2: [], pi: [], dsh: [] } },
      engineScanner: scanner, harnessScanner: scanner, resolveEngines: () => rows, modelSourceVault: createMemoryVault(),
      git: { run: async () => ({ ok: false }) }, artifactTimer: false, schedules: { timer: false }, projectMenu: { timer: false },
      createManagedBrowser({ onAction }) {
        pages++;
        let url;
        const snapshot = () => ({ url, title: url, text: url, elements: [] });
        return {
          async navigate(address) { url = address; return snapshot(); },
          snapshot,
          async clickAt(x, y) {
            clicks.push([url, x, y]);
            onAction({ op: "clickAt", x, y, at: Date.now() });
          },
          async close() {},
        };
      },
      createCodex() {
        const id = "fixture-" + ++threadNumber;
        let client;
        return {
          async start() {}, async initialize() {},
          async threadStart({ config }) {
            assert.equal(config["mcp_servers.mh_browser"], undefined);
            const { env } = config["mcp_servers.mh_context_evidence"];
            client = new ContextEvidenceProxy({ url: env.MH_CONTEXT_EVIDENCE_BRIDGE_URL, token: env.MH_CONTEXT_EVIDENCE_BRIDGE_TOKEN });
            await client.attach();
            return { thread: { id } };
          },
          async runTurn() {
            clients.set(id, client);
            await release.promise;
            return { status: "completed", text: "done", turnId: "turn-" + id, completed: { status: "completed" }, executionEnded: true };
          },
          async close() { await client?.detach(); return { cleanupVerified: true }; },
        };
      },
    });
    relay.patchSettings({ autoCollectArtifacts: false, maxConcurrentTasks: 4, maxConcurrentPerEngine: 4 });
    relay.createProject({ path: project });
    const { space } = relay.createSpace({ name: "Test team", mode: "mention", folders: [project],
      members: ["Alpha", "Beta"].map(name => ({ name, engine: "codex", executionMode: "full" })) });
    const parent = relay.createSession({ project, spaceId: space.id, engine: "codex" });
    const tasks = space.members.map(member => relay.enqueueTask({ sessionId: parent.id, memberId: member.id, text: "Inspect your page" }));
    await waitUntil(() => clients.size === 2, 6000);
    const ids = tasks.map(task => task.laneSessionId);
    assert.notEqual(ids[0], ids[1]);
    const watch = id => {
      const events = [];
      const off = relay.subscribe(id, { write(frame) {
        if (frame.startsWith("event: browser-activity\n")) events.push(JSON.parse(frame.split("\ndata: ")[1]));
        return true;
      } });
      t.after(off);
      return events;
    };
    const teamEvents = watch(parent.id), firstEvents = watch(ids[0]), unrelated = watch("unrelated"), globalEvents = watch(null);
    const urls = ["https://alpha.invalid/", "https://beta.invalid/"];
    const states = () => ids.map(id => relay.managedBrowser.state(id));
    const browse = (i, args) => clients.get(relay.getJob(ids[i]).nativeId).resource("mh_browse", args);
    const loaded = await Promise.all(urls.map((url, i) => browse(i, { op: "navigate", url })));
    assert.deepEqual(loaded.map(page => page.url), urls);
    assert.equal(pages, 2);
    assert.equal(relay.managedBrowser.state(parent.id).enabled, false);
    const [a, b] = states();
    assert.notEqual(a.generation, b.generation);
    assert.notEqual(a.documentId, b.documentId);
    assert.deepEqual([a.url, b.url], urls);
    await Promise.all([11, 82].map((x, i) => browse(i, { op: "clickAt", x, y: 40 })));
    assert.deepEqual(states().map(s => [s.aiActive, s.aiAction.op, s.aiAction.x]), [[true, "clickAt", 11], [true, "clickAt", 82]]);
    await relay.managedBrowser.action(ids[0], { op: "stopAI", expectedGeneration: a.generation });
    await assert.rejects(browse(0, { op: "clickAt", x: 99, y: 40 }), { statusCode: 403 });
    assert.equal((await browse(1, { op: "clickAt", x: 68, y: 40 })).url, urls[1]);
    assert.deepEqual(states().map(s => [s.aiStopped, s.aiAction?.x, s.capabilities.turnAccess]), [[true, undefined, false], [false, 68, true]]);
    assert.deepEqual(clicks.filter(([url]) => url === urls[0]), [[urls[0], 11, 40]]);
    assert.deepEqual(clicks.filter(([url]) => url === urls[1]), [[urls[1], 82, 40], [urls[1], 68, 40]]);
    assert.deepEqual(firstEvents.map(e => e.op), ["navigate", "clickAt"]);
    assert.deepEqual(teamEvents.filter(e => e.sessionId === ids[0]), firstEvents);
    assert.deepEqual(teamEvents.filter(e => e.sessionId === ids[1]).map(e => e.op), ["navigate", "clickAt", "clickAt"]);
    assert.deepEqual([...globalEvents, ...unrelated], []);
    for (const event of teamEvents) {
      assert.deepEqual(Object.keys(event).sort(), ["at", "generation", "op", "revision", "sessionId"]);
      assert.equal(event.generation, relay.managedBrowser.state(event.sessionId).generation);
      assert.ok(Number.isSafeInteger(event.revision) && Number.isSafeInteger(event.at));
    }
    release.resolve();
    await waitUntil(() => tasks.every(t => relay.getTask(t.id).status === "completed"), 6000);
    assert.deepEqual(states().map(s => [s.url, s.capabilities.turnAccess]), urls.map(url => [url, false]));
  });
