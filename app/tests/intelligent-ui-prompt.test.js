"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const { tmpDir } = require("./helpers");
const { createRelay } = require("../lib/relay");
const { createAppServer } = require("../lib/http");
const { normalizeSettings, createStore } = require("../lib/store");
const { resourceCatalogHint } = require("../lib/mh-resource-tools");
const {
  INTELLIGENT_UI_MODES,
  INTELLIGENT_UI_NATIVE_TYPES,
  DEFAULT_INTELLIGENT_UI_MODE,
  isValidIntelligentUiMode,
  normalizeIntelligentUiMode,
  buildIntelligentUiHint,
} = require("../lib/intelligent-ui-prompt");

function httpJson(port, method, route, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: route,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("intelligent-ui-prompt exposes canonical modes, normalizes safely, and builds 3-layer extensible hints for all 3 modes", () => {
  assert.deepEqual(INTELLIGENT_UI_MODES, ["auto", "on_demand", "plain"]);
  assert.deepEqual(INTELLIGENT_UI_NATIVE_TYPES, [
    "calculator",
    "compare",
    "form",
    "steps",
    "checklist",
    "metrics",
    "table",
    "timeline",
    "quiz",
    "board",
  ]);
  assert.equal(DEFAULT_INTELLIGENT_UI_MODE, "auto");

  for (const mode of ["auto", "on_demand", "plain"]) {
    assert.equal(isValidIntelligentUiMode(mode), true);
    assert.equal(normalizeIntelligentUiMode(mode), mode);
  }
  for (const bad of ["", "off", "always", "AUTO", null, undefined, 123, {}, []]) {
    assert.equal(isValidIntelligentUiMode(bad), false);
    assert.equal(normalizeIntelligentUiMode(bad), "auto");
  }

  // plain -> zero extra tokens
  assert.equal(buildIntelligentUiHint("plain"), "");

  // on_demand -> ultra-compact 1-line explicit-only hint covering all 3 layers
  const onDemand = buildIntelligentUiHint("on_demand");
  assert.equal(onDemand.includes("\n"), false);
  assert.ok(onDemand.length > 60 && onDemand.length <= 240, `unexpected on_demand length: ${onDemand.length}`);
  assert.match(onDemand, /```ui/);
  assert.match(onDemand, /calculator\|compare\|form\|steps\|checklist\|metrics\|table\|timeline\|quiz\|board/);
  assert.match(onDemand, /compose/);
  assert.match(onDemand, /```widget/);
  assert.match(onDemand, /window\.HuixinUI\.fill\(text\)/);
  assert.match(onDemand, /简洁纯文本/);
  assert.equal(onDemand.includes("```chart"), false);

  // auto -> crisp token-lean 3-layer hint (~280-420 chars) covering Layer 1 (10 native types), Layer 2 (compose), Layer 3 (chart + widget + HuixinUI), and plain-text restraint
  const auto = buildIntelligentUiHint("auto");
  assert.equal(auto.includes("\n"), false);
  assert.ok(auto.length >= 280 && auto.length <= 420, `unexpected auto length: ${auto.length}`);
  assert.match(auto, /```ui/);
  for (const kind of INTELLIGENT_UI_NATIVE_TYPES) {
    assert.ok(auto.includes(kind), `auto hint must mention Layer 1 type ${kind}`);
  }
  assert.match(auto, /actions/);
  assert.match(auto, /"fill"\|"send"/);
  assert.match(auto, /type:"compose"/);
  assert.match(auto, /"stack"\|"grid-2"\|"tabs"/);
  assert.match(auto, /chart 代码块/);
  assert.match(auto, /```widget/);
  assert.match(auto, /主题 CSS 变量/);
  assert.match(auto, /window\.HuixinUI\.fill\(text\)/);
  assert.match(auto, /简洁纯文本/);
  // Keep huixin-prompts.test.js non-visual invariant (/```chart/) intact
  assert.equal(auto.includes("```chart"), false);
});

test("store.js defaults intelligentUiMode to 'auto', persists changes across reload, and normalizes invalid stored values", (t) => {
  assert.equal(normalizeSettings({}).intelligentUiMode, "auto");
  assert.equal(normalizeSettings({ intelligentUiMode: "on_demand" }).intelligentUiMode, "on_demand");
  assert.equal(normalizeSettings({ intelligentUiMode: "plain" }).intelligentUiMode, "plain");
  assert.equal(normalizeSettings({ intelligentUiMode: "invalid-mode" }).intelligentUiMode, "auto");

  const dataDir = tmpDir("intelligent-ui-store");
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const store1 = createStore(dataDir);
  assert.equal(store1.state.settings.intelligentUiMode, "auto");
  store1.state.settings = normalizeSettings({ ...store1.state.settings, intelligentUiMode: "on_demand" });
  store1.save();
  store1.close();

  const store2 = createStore(dataDir);
  try {
    assert.equal(store2.state.settings.intelligentUiMode, "on_demand");
  } finally {
    store2.close();
  }
});

test("PATCH /api/settings validates intelligentUiMode strictly and persists all 3 valid modes", async (t) => {
  const dataDir = tmpDir("intelligent-ui-http");
  const publicDir = path.join(dataDir, "public");
  fs.mkdirSync(publicDir, { recursive: true });
  fs.writeFileSync(path.join(publicDir, "index.html"), "<!doctype html><title>iui</title>");

  const relay = createRelay({
    dataDir,
    noModelCalls: true,
    resolveEngines: () => [],
    artifactTimer: false,
    schedules: { timer: false },
    skillRoots: [],
    mcpSources: [],
  });
  const server = createAppServer({ relay, publicDir, port: 0, noModelCalls: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const own = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await relay.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const initial = await httpJson(port, "GET", "/api/settings");
  assert.equal(initial.status, 200);
  assert.equal(initial.json.intelligentUiMode, "auto");

  for (const mode of ["on_demand", "plain", "auto"]) {
    const res = await httpJson(port, "PATCH", "/api/settings", {
      headers: { Origin: own },
      body: { intelligentUiMode: mode },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.intelligentUiMode, mode);
    assert.equal(relay.getSettings().intelligentUiMode, mode);
  }

  for (const bad of ["off", "enabled", "AUTO", "", null, 42, true, {}]) {
    const res = await httpJson(port, "PATCH", "/api/settings", {
      headers: { Origin: own },
      body: { intelligentUiMode: bad },
    });
    assert.equal(res.status, 400, `Expected 400 for intelligentUiMode=${JSON.stringify(bad)}`);
    assert.match(res.json.error, /intelligentUiMode/);
    assert.equal(relay.getSettings().intelligentUiMode, "auto");
  }
});

test("resourceCatalogHint integrates Intelligent UI protocol hint by setting mode while preserving pi-sdk invariants", () => {
  const project = path.resolve("synthetic-iui-project");
  let mode = "auto";
  const relay = {
    getSettings: () => ({ intelligentUiMode: mode }),
    listProjects: () => ({ projects: [{ id: "p", path: project }] }),
    getCapabilityCatalog: () => ({ status: "cold", skills: [] }),
  };
  const active = { contextEvidenceConfigured: true, contextEvidenceHandle: { resourceTools: {} } };

  // auto mode injects 3-layer extensible ```ui / compose / ```widget hint for codex & acp
  const codexAuto = resourceCatalogHint(relay, { project }, { ...active, protocol: "codex" });
  assert.match(codexAuto, /```ui/);
  assert.match(codexAuto, /calculator\|compare\|form\|steps\|checklist\|metrics\|table\|timeline\|quiz\|board/);
  assert.match(codexAuto, /type:"compose"/);
  assert.match(codexAuto, /```widget/);
  assert.match(codexAuto, /window\.HuixinUI\.fill\(text\)/);
  const acpAuto = resourceCatalogHint(relay, { project }, { ...active, protocol: "acp" });
  assert.match(acpAuto, /```ui/);
  assert.match(acpAuto, /```widget/);

  // on_demand mode injects 1-line conditional hint
  mode = "on_demand";
  const codexOnDemand = resourceCatalogHint(relay, { project }, { ...active, protocol: "codex" });
  assert.match(codexOnDemand, /仅当用户明确要求交互组件/);
  assert.match(codexOnDemand, /```ui/);

  // plain mode injects zero Intelligent UI hint tokens
  mode = "plain";
  assert.equal(resourceCatalogHint(relay, { project }, { ...active, protocol: "codex" }), "");
  assert.equal(resourceCatalogHint(relay, { project }, { ...active, protocol: "acp" }), "");

  // options.intelligentUiMode overrides relay.getSettings()
  assert.match(
    resourceCatalogHint(relay, { project }, { ...active, protocol: "codex" }, { intelligentUiMode: "auto" }),
    /```ui/
  );

  // pi-sdk invariant remains empty when catalog is cold
  mode = "auto";
  assert.equal(resourceCatalogHint(relay, { project }, { ...active, protocol: "pi-sdk" }), "");
  assert.equal(resourceCatalogHint(relay, { project }, { ...active, protocol: "codex", contextEvidenceConfigured: false }), "");
});
