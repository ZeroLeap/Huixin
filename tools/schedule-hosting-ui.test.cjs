"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("failed Windows task removal leaves a visible warning and retry action until confirmed", async () => {
  const messages = [];
  const calls = [];
  let response;
  const MH = {
    model: { online: true }, actions: {}, views: {}, on() {}, icon: () => "", sym: () => "",
    esc: (text) => String(text).replaceAll("<", "&lt;"),
    toast: (text, opts) => messages.push([text, opts.icon]),
    api: { post: async (url) => {
      calls.push(url);
      return response;
    } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../v05/js/view-schedules.js"), "utf8"), { window: { MH, addEventListener() {} } });
  const status = { supported: true, enabled: false, lastError: "<denied>", registeredCount: 1 };
  response = { ok: false, errors: ["denied"], status };
  await MH.actions["sch-sys-uninstall"]();
  assert.equal(messages[0][1], "alert-triangle");
  const warning = MH.views.schedules.render();
  assert.match(warning, /&lt;denied>/);
  assert.match(warning, /data-action="sch-sys-uninstall"/);
  assert.doesNotMatch(warning, /关软件会停跑/);

  response = { ok: true, status: { ...status, lastError: "" } };
  await MH.actions["sch-sys-uninstall"]();
  assert.equal(messages[1][1], "alert-triangle");
  assert.match(MH.views.schedules.render(), /Windows 中仍有任务/);

  response = { ok: true, status: { ...status, lastError: "", registeredCount: 0 } };
  await MH.actions["sch-sys-uninstall"]();
  assert.equal(messages[2][1], "check-circle");
  assert.doesNotMatch(MH.views.schedules.render(), /sch-sys-uninstall/);

  response = { ok: true, status: { ...status, enabled: true, lastError: "无法查询" } };
  await MH.actions["sch-sys-sync"]();
  assert.equal(messages[3][1], "alert-triangle");
  assert.match(MH.views.schedules.render(), /无法查询/);
  assert.deepEqual(calls, [...Array(3).fill("/api/schedules/system-uninstall"), "/api/schedules/system-sync"]);
});
