"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, getEventListeners } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { attachCapabilityCatalog } = require("../lib/capability-catalog");
const { attachNativeCatalogOverlay } = require("../lib/native-integration-catalog");
const { serveResourceRoute } = require("../lib/resource-http");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"mh-catalog-epoch-"));
  t.after(() => {
    assert.equal(path.dirname(home),path.resolve(os.tmpdir()));
    assert.match(path.basename(home),/^mh-catalog-epoch-/);
    fs.rmSync(home,{recursive:true,force:true});
  });
  const scope = {engine:"codex",sessionId:"s"};
  const sessions = {s:{id:"s",engine:"codex",project:home}, other:{id:"other",engine:"codex",project:home}};
  const relay = {
    getSession: id => sessions[id], getJob: () => null, runtimes:new Map(),
    _protocol: engine => engine, store:{state:{connections:{}}},
    // Evaluated once for each worker. The empty fixture has no plugin rows.
    customPluginSkillRoots() { relay.scans++; relay.onScan?.(); return []; },
    scans:0, assemblies:0
  };
  attachCapabilityCatalog(relay,{libraryHome:home,dataDir:home,skillRoots:[],mcpSources:[]},{
    projects: () => [{cwd:home}], servers: () => [], skills() { relay.assemblies++; return []; }
  });
  return {relay,scope,sessions,snapshot:path.join(home,"capability-catalog-summaries.json")};
}

test("same binding coalesces invalidated callers with an in-flight new epoch", async t => {
  const {relay,scope,snapshot} = fixture(t);
  const original = [relay.prepareCapabilityCatalog(scope),relay.prepareCapabilityCatalog(scope)];
  relay.invalidateCapabilityCatalog();
  const all = await Promise.all([...original,relay.prepareCapabilityCatalog(scope)]);
  assert.equal(relay.scans,2);
  assert.equal(relay.assemblies,1);
  assert.ok(all.every(view => view.status === "ready" && view.revision === all[0].revision));
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(snapshot,"utf8")).entries).length,1);
});

test("a second invalidation during retry fails closed and leaves no stale summary", async t => {
  const {relay,scope,snapshot} = fixture(t);
  relay.onScan = () => queueMicrotask(() => relay.invalidateCapabilityCatalog());
  await assert.rejects(relay.prepareCapabilityCatalog(scope),{statusCode:409});
  assert.equal(relay.scans,2);
  assert.equal(relay.assemblies,0);
  assert.equal(fs.existsSync(snapshot),false);
  relay.onScan = null;
  assert.equal((await relay.prepareCapabilityCatalog(scope)).status,"ready");
});

test("permission and connection changes cannot migrate a caller to another binding", async t => {
  const {relay,scope,sessions,snapshot} = fixture(t);
  const first = relay.prepareCapabilityCatalog(scope);
  sessions.s.permissionRevision = 1;
  relay.invalidateCapabilityCatalog();
  await assert.rejects(first,{statusCode:409});
  assert.equal(relay.scans,1);
  const second = relay.prepareCapabilityCatalog(scope);
  relay.store.state.connections.codex = {identityRevision:42};
  await assert.rejects(second,{statusCode:409});
  assert.equal(relay.scans,2);
  assert.equal(fs.existsSync(snapshot),false);
});

test("each waiter rechecks its own session even when sharing the same scan", async t => {
  const {relay,scope,sessions} = fixture(t);
  const live = relay.prepareCapabilityCatalog(scope);
  const changed = relay.prepareCapabilityCatalog({...scope,sessionId:"other"});
  sessions.other.project = path.dirname(sessions.other.project);
  const [view] = await Promise.all([live,assert.rejects(changed,{statusCode:409})]);
  assert.equal(view.status,"ready");
  assert.equal(relay.scans,1);
});

test("aborting one caller preserves the shared worker and removes its signal listener", async t => {
  const {relay,scope} = fixture(t), controller = new AbortController();
  const dropped = relay.prepareCapabilityCatalog(scope,{signal:controller.signal});
  const kept = relay.prepareCapabilityCatalog(scope);
  controller.abort();
  await assert.rejects(dropped,{name:"AbortError"});
  assert.equal(getEventListeners(controller.signal,"abort").length,0);
  assert.equal((await kept).status,"ready");
  assert.equal(relay.scans,1);
  assert.equal(relay.assemblies,1);
});

test("cancelled jobs leave no summary, release queued slots and allow fresh callers", async t => {
  const {relay,scope,snapshot} = fixture(t), controller = new AbortController();
  const options = {signal:controller.signal};
  const reads = ["codex","claude","pi","antigravity"].map(engine =>
    assert.rejects(relay.prepareCapabilityCatalog({engine},options),{name:"AbortError"}));
  assert.equal(relay.scans,2);
  controller.abort();
  await Promise.all(reads);
  await assert.rejects(relay.prepareCapabilityCatalog(scope,options),{name:"AbortError"});
  assert.equal(getEventListeners(controller.signal,"abort").length,0);
  assert.equal(fs.existsSync(snapshot),false);
  assert.equal((await relay.prepareCapabilityCatalog(scope)).status,"ready");
  assert.equal(relay.scans,3);
  assert.equal(relay.assemblies,1);
});

test("a native overlay waiter can leave after a base cache hit without closing a shared adapter", async t => {
  const {relay,scope,sessions} = fixture(t), controller = new AbortController();
  await relay.prepareCapabilityCatalog(scope);
  sessions.s.nativeId = "thread";
  relay.runtimes.set("s",{engine:"codex",nativeId:"thread",adapter:{}});
  let release, reads = 0;
  relay.sessionIntegrations = () => new Promise(resolve => { reads++; release = resolve; });
  attachNativeCatalogOverlay(relay);
  const dropped = relay.prepareCapabilityCatalog(scope,{signal:controller.signal});
  const kept = relay.prepareCapabilityCatalog(scope);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(dropped,{name:"AbortError"});
  assert.equal(reads,1);
  release({mcp:{state:"loaded",servers:[]},skills:{state:"loaded",items:[]}});
  assert.equal((await kept).nativeStatus,"reported");
  assert.equal(getEventListeners(controller.signal,"abort").length,0);
});

test("a cached base invalidated while waiting on the native overlay is refreshed exactly once", async t => {
  const {relay,scope,sessions} = fixture(t);
  await relay.prepareCapabilityCatalog(scope);
  sessions.s.nativeId = "thread";
  relay.runtimes.set("s",{engine:"codex",nativeId:"thread",adapter:{}});
  let release, reads = 0;
  relay.sessionIntegrations = () => new Promise(resolve => { reads++; release = resolve; });
  attachNativeCatalogOverlay(relay);
  const preparing = relay.prepareCapabilityCatalog(scope);
  await new Promise(resolve => setImmediate(resolve));
  relay.invalidateCapabilityCatalog();
  release({mcp:{state:"loaded",servers:[]},skills:{state:"loaded",items:[]}});
  const view = await preparing;
  assert.equal(view.status,"ready");
  assert.equal(view.revision,relay.getCapabilityCatalog(scope).revision);
  assert.equal(relay.scans,2);
  assert.equal(reads,1);
});

test("prepare HTTP route accepts normal request completion, cancels disconnects and detaches handlers", async () => {
  for (const event of ["complete","close","aborted","disconnect"]) {
    const host = "127.0.0.1:1234", origin = "http://" + host;
    const req = Object.assign(new EventEmitter(),{method:"POST",headers:{host,origin},
      socket:{remoteAddress:"127.0.0.1"}, complete:event !== "close"});
    const res = Object.assign(new EventEmitter(),{setHeader() {}});
    const sent = [];
    let signal;
    const relay = { async prepareCapabilityCatalog(input,options) {
      signal = options.signal;
      if (event === "disconnect") res.emit("close");
      else req.emit(event === "aborted" ? event : "close");
      signal.throwIfAborted();
      return {status:"ready"};
    }};
    const handled = await serveResourceRoute(req,res,new URL(origin + "/api/capability-catalog/prepare"),relay,{
      port:1234, isLocalHostname: host => host === "127.0.0.1", hostParts: host => new URL("http://" + host),
      readJson: async () => ({engine:"codex"}), sendJson: (_,status) => sent.push(status)
    });
    assert.equal(handled,true);
    assert.equal(signal.aborted,event !== "complete");
    assert.deepEqual(sent,event === "complete" ? [200] : []);
    assert.equal(req.listenerCount("close") + req.listenerCount("aborted") + res.listenerCount("close"),0);
  }
});
