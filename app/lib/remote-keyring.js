"use strict";

const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");

const digest = value => createHash("sha256").update(value).digest("hex");
const failure = reason => Object.assign(new Error("remote_credential_" + reason), {statusCode: 503});
const account = "Huixin";

// The shared macOS adapter normally puts -w in argv. For this fixed command,
// send only validated ASCII words (generated identifiers and Base64) over stdin.
function writeMacSecret(file, args, options, callback) {
  if (args[0] !== "add-generic-password" || !args.every(word => /^[A-Za-z0-9_+./=-]+$/.test(word))) {
    throw failure("write_failed");
  }
  const child = execFile(file, ["-i"], options, callback);
  child.stdin.on("error", () => child.kill());
  child.stdin.end(args.join(" ") + "\n");
}

function createRemoteKeyring(dataDir, injected) {
  // One slot per desktop profile. Never accept a credential name from disk or HTTP.
  const targetName = "com.huixin.remote." + digest(dataDir);
  const keyring = injected || (process.platform === "win32" ? require("./win-keyring")
    : process.platform === "darwin" ? require("./macos-keychain") : null);
  const scope = config => digest(JSON.stringify([config.serverUrl, config.shareMode, config.sessionIds,
    config.v2 === true, config.workbench === true]));
  async function call(method, input, options, reason) {
    if (!keyring) throw failure("unavailable");
    let result;
    try { result = await keyring[method](input, options); }
    catch { throw failure(reason); }
    if (result?.ok !== true) throw failure(result?.code === "CRED_BLOB_TOO_LARGE" ? "too_large" : reason);
    return result;
  }
  async function read(config) {
    const result = await call("readGenericCredential", targetName, {account}, "read_failed");
    if (!result.found) throw failure("missing");
    let record;
    try { record = JSON.parse(Buffer.from(result.blobBase64, "base64").toString("utf8")); }
    catch { throw failure("invalid"); }
    if (record?.scope !== scope(config) || typeof record.token !== "string" || !/^\S{32,4096}$/.test(record.token)) {
      throw failure("invalid");
    }
    return record.token;
  }
  async function write(config, token) {
    const blobBase64 = Buffer.from(JSON.stringify({scope: scope(config), token})).toString("base64");
    const mac = !injected && process.platform === "darwin";
    await call("writeGenericCredential", {targetName, userName: account, blobBase64},
      mac ? {execFile: writeMacSecret} : {}, "write_failed");
    // security -i can exit normally even when an individual command failed.
    if (mac && await read(config) !== token) throw failure("write_failed");
  }
  async function remove() {
    await call("deleteGenericCredential", targetName, {account}, "delete_failed");
  }
  return {read, write, remove};
}

module.exports = {createRemoteKeyring};
