"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isAllowedRequest } = require("../lib/http");
const { parseArgs } = require("../server");
const fs = require("node:fs");
const path = require("node:path");

test("HTTP only allows local Host/Origin", () => {
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1:8787" } }, 8787), true);
  assert.equal(isAllowedRequest({ headers: { host: "localhost:8787" } }, 8787), true);
  assert.equal(isAllowedRequest({ headers: { host: "evil.com" } }, 8787), false);
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1:8787", origin: "http://evil.com" } }, 8787), false);
  assert.equal(isAllowedRequest({ headers: { host: "127.0.0.1:9999" } }, 8787), false);
});

test("server args keep no-model-calls and do not invent a default model", () => {
  const args = parseArgs(["--no-model-calls", "--port", "8899"]);
  assert.equal(args.noModelCalls, true);
  assert.equal(args.port, 8899);
  assert.equal(Object.prototype.hasOwnProperty.call(args, "model"), false);
});

test("the default frontend ships in the source tree and --public-dir still overrides it", () => {
  const { PUBLIC_DIR } = require("../server");
  assert.equal(PUBLIC_DIR, path.resolve(__dirname, "../../v05"));
  assert.ok(fs.statSync(path.join(PUBLIC_DIR, "index.html")).isFile());
  assert.equal(parseArgs([]).publicDir, process.env.AGENT_RELAY_PUBLIC_DIR
    ? path.resolve(process.env.AGENT_RELAY_PUBLIC_DIR) : PUBLIC_DIR);
  assert.equal(parseArgs(["--public-dir", "fixture-ui"]).publicDir, path.resolve("fixture-ui"));
});
