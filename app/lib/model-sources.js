"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const macosKeychain = require("./macos-keychain");
const {validateReasoning, validateSnapshot, freezeReasoning, projectReasoning, reasoningProfiles} = require("./pi-model-reasoning");

const {normalizeOutputBudget} = require("./pi-output-policy");
const {normalizeNativeSearch, nativeSearchProfile} = require("./web-native-source");
const {parseModelCatalog, modelMetadataBinding, validateModelMetadata, catalogEndpoint, validMetadataTimestamp} = require("./pi-model-metadata");

const KINDS = Object.freeze(["official", "openai-compatible", "cpa", "magpie"]);
const TOPOLOGIES = Object.freeze(["direct", "cli-backed", "unknown"]);
const APIS = Object.freeze(["openai-completions", "openai-responses", "anthropic-messages"]);
const SOURCE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const record = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const fail = (code, statusCode = 400) => Object.assign(new Error(code), { statusCode });
const copy = value => JSON.parse(JSON.stringify(value));
const PROTECTED_OPERATIONS = ["protect", "unprotect", "read", "write", "unknown"];
const PROTECTED_FAILURES = ["platform_unsupported", "invalid_operation", "process_start_failed", "process_io_failed", "timeout", "process_failed", "invalid_output", "record_read_failed", "record_invalid", "transform_failed", "record_write_failed"];

function protectedFailure(operation, reason) {
  return Object.assign(fail("protected_store_unavailable", 503), { credentialFailure: { operation, reason } });
}
function publicCredentialFailure(error) {
  const diagnostic = error?.credentialFailure;
  if (error?.message === "protected_store_unavailable" && record(diagnostic)
      && PROTECTED_OPERATIONS.includes(diagnostic.operation) && PROTECTED_FAILURES.includes(diagnostic.reason)) {
    return { operation: diagnostic.operation, reason: diagnostic.reason };
  }
  return null;
}
function withCredentialFailure(target, error) {
  const diagnostic = publicCredentialFailure(error);
  if (diagnostic) target.credentialFailure = diagnostic;
  return target;
}

function keys(value, allowed) {
  if (!record(value) || Object.keys(value).some(key => !allowed.includes(key))) throw fail("invalid_model_source_fields");
}
function text(value, limit, code) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) throw fail(code);
  return value.trim();
}
function sourceId(value) {
  if (typeof value !== "string" || !SOURCE_ID.test(value)) throw fail("invalid_model_source_id");
  return value;
}
function baseUrl(value) {
  let url;
  try { url = new URL(text(value, 2048, "invalid_model_source_url")); }
  catch { throw fail("invalid_model_source_url"); }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))) {
    throw fail("invalid_model_source_url");
  }
  return url.href.replace(/\/$/, "");
}
function validateMetadata(value, {saved = false} = {}) {
  const out = {
    id: sourceId(value.id), name: text(value.name, 120, "invalid_model_source_name"),
    kind: value.kind, executionTopology: value.executionTopology,
    baseUrl: baseUrl(value.baseUrl), api: value.api,
  };
  if (!KINDS.includes(out.kind)) throw fail("invalid_model_source_kind");
  if (!TOPOLOGIES.includes(out.executionTopology)) throw fail("invalid_model_source_topology");
  if (!APIS.includes(out.api)) throw fail("unsupported_model_source_api");
  if (Object.hasOwn(value, "nativeSearch")) { out.nativeSearch = normalizeNativeSearch(value.nativeSearch); nativeSearchProfile(out); }
  if (!Array.isArray(value.models) || !value.models.length || value.models.length > 100) throw fail("invalid_model_source_models");
  out.models = value.models.map(model => {
    keys(model, ["id", "name", "input", "inputSource", "reasoning", "reasoningSnapshot", "outputBudget"]);
    const id = text(model.id, 256, "invalid_model_source_model");
    const clearingInput = !saved && Object.hasOwn(model, "input") && model.input === null;
    if (clearingInput && Object.hasOwn(model, "inputSource")) throw fail("invalid_model_source_input");
    if (Object.hasOwn(model, "input") && !clearingInput && (!Array.isArray(model.input) || !model.input.includes("text")
      || model.input.some(kind => !["text", "image"].includes(kind)) || new Set(model.input).size !== model.input.length)) throw fail("invalid_model_source_input");
    if (Object.hasOwn(model, "inputSource") && (!Object.hasOwn(model, "input") || !["endpoint", "user"].includes(model.inputSource))) throw fail("invalid_model_source_input");
    return {id, name: model.name == null ? id : text(model.name, 256, "invalid_model_source_model"),
      ...(Object.hasOwn(model, "input") && !clearingInput ? {
        input: model.input.includes("image") ? ["text", "image"] : ["text"],
        ...(Object.hasOwn(model, "inputSource") ? {inputSource: model.inputSource} : {}),
      } : {}),
      ...(Object.hasOwn(model, "outputBudget") ? {outputBudget: normalizeOutputBudget(model.outputBudget)} : {}),
      ...(Object.hasOwn(model, "reasoning") ? {reasoning: validateReasoning(model.reasoning, out.api, {strictProfiles: !saved})} : {}),
      ...(Object.hasOwn(model, "reasoningSnapshot") ? {reasoningSnapshot: validateSnapshot(model.reasoningSnapshot)} : {})};
  });
  if (new Set(out.models.map(model => model.id)).size !== out.models.length) throw fail("duplicate_model_source_model");
  return out;
}

// Explicit user action only: directory discovery does not save credentials or run a model.
async function discoverModels(body, {fetchImpl = globalThis.fetch, timeoutMs = 15000, signal, kind} = {}) {
  keys(body, ["baseUrl", "api", "credential"]);
  const endpoint = catalogEndpoint(baseUrl(body.baseUrl), kind);
  if (!APIS.includes(body.api)) throw fail("unsupported_model_source_api");
  if (Object.hasOwn(body, "credential") && (typeof body.credential !== "string" || !body.credential.trim() || body.credential.length > 16384 || /[\u0000-\u001f\u007f]/.test(body.credential))) {
    throw fail("invalid_model_source_credential");
  }
  const headers = {accept: "application/json"};
  if (body.api === "anthropic-messages") {
    headers["anthropic-version"] = "2023-06-01";
    if (body.credential) headers["x-api-key"] = body.credential;
  } else if (body.credential) headers.authorization = "Bearer " + body.credential;
  const controller = new AbortController();
  let reader, timer, onCancel;
  const cancelled = new Promise((_, reject) => {
    onCancel = () => {
      controller.abort();
      reject(fail("model_sources_closed", 409));
    };
    if (signal?.aborted) onCancel(); else signal?.addEventListener("abort", onCancel, {once: true});
  });
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(fail("model_discovery_timeout", 504));
    }, timeoutMs);
  });
  const request = (async () => {
    const response = await fetchImpl(endpoint, {method: "GET", headers, redirect: "error", signal: controller.signal});
    if (controller.signal.aborted) { response.body?.cancel().catch(() => {}); throw fail("model_sources_closed", 409); }
    if (!response.ok) throw fail(response.status === 401 || response.status === 403 ? "model_discovery_auth_failed" : "model_discovery_upstream_failed", 502);
    const limit = 2 * 1024 * 1024;
    if (Number(response.headers.get("content-length")) > limit) throw fail("model_discovery_too_large", 502);
    if (!response.body) throw fail("model_discovery_invalid_response", 502);
    reader = response.body.getReader();
    const chunks = []; let bytes = 0;
    while (true) {
      const chunk = await reader.read();
      if (controller.signal.aborted) throw fail("model_sources_closed", 409);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw fail("model_discovery_too_large", 502);
      chunks.push(Buffer.from(chunk.value));
    }
    let catalog;
    try { catalog = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw fail("model_discovery_invalid_response", 502); }
    return parseModelCatalog(catalog, {credential: body.credential});
  })();
  try { return await Promise.race([request, deadline, cancelled]); }
  catch (error) {
    if (signal?.aborted) throw fail("model_sources_closed", 409);
    const safeCodes = ["model_discovery_timeout", "model_discovery_auth_failed", "model_discovery_upstream_failed", "model_discovery_too_large", "model_discovery_invalid_response"];
    if (safeCodes.includes(error.message) && error.statusCode) throw error;
    throw fail("model_discovery_unavailable", 502);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCancel);
    controller.abort();
    if (reader) reader.cancel().catch(() => {});
  }
}

function createMemoryVault() {
  const values = new Map();
  return {
    storage: "memory",
    async has(id) { return values.has(sourceId(id)); },
    async get(id) { return values.get(sourceId(id)) ?? null; },
    async set(id, value) { values.set(sourceId(id), value); },
    async remove(id) { values.delete(sourceId(id)); },
    async close() { values.clear(); },
  };
}

// The PowerShell script is fixed. Neither the secret nor ciphertext is interpolated
// into argv, environment variables, temporary scripts, error messages or logs.
const DPAPI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  "  Add-Type -AssemblyName System.Security",
  "  $payload = [Console]::In.ReadToEnd() | ConvertFrom-Json",
  "  $bytes = [Convert]::FromBase64String($payload.data)",
  "  if ($payload.operation -eq 'protect') {",
  "    $result = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "  } elseif ($payload.operation -eq 'unprotect') {",
  "    $result = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "  } else { exit 2 }",
  "  [Console]::Out.Write([Convert]::ToBase64String($result))",
  "} catch { [Console]::Error.Write('protected_store_unavailable'); exit 1 }",
].join("\n");

function runDpapi(operation, data) {
  if (!["protect", "unprotect"].includes(operation)) return Promise.reject(protectedFailure("unknown", "invalid_operation"));
  if (process.platform !== "win32") return Promise.reject(protectedFailure(operation, "platform_unsupported"));
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const executable = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(DPAPI_SCRIPT, "utf16le").toString("base64")];
    let child, finished = false, stdout = "";
    const finish = (reason, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (reason) reject(protectedFailure(operation, reason)); else resolve(value);
    };
    let timer;
    try {
      child = spawn(executable, args, {
        windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
        env: {
          SystemRoot: systemRoot, WINDIR: systemRoot,
          TEMP: process.env.TEMP || systemRoot, TMP: process.env.TMP || systemRoot,
          USERPROFILE: process.env.USERPROFILE || "", APPDATA: process.env.APPDATA || "", LOCALAPPDATA: process.env.LOCALAPPDATA || "",
          PATH: path.join(systemRoot, "System32") + ";" + path.dirname(executable),
        },
      });
    } catch { finish("process_start_failed"); return; }
    timer = setTimeout(() => { child.kill(); finish("timeout"); }, 30000);
    child.on("error", () => finish("process_start_failed"));
    child.stdin.on("error", () => finish("process_io_failed"));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      stdout += chunk;
      if (stdout.length > 100000) { child.kill(); finish("invalid_output"); }
    });
    child.stderr.resume();
    child.on("close", code => {
      if (code !== 0) finish("process_failed");
      else if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stdout)) finish("invalid_output");
      else finish(null, stdout);
    });
    try { child.stdin.end(JSON.stringify({operation, data})); }
    catch { child.kill(); finish("process_io_failed"); }
  });
}

const MACOS_VAULT_SERVICE = "com.huixin.desktop.vault";
const MACOS_VAULT_PROTECTION = "macos-keychain-aes-256-gcm";
const MACOS_VAULT_KEY_BYTES = 32;
const MACOS_VAULT_IV_BYTES = 12;
const MACOS_VAULT_TAG_BYTES = 16;

function createDarwinKeychainVault({directory, keychain = macosKeychain, keychainService = MACOS_VAULT_SERVICE, keychainAccount} = {}) {
  const root = path.resolve(directory);
  const service = keychainService;
  const account = keychainAccount || ("vault-" + crypto.createHash("sha256").update(root).digest("hex").slice(0, 24));
  const fileFor = id => path.join(root, sourceId(id) + ".vault");
  let cachedKey = null;
  let pendingKey = null;

  async function loadMasterKey(operation, createIfMissing) {
    if (cachedKey) return cachedKey;
    if (pendingKey) {
      const existing = await pendingKey;
      if (existing || !createIfMissing) return existing;
    }
    const loader = (async () => {
      let lookup;
      try {
        lookup = await keychain.getGenericPassword({ service, account }, { platform: "darwin" });
      } catch {
        throw protectedFailure(operation, "process_failed");
      }
      if (!lookup?.ok) throw protectedFailure(operation, "process_failed");
      if (lookup.found) {
        const key = Buffer.from(String(lookup.password || "").trim(), "base64");
        if (key.length !== MACOS_VAULT_KEY_BYTES) throw protectedFailure(operation, "invalid_output");
        cachedKey = key;
        return cachedKey;
      }
      if (!createIfMissing) return null;
      const generated = crypto.randomBytes(MACOS_VAULT_KEY_BYTES);
      let stored;
      try {
        stored = await keychain.setGenericPassword(
          { service, account, password: generated.toString("base64"), label: "Huixin Vault Master Key" },
          { platform: "darwin" },
        );
      } catch {
        generated.fill(0);
        throw protectedFailure(operation, "process_failed");
      }
      if (!stored?.ok) {
        generated.fill(0);
        throw protectedFailure(operation, "process_failed");
      }
      cachedKey = generated;
      return cachedKey;
    })();
    const tracked = loader.catch(() => null);
    pendingKey = tracked;
    try {
      return await loader;
    } finally {
      if (pendingKey === tracked) pendingKey = null;
    }
  }

  return {
    storage: "protected",
    async has(id) { return fs.existsSync(fileFor(id)); },
    async get(id) {
      const safeId = sourceId(id);
      const file = fileFor(safeId);
      if (!fs.existsSync(file)) return null;
      let saved;
      try { saved = fs.readFileSync(file, "utf8"); }
      catch { throw protectedFailure("read", "record_read_failed"); }
      let encrypted;
      try {
        encrypted = JSON.parse(saved);
        if (encrypted.version !== 1 || encrypted.protection !== MACOS_VAULT_PROTECTION
            || typeof encrypted.iv !== "string" || typeof encrypted.tag !== "string"
            || typeof encrypted.ciphertext !== "string") {
          throw Error();
        }
      } catch { throw protectedFailure("read", "record_invalid"); }
      const key = await loadMasterKey("unprotect", false);
      if (!key) throw protectedFailure("unprotect", "transform_failed");
      try {
        const iv = Buffer.from(encrypted.iv, "base64");
        const tag = Buffer.from(encrypted.tag, "base64");
        const ciphertext = Buffer.from(encrypted.ciphertext, "base64");
        if (iv.length !== MACOS_VAULT_IV_BYTES || tag.length !== MACOS_VAULT_TAG_BYTES) {
          throw Error();
        }
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(Buffer.from("huixin-vault-v1:" + safeId, "utf8"));
        decipher.setAuthTag(tag);
        const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        return plain.toString("utf8");
      } catch (error) {
        throw withCredentialFailure(protectedFailure("unprotect", "transform_failed"), error);
      }
    },
    async set(id, value) {
      const safeId = sourceId(id);
      const file = fileFor(safeId);
      const key = await loadMasterKey("protect", true);
      let recordPayload;
      try {
        const iv = crypto.randomBytes(MACOS_VAULT_IV_BYTES);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from("huixin-vault-v1:" + safeId, "utf8"));
        const encrypted = Buffer.concat([cipher.update(Buffer.from(value, "utf8")), cipher.final()]);
        const tag = cipher.getAuthTag();
        recordPayload = JSON.stringify({
          version: 1,
          protection: MACOS_VAULT_PROTECTION,
          iv: iv.toString("base64"),
          tag: tag.toString("base64"),
          ciphertext: encrypted.toString("base64"),
        });
      } catch (error) {
        throw withCredentialFailure(protectedFailure("protect", "transform_failed"), error);
      }
      try {
        fs.mkdirSync(root, {recursive: true, mode: 0o700});
        const temp = file + ".tmp";
        fs.writeFileSync(temp, recordPayload, {mode: 0o600, flush: true});
        fs.renameSync(temp, file);
      } catch { throw protectedFailure("write", "record_write_failed"); }
    },
    async remove(id) {
      for (const file of [fileFor(id), fileFor(id) + ".tmp"]) {
        try { fs.unlinkSync(file); } catch (err) { if (err.code !== "ENOENT") throw fail("credential_removal_failed", 503); }
      }
    },
    async close() {
      if (cachedKey) {
        cachedKey.fill(0);
        cachedKey = null;
      }
    },
  };
}

function createProtectedVault({directory, transform, platform = process.platform, keychain = macosKeychain, keychainService, keychainAccount}) {
  if (!transform && platform === "darwin") {
    return createDarwinKeychainVault({directory, keychain, keychainService, keychainAccount});
  }
  const activeTransform = transform || runDpapi;
  const root = path.resolve(directory);
  const fileFor = id => path.join(root, sourceId(id) + ".dpapi");
  return {
    storage: "protected",
    async has(id) { return fs.existsSync(fileFor(id)); },
    async get(id) {
      const file = fileFor(id);
      if (!fs.existsSync(file)) return null;
      let encrypted;
      let saved;
      try { saved = fs.readFileSync(file, "utf8"); }
      catch { throw protectedFailure("read", "record_read_failed"); }
      try {
        encrypted = JSON.parse(saved);
        if (encrypted.version !== 1 || encrypted.protection !== "windows-dpapi-current-user" || typeof encrypted.ciphertext !== "string") throw Error();
      } catch { throw protectedFailure("read", "record_invalid"); }
      try {
        const plaintext = await activeTransform("unprotect", encrypted.ciphertext);
        return Buffer.from(plaintext, "base64").toString("utf8");
      } catch (error) { throw withCredentialFailure(protectedFailure("unprotect", "transform_failed"), error); }
    },
    async set(id, value) {
      const file = fileFor(id);
      let ciphertext;
      try { ciphertext = await activeTransform("protect", Buffer.from(value, "utf8").toString("base64")); }
      catch (error) { throw withCredentialFailure(protectedFailure("protect", "transform_failed"), error); }
      try {
        fs.mkdirSync(root, {recursive: true, mode: 0o700});
        const temp = file + ".tmp";
        fs.writeFileSync(temp, JSON.stringify({version: 1, protection: "windows-dpapi-current-user", ciphertext}), {mode: 0o600, flush: true});
        fs.renameSync(temp, file);
      } catch { throw protectedFailure("write", "record_write_failed"); }
    },
    async remove(id) {
      // Exact known credential files only; no recursive deletion or path enumeration.
      for (const file of [fileFor(id), fileFor(id) + ".tmp"]) {
        try { fs.unlinkSync(file); } catch (err) { if (err.code !== "ENOENT") throw fail("credential_removal_failed", 503); }
      }
    },
  };
}

function createModelSources(options = {}) {
  if (typeof options.dataDir !== "string" || !options.dataDir) throw fail("model_sources_configuration_missing", 503);
  const root = path.resolve(options.dataDir);
  const metadataFile = path.join(root, "sources.json");
  const platform = options.platform || process.platform;
  const vault = options.vault || (platform === "win32" || platform === "darwin"
    ? createProtectedVault({directory: path.join(root, "credentials"), platform, keychain: options.keychain}) : createMemoryVault());
  if (!["protected", "memory"].includes(vault.storage) || ["has", "get", "set", "remove"].some(name => typeof vault[name] !== "function")) throw fail("invalid_credential_vault", 503);
  let sources = new Map(), tail = Promise.resolve(), closed = false, closing = null;
  const pendingMutations = new Map();
  const discoveries = new Map();
  const modelMetadataFile = path.join(root, "model-metadata.json");
  const metadataCache = new Map(), metadataRequests = new Map();
  const metadataNow = typeof options.now === "function" ? options.now : Date.now;
  const positiveTtl = Number.isSafeInteger(options.metadataTtlMs) && options.metadataTtlMs > 0 ? Math.min(options.metadataTtlMs, 900000) : 900000;
  const negativeTtl = Number.isSafeInteger(options.metadataErrorTtlMs) && options.metadataErrorTtlMs > 0 ? Math.min(options.metadataErrorTtlMs, 30000) : 30000;
  const metadataTimeout = Number.isSafeInteger(options.metadataTimeoutMs) && options.metadataTimeoutMs > 0 ? Math.min(options.metadataTimeoutMs, 60000) : 15000;
  const metadataSafeErrors = new Set(["model_metadata_timeout", "model_metadata_credential_unavailable", "model_discovery_timeout", "model_discovery_auth_failed", "model_discovery_upstream_failed", "model_discovery_too_large", "model_discovery_invalid_response", "model_discovery_unavailable"]);
  if (fs.existsSync(metadataFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(metadataFile, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.sources) || saved.sources.length > 100) throw Error();
      for (const row of saved.sources) {
        keys(row, ["id", "name", "kind", "executionTopology", "baseUrl", "api", "models", "nativeSearch", "revision", "createdAt", "updatedAt"]);
        const checked = validateMetadata(row, {saved: true});
        if (!Number.isSafeInteger(row.revision) || row.revision < 1 || sources.has(row.id)) throw Error();
        sources.set(row.id, {...checked, revision: row.revision, createdAt: row.createdAt, updatedAt: row.updatedAt});
      }
    } catch { throw fail("model_sources_metadata_invalid", 503); }
  }
  const queue = fn => {
    if (closed) return Promise.reject(fail("model_sources_closed", 409));
    const result = tail.then(fn, fn);
    tail = result.catch(() => {});
    return result;
  };
  function readable(id) {
    if (closed) throw fail("model_sources_closed", 409);
    sourceId(id);
    if (pendingMutations.has(id)) throw fail("model_source_mutating", 409);
  }
  function mutate(id, operation) {
    if (closed) return Promise.reject(fail("model_sources_closed", 409));
    // Reserve synchronously, before even a queued DPAPI call starts. Multiple
    // pending edits retain the reservation until the final operation settles.
    if (id) { pendingMutations.set(id, (pendingMutations.get(id) || 0) + 1); invalidateModelMetadata(id); }
    return queue(operation).finally(() => {
      if (!id) return;
      const count = pendingMutations.get(id) || 0;
      if (count <= 1) pendingMutations.delete(id); else pendingMutations.set(id, count - 1);
    });
  }
  async function credentialCall(method, ...args) {
    try { return await vault[method](...args); }
    catch (err) {
      const known = ["protected_store_unavailable", "credential_removal_failed", "invalid_model_source_id"];
      throw withCredentialFailure(fail(known.includes(err?.message) ? err.message : "credential_store_unavailable", 503), err);
    }
  }
  function persist(next) {
    fs.mkdirSync(root, {recursive: true, mode: 0o700});
    const temp = metadataFile + ".tmp";
    fs.writeFileSync(temp, JSON.stringify({version: 1, sources: [...next.values()]}), {mode: 0o600, flush: true});
    fs.renameSync(temp, metadataFile);
    sources = next;
  }
  async function publicSource(source) {
    const hasCredential = Boolean(await credentialCall("has", source.id));
    return {...copy(source), hasCredential, credentialStorage: hasCredential ? vault.storage : "none"};
  }
  function getSource(id) {
    sourceId(id);
    const source = sources.get(id);
    if (!source) throw fail("model_source_not_found", 404);
    return source;
  }
  function upsert(body) {
    try { body = structuredClone(body); }
    catch { return Promise.reject(fail("invalid_model_source_fields")); }
    const reservedId = record(body) && typeof body.id === "string" && SOURCE_ID.test(body.id) ? body.id : null;
    return mutate(reservedId, async () => {
      keys(body, ["id", "name", "kind", "executionTopology", "baseUrl", "api", "models", "nativeSearch", "credential", "expectedRevision"]);
      const metadata = validateMetadata({...body, id: Object.hasOwn(body, "id") ? body.id : "source_" + crypto.randomUUID()});
      const existing = sources.get(metadata.id);
      if (!Object.hasOwn(body, "nativeSearch") && existing?.nativeSearch && existing.api === metadata.api && existing.baseUrl === metadata.baseUrl) metadata.nativeSearch = normalizeNativeSearch(existing.nativeSearch);
      else if (!Object.hasOwn(body, "nativeSearch") && existing?.nativeSearch?.enabled === false) metadata.nativeSearch = normalizeNativeSearch({ enabled: false });
      if (Object.hasOwn(body, "expectedRevision") && (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1)) throw fail("invalid_model_source_revision");
      if (existing && body.expectedRevision != null && body.expectedRevision !== existing.revision) throw fail("model_source_revision_changed", 409);
      // Freeze capability semantics alongside the source revision. Unrelated editors
      // can round-trip or omit calibration without adopting a new catalog version.
      for (const [index, model] of metadata.models.entries()) {
        const raw = body.models[index];
        const previous = existing?.models.find(row => row.id === model.id);
        if (!Object.hasOwn(raw, "input") && previous?.input && existing.api === metadata.api && existing.baseUrl === metadata.baseUrl) {
          model.input = [...previous.input];
          if (previous.inputSource) model.inputSource = previous.inputSource;
        } else if (
          Object.hasOwn(raw, "input")
          && raw.input !== null
          && !Object.hasOwn(raw, "inputSource")
          && previous?.input
          && previous.inputSource
          && existing.api === metadata.api
          && existing.baseUrl === metadata.baseUrl
          && JSON.stringify(model.input) === JSON.stringify(previous.input)
        ) {
          model.inputSource = previous.inputSource;
        }
        if (!Object.hasOwn(raw, "outputBudget") && previous?.outputBudget) model.outputBudget = normalizeOutputBudget(previous.outputBudget);
        if (raw.reasoningSnapshot && JSON.stringify(raw.reasoningSnapshot) !== JSON.stringify(previous?.reasoningSnapshot)) throw fail("invalid_model_reasoning_snapshot");
        if (!Object.hasOwn(raw, "reasoning") && previous?.reasoning) model.reasoning = validateReasoning(previous.reasoning, metadata.api, {strictProfiles: false});
        const unchanged = previous && existing.api === metadata.api && existing.baseUrl === metadata.baseUrl && JSON.stringify(previous.reasoning) === JSON.stringify(model.reasoning);
        if (previous && !Object.hasOwn(raw, "reasoning") && !previous.reasoningSnapshot && existing.api === metadata.api && existing.baseUrl === metadata.baseUrl) {
          delete model.reasoningSnapshot;
        } else model.reasoningSnapshot = unchanged && previous.reasoningSnapshot ? previous.reasoningSnapshot : freezeReasoning(model, metadata.api, metadata.baseUrl);
      }
      // A deleted source ID must never acquire a new identity at revision 1.
      if (Object.hasOwn(body, "id") && !existing) throw fail("model_source_not_found", 404);
      if (!existing && sources.size >= 100) throw fail("model_sources_limit", 409);
      const changingCredential = Object.hasOwn(body, "credential");
      if (changingCredential && body.credential !== null && (typeof body.credential !== "string" || !body.credential.trim() || body.credential.length > 16384 || /[\r\n\u0000]/.test(body.credential))) throw fail("invalid_model_source_credential");
      const hadCredential = await credentialCall("has", metadata.id);
      if (existing && hadCredential && !changingCredential &&
          (new URL(existing.baseUrl).origin !== new URL(metadata.baseUrl).origin || existing.api !== metadata.api)) {
        throw fail("credential_reentry_required", 409);
      }
      if (existing && !changingCredential && JSON.stringify(validateMetadata(existing, {saved: true})) === JSON.stringify(validateMetadata(metadata, {saved: true}))) return publicSource(existing);
      const previousCredential = changingCredential && hadCredential ? await credentialCall("get", metadata.id) : null;
      const timestamp = new Date().toISOString();
      const nextSource = {...metadata, revision: (existing?.revision || 0) + 1, createdAt: existing?.createdAt || timestamp, updatedAt: timestamp};
      const next = new Map(sources);
      next.set(metadata.id, nextSource);
      let credentialWritten = false;
      try {
        if (changingCredential) {
          if (body.credential === null) await credentialCall("remove", metadata.id); else await credentialCall("set", metadata.id, body.credential);
          credentialWritten = true;
        }
        persist(next);
      } catch (err) {
        if (credentialWritten) {
          try { if (previousCredential === null) await credentialCall("remove", metadata.id); else await credentialCall("set", metadata.id, previousCredential); }
          catch { throw fail("model_source_rollback_failed", 503); }
        }
        throw withCredentialFailure(fail(err.statusCode ? err.message : "model_source_save_failed", err.statusCode || 503), err);
      }
      return publicSource(nextSource);
    });
  }
  function autoReasoning(body, options = {}) {
    try { body = structuredClone(body); }
    catch { return Promise.reject(fail("invalid_model_source_fields")); }
    const reservedId = record(body) && typeof body.id === "string" && SOURCE_ID.test(body.id) ? body.id : null;
    return mutate(reservedId, async () => {
      keys(body, ["id", "expectedRevision"]);
      const existing = getSource(body.id);
      if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw fail("invalid_model_source_revision");
      if (body.expectedRevision !== existing.revision) throw fail("model_source_revision_changed", 409);
      // The host rechecks queued/running work here, after this source mutation has
      // reserved its identity. A request waiting on another mutation cannot bypass it.
      if (typeof options.assertWritable === "function") options.assertWritable();
      const updatedModelIds = [];
      const models = existing.models.map(model => {
        const config = model.reasoning;
        if (config && (config.mode !== "auto" || config.profileId)) return copy(model);
        const previous = model.reasoningSnapshot;
        if (previous && previous.capability.match !== "unknown") return copy(model);
        const next = freezeReasoning(model, existing.api, existing.baseUrl);
        // A missing/ambiguous profile stays unknown. Repeated attempts must not
        // manufacture writes, revisions, or a claim that calibration succeeded.
        if (!next.capability.effortSupportKnown || !next.capability.levels.length || JSON.stringify(next) === JSON.stringify(previous)) return copy(model);
        updatedModelIds.push(model.id);
        return {...copy(model), reasoningSnapshot: next};
      });
      // Finish the only asynchronous presence check before committing. A store
      // failure cannot turn a persisted revision into an unconfirmed error response.
      const presence = await publicSource(existing);
      if (typeof options.assertWritable === "function") options.assertWritable();
      let source = existing;
      if (updatedModelIds.length) {
        source = {...copy(existing), models, revision: existing.revision + 1, updatedAt: new Date().toISOString()};
        const next = new Map(sources); next.set(source.id, source);
        try { persist(next); }
        catch { throw fail("model_source_save_failed", 503); }
      }
      // Only presence is inspected by publicSource. This metadata operation never
      // decrypts, replaces or copies the saved API Key and never contacts a provider.
      return {source: {...copy(source), hasCredential: presence.hasCredential, credentialStorage: presence.credentialStorage}, changed: updatedModelIds.length > 0, updatedModelIds,
        catalogOnly: true, authenticationValidated: false, inferenceValidated: false};
    });
  }
  function metadataBinding(source) { return {sourceConnectionId: source.id, sourceConnectionRevision: source.revision, api: source.api, baseUrl: source.baseUrl}; }
  function sameMetadataBinding(entry, source) { const b = entry?.binding; return b && b.sourceConnectionId === source.id && b.sourceConnectionRevision === source.revision && b.api === source.api && b.baseUrl === source.baseUrl; }
  function cachedMetadata(source) {
    const entry = metadataCache.get(source.id);
    if (!sameMetadataBinding(entry, source) || Date.parse(entry.expiresAt) <= metadataNow()) return null;
    return entry;
  }
  function publicMetadata(entry) {
    const binding = {sourceConnectionId: entry.binding.sourceConnectionId, sourceConnectionRevision: entry.binding.sourceConnectionRevision, api: entry.binding.api, baseUrl: entry.binding.baseUrl};
    return {status: entry.status, ...binding, fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt, errorCode: entry.errorCode,
      models: entry.models.map(row => ({binding: {...binding, modelId: row.id}, contextWindow: row.contextWindow, maxOutputTokens: row.maxOutputTokens,
        provenance: "configured-source-catalog", catalogOnly: true, providerValidated: false, fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt}))};
  }
  function persistModelMetadata() {
    const entries = [...metadataCache.values()].filter(entry => sameMetadataBinding(entry, sources.get(entry.binding.sourceConnectionId) || {}) && Date.parse(entry.expiresAt) > metadataNow());
    let payload = JSON.stringify({version: 1, entries});
    while (Buffer.byteLength(payload) > 4 * 1024 * 1024 && entries.length) { const removed = entries.shift(); metadataCache.delete(removed.binding.sourceConnectionId); payload = JSON.stringify({version: 1, entries}); }
    try { fs.mkdirSync(root, {recursive: true, mode: 0o700}); fs.writeFileSync(modelMetadataFile + ".tmp", payload, {mode: 0o600, flush: true}); fs.renameSync(modelMetadataFile + ".tmp", modelMetadataFile); }
    catch { throw fail("model_metadata_cache_unavailable", 503); }
  }
  function invalidateModelMetadata(id) {
    const request = metadataRequests.get(id);
    if (request) request.controller.abort(fail("model_source_mutating", 409));
    metadataCache.delete(id);
  }
  // A corrupt optional cache is ignored; configured sources remain authoritative.
  // Cache reads never consult credentials and stale entries cannot authorize new work.
  if (fs.existsSync(modelMetadataFile)) {
    try {
      if (fs.statSync(modelMetadataFile).size > 4 * 1024 * 1024) throw Error();
      const saved = JSON.parse(fs.readFileSync(modelMetadataFile, "utf8"));
      if (saved.version !== 1 || !Array.isArray(saved.entries) || saved.entries.length > 100) throw Error();
      for (const entry of saved.entries) {
        if (!record(entry) || Object.keys(entry).some(key => !["binding", "status", "fetchedAt", "expiresAt", "errorCode", "models"].includes(key))
          || !record(entry.binding) || Object.keys(entry.binding).some(key => !["sourceConnectionId", "sourceConnectionRevision", "api", "baseUrl"].includes(key))) continue;
        const source = sources.get(entry.binding?.sourceConnectionId);
        if (!source || !sameMetadataBinding(entry, source) || !["ready", "error"].includes(entry.status) || !Array.isArray(entry.models) || entry.models.length > 100
          || entry.status === "error" && (!metadataSafeErrors.has(entry.errorCode) || entry.models.length) || entry.status === "ready" && entry.errorCode !== null
          || !validMetadataTimestamp(entry.fetchedAt) || !validMetadataTimestamp(entry.expiresAt) || Date.parse(entry.fetchedAt) > metadataNow()
          || Date.parse(entry.expiresAt) <= Date.parse(entry.fetchedAt) || Date.parse(entry.expiresAt) - Date.parse(entry.fetchedAt) > (entry.status === "ready" ? positiveTtl : negativeTtl)) continue;
        const seen = new Set(); let valid = true;
        for (const row of entry.models) {
          if (!record(row) || Object.keys(row).some(key => !["id", "contextWindow", "maxOutputTokens"].includes(key)) || !source.models.some(model => model.id === row.id) || seen.has(row.id)) {valid = false; break;}
          seen.add(row.id);
          try { validateModelMetadata({binding: {...entry.binding, modelId: row.id}, contextWindow: row.contextWindow, maxOutputTokens: row.maxOutputTokens, provenance: "configured-source-catalog", catalogOnly: true, providerValidated: false, fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt}, source, row.id); }
          catch {valid = false; break;}
        }
        if (valid) metadataCache.set(source.id, copy(entry));
      }
    } catch { metadataCache.clear(); }
  }
  function ensureModelMetadata(id, requestOptions = {}) {
    let source;
    try {
      keys(requestOptions, ["expectedRevision", "signal"]); readable(id); source = getSource(id);
      if (requestOptions.expectedRevision != null && (!Number.isSafeInteger(requestOptions.expectedRevision) || requestOptions.expectedRevision < 1)) throw fail("invalid_model_source_revision");
      if (requestOptions.expectedRevision != null && requestOptions.expectedRevision !== source.revision) throw fail("model_source_revision_changed", 409);
      if (requestOptions.signal != null && (!(requestOptions.signal instanceof AbortSignal))) throw fail("invalid_model_metadata_signal");
      if (requestOptions.signal?.aborted) throw fail("model_metadata_cancelled", 409);
      const cached = cachedMetadata(source); if (cached) return Promise.resolve(copy(publicMetadata(cached)));
    } catch (cause) { return Promise.reject(cause); }
    let shared = metadataRequests.get(id);
    if (shared && (!sameMetadataBinding(shared, source) || shared.controller.signal.aborted)) {metadataRequests.delete(id); shared = null;}
    if (!shared) {
      shared = {binding: metadataBinding(source), controller: new AbortController(), consumers: new Set(), pending: null};
      const controller = shared.controller, binding = metadataBinding(source);
      const current = () => {
        readable(id);
        if (!sameMetadataBinding({binding}, getSource(id))) throw fail("model_source_revision_changed", 409);
      };
      let timer, onAbort;
      const stopped = new Promise((_, reject) => { onAbort = () => reject(controller.signal.reason || fail("model_metadata_cancelled", 409)); controller.signal.addEventListener("abort", onAbort, {once: true}); });
      timer = setTimeout(() => controller.abort(fail("model_metadata_timeout", 504)), metadataTimeout);
      const work = (async () => {
        let credential;
        try { credential = await credentialCall("get", id); } catch { throw fail("model_metadata_credential_unavailable", 503); }
        if (controller.signal.aborted) throw controller.signal.reason;
        current();
        return discoverModels({baseUrl: source.baseUrl, api: source.api, ...(credential == null ? {} : {credential})}, {fetchImpl: options.fetchImpl, timeoutMs: metadataTimeout, signal: controller.signal, kind: source.kind});
      })();
      shared.pending = Promise.race([work, stopped]).then(result => {
        current(); if (controller.signal.aborted) throw controller.signal.reason;
        const fetchedAt = new Date(metadataNow()).toISOString();
        const configured = new Set(source.models.map(model => model.id));
        const entry = {binding, status: "ready", fetchedAt, expiresAt: new Date(metadataNow() + positiveTtl).toISOString(), errorCode: null,
          models: result.models.filter(model => configured.has(model.id)).map(model => ({id: model.id, contextWindow: model.contextWindow ?? null, maxOutputTokens: model.maxOutputTokens ?? null}))};
        metadataCache.delete(id); metadataCache.set(id, entry); persistModelMetadata(); return publicMetadata(entry);
      }).catch(cause => {
        if (cause?.statusCode === 409) throw cause;
        current();
        const errorCode = metadataSafeErrors.has(cause?.message) ? cause.message : "model_discovery_unavailable";
        const fetchedAt = new Date(metadataNow()).toISOString();
        const entry = {binding, status: "error", fetchedAt, expiresAt: new Date(metadataNow() + negativeTtl).toISOString(), errorCode, models: []};
        metadataCache.delete(id); metadataCache.set(id, entry); persistModelMetadata(); return publicMetadata(entry);
      }).finally(() => {
        clearTimeout(timer); controller.signal.removeEventListener("abort", onAbort);
        if (metadataRequests.get(id) === shared) metadataRequests.delete(id);
      });
      metadataRequests.set(id, shared);
    }
    return new Promise((resolve, reject) => {
      const consumer = {}, signal = requestOptions.signal;
      shared.consumers.add(consumer);
      const finish = () => { shared.consumers.delete(consumer); signal?.removeEventListener("abort", cancelled); };
      const cancelled = () => { finish(); reject(fail("model_metadata_cancelled", 409)); if (!shared.consumers.size) shared.controller.abort(fail("model_metadata_cancelled", 409)); };
      signal?.addEventListener("abort", cancelled, {once: true});
      shared.pending.then(value => {finish(); resolve(copy(value));}, cause => {finish(); reject(cause);});
      if (signal?.aborted) cancelled();
    });
  }
  function getMetadataStatus(id) {
    readable(id); const source = getSource(id), entry = metadataCache.get(id);
    if (!sameMetadataBinding(entry, source)) return {status: "unknown", fetchedAt: null, expiresAt: null, errorCode: null};
    return {status: Date.parse(entry.expiresAt) <= metadataNow() ? "stale" : entry.status, fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt, errorCode: entry.errorCode};
  }
  function getModelMetadata(id, modelId) {
    readable(id); const source = getSource(id);
    if (!source.models.some(model => model.id === modelId)) return null;
    const entry = cachedMetadata(source);
    if (!entry || entry.status !== "ready") return null;
    return publicMetadata(entry).models.find(model => model.binding.modelId === modelId) || null;
  }
  function resolve(id) {
    try { readable(id); } catch (err) { return Promise.reject(err); }
    return queue(async () => {
      readable(id);
      const source = getSource(id);
      // Internal adapter boundary only. Never attach this return value to public state/events.
      const result = {...await publicSource(source), apiKey: await credentialCall("get", id)};
      readable(id);
      return result;
    });
  }
  function checkCredential(id, options = {}) {
    let revision;
    try {
      keys(options, ["revision"]);
      if (options.revision != null && (!Number.isSafeInteger(options.revision) || options.revision < 1)) throw fail("invalid_model_source_revision");
      readable(id);
      revision = getSource(id).revision;
      if (options.revision != null && options.revision !== revision) throw fail("model_source_revision_changed", 409);
    } catch (error) { return Promise.reject(error); }
    return resolve(id).then(resolved => {
      readable(id);
      if (getSource(id).revision !== revision) throw fail("model_source_mutating", 409);
      // Local decryption only. This does not validate provider authentication or
      // inference, and no private value, length or fragment crosses this boundary.
      return { available: Boolean(resolved.apiKey), credentialStorage: resolved.credentialStorage, revision };
    });
  }
  return {
    // Synchronous metadata lookup is used to freeze an enqueue-time source revision.
    // It does not inspect the credential store or return any private fields.
    get(id) { readable(id); return copy(getSource(id)); },
    listMetadata() {
      if (closed) throw fail("model_sources_closed", 409);
      for (const id of sources.keys()) readable(id);
      return copy([...sources.values()]);
    },
    list() { return queue(() => Promise.all([...sources.values()].map(publicSource))); },
    discover(body) {
      if (closed) return Promise.reject(fail("model_sources_closed", 409));
      const controller = new AbortController();
      let onCancel;
      const cancelled = new Promise((_, reject) => {
        onCancel = () => reject(fail("model_sources_closed", 409));
        controller.signal.addEventListener("abort", onCancel, {once: true});
      });
      const request = (async () => {
        try { body = structuredClone(body); }
        catch { throw fail("invalid_model_source_fields"); }
        keys(body, ["baseUrl", "api", "credential", "sourceConnectionId"]);
        const target = baseUrl(body.baseUrl);
        if (!APIS.includes(body.api)) throw fail("unsupported_model_source_api");
        const discoveryBody = {baseUrl: target, api: body.api};
        const hasCredential = Object.hasOwn(body, "credential");
        let boundId, revision;
        const current = () => {
          if (closed || controller.signal.aborted) throw fail("model_sources_closed", 409);
          if (boundId) {
            readable(boundId);
            if (sources.get(boundId)?.revision !== revision) throw fail("model_source_mutating", 409);
          }
        };
        if (Object.hasOwn(body, "sourceConnectionId")) {
          boundId = sourceId(body.sourceConnectionId);
          readable(boundId);
          const saved = getSource(boundId);
          revision = saved.revision;
          // Reusing a saved Key is authorized only for this exact endpoint and
          // protocol. A changed endpoint needs an explicitly entered Key.
          if (!hasCredential) {
            if (saved.baseUrl !== target || saved.api !== body.api) throw fail("credential_reentry_required", 409);
            const resolved = await resolve(boundId);
            current();
            if (resolved.apiKey !== null) discoveryBody.credential = resolved.apiKey;
          }
        }
        if (hasCredential) discoveryBody.credential = body.credential;
        current();
        const result = await discoverModels(discoveryBody, {fetchImpl: options.fetchImpl, timeoutMs: options.discoveryTimeoutMs, signal: controller.signal});
        current();
        return result;
      })();
      const pending = Promise.race([request, cancelled]).finally(() => {
        controller.signal.removeEventListener("abort", onCancel);
        discoveries.delete(controller);
      });
      discoveries.set(controller, pending);
      return pending;
    },
    upsert,
    autoReasoning,
    ensureModelMetadata,
    getModelMetadata,
    getMetadataStatus,
    remove(id) { return mutate(typeof id === "string" && SOURCE_ID.test(id) ? id : null, async () => {
      getSource(id);
      const previousCredential = await credentialCall("has", id) ? await credentialCall("get", id) : null;
      const next = new Map(sources);
      next.delete(id);
      try {
        await credentialCall("remove", id);
        try { persist(next); } catch { throw fail("model_source_remove_failed", 503); }
      } catch (err) {
        // Removal can partially succeed too (for example the ciphertext is gone
        // but deleting its temporary file fails). Keep the retained source usable.
        if (previousCredential !== null) {
          try { await credentialCall("set", id, previousCredential); }
          catch { throw fail("model_source_rollback_failed", 503); }
        }
        throw err;
      }
      return {removed: true};
    }); },
    resolve,
    checkCredential,
    reasoningProfiles,
    getModels(id) { return queue(() => {
      const rows = id == null ? [...sources.values()] : [getSource(id)];
      return rows.flatMap(source => source.models.map(model => ({...projectReasoning(model, source.api, source.baseUrl), provider: source.id, sourceId: source.id,
        sourceRevision: source.revision, api: source.api, baseUrl: source.baseUrl})));
    }); },
    close() {
      if (closing) return closing;
      closed = true;
      const active = [...discoveries.values(), ...[...metadataRequests.values()].map(request => request.pending)];
      for (const request of metadataRequests.values()) request.controller.abort(fail("model_sources_closed", 409));
      for (const controller of discoveries.keys()) controller.abort();
      closing = Promise.allSettled([tail, ...active]).then(async () => {
        if (typeof vault.close === "function") await credentialCall("close");
      });
      return closing;
    },
  };
}

module.exports = {createModelSources, createMemoryVault, createProtectedVault, runDpapi, publicCredentialFailure, KINDS, TOPOLOGIES, APIS};
