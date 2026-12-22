"use strict";

const { requestViaSystemProxy } = require("./proxy-http");

const REPO_OWNER = "ZeroLeap";
const REPO_NAME = "Huixin";
const REPO_RELEASES_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;
const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
const DEFAULT_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_FORCE_COOLDOWN_MS = 10 * 1000;
const DEFAULT_TIMEOUT_MS = 10 * 1000;
const MAX_RELEASE_BYTES = 512 * 1024;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const prerelease = match[4] ? match[4].split(".").filter(Boolean) : [];
  return {
    raw: trimmed,
    version: `${major}.${minor}.${patch}${prerelease.length ? "-" + prerelease.join(".") : ""}`,
    major,
    minor,
    patch,
    prerelease,
  };
}

function comparePrerelease(aParts, bParts) {
  if (!aParts.length && !bParts.length) return 0;
  if (!aParts.length) return 1;
  if (!bParts.length) return -1;
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const a = aParts[i];
    const b = bParts[i];
    if (a === b) continue;
    const aNum = /^\d+$/.test(a);
    const bNum = /^\d+$/.test(b);
    if (aNum && bNum) return Number(a) < Number(b) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
}

function compareSemver(currentRaw, latestRaw) {
  const current = parseSemver(currentRaw);
  const latest = parseSemver(latestRaw);
  if (!current || !latest) {
    return { valid: false, cmp: 0, hasUpdate: false, updateKind: null };
  }
  let cmp = 0;
  if (current.major !== latest.major) cmp = current.major < latest.major ? -1 : 1;
  else if (current.minor !== latest.minor) cmp = current.minor < latest.minor ? -1 : 1;
  else if (current.patch !== latest.patch) cmp = current.patch < latest.patch ? -1 : 1;
  else cmp = comparePrerelease(current.prerelease, latest.prerelease);

  let updateKind = null;
  if (cmp < 0) {
    if (latest.major > current.major) updateKind = "major";
    else if (latest.minor > current.minor) updateKind = "minor";
    else updateKind = "patch";
  }
  return { valid: true, cmp, hasUpdate: cmp < 0, updateKind };
}

function sanitizeReleaseUrl(raw, { owner = REPO_OWNER, repo = REPO_NAME } = {}) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.hostname.toLowerCase() !== "github.com") return null;
  if (parsed.username || parsed.password) return null;
  const expectedPrefix = `/${owner}/${repo}/`.toLowerCase();
  if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) return null;
  return parsed.href;
}

function pickPlatformAssets(rawAssets, {
  platform = process.platform,
  arch = process.arch,
  owner = REPO_OWNER,
  repo = REPO_NAME,
} = {}) {
  const assets = [];
  for (const item of Array.isArray(rawAssets) ? rawAssets : []) {
    if (!item || typeof item !== "object") continue;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const url = sanitizeReleaseUrl(item.browser_download_url || item.url, { owner, repo });
    if (!name || !url) continue;
    const size = Number.isFinite(Number(item.size)) && Number(item.size) >= 0 ? Math.trunc(Number(item.size)) : 0;
    assets.push({ name, url, size });
  }

  let recommendedAsset = null;
  let alternateAsset = null;

  if (platform === "win32") {
    recommendedAsset = assets.find((a) => /setup[-_.]?x64\.exe$/i.test(a.name))
      || assets.find((a) => /setup.*\.exe$/i.test(a.name))
      || null;
    alternateAsset = assets.find((a) => /win[-_.]?x64\.zip$/i.test(a.name))
      || assets.find((a) => /win.*\.zip$/i.test(a.name))
      || null;
    if (!recommendedAsset && alternateAsset) {
      recommendedAsset = alternateAsset;
      alternateAsset = null;
    }
  } else if (platform === "darwin") {
    const isArm = arch === "arm64";
    const dmgRe = isArm ? /mac[-_.]?arm64\.dmg$/i : /mac[-_.]?(?:x64|amd64|intel)\.dmg$/i;
    const zipRe = isArm ? /mac[-_.]?arm64\.zip$/i : /mac[-_.]?(?:x64|amd64|intel)\.zip$/i;
    const dmg = assets.find((a) => dmgRe.test(a.name)) || null;
    const zip = assets.find((a) => zipRe.test(a.name)) || null;
    if (dmg) {
      recommendedAsset = dmg;
      alternateAsset = zip;
    } else if (zip) {
      recommendedAsset = zip;
      alternateAsset = null;
    }
  }

  return { recommendedAsset, alternateAsset, assets };
}

function cleanMarkdownLine(raw) {
  return String(raw || "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[`*_~]+/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSummaryLines(body, maxLines = 6) {
  if (typeof body !== "string" || !body.trim()) return [];
  const rawLines = body.replace(/\r\n/g, "\n").split("\n");
  const bullets = [];
  const paragraphs = [];
  const seen = new Set();
  let inCodeFence = false;

  for (const raw of rawLines) {
    const line = raw.trim();
    if (/^```/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !line) continue;
    if (/^#{1,6}\s+/.test(line) || /^[-*_]{3,}$/.test(line) || /^\|/.test(line)) continue;
    const bulletMatch = /^(?:[-*•+]|\d+[.)])\s+(.*)$/.exec(line);
    const cleaned = cleanMarkdownLine(bulletMatch ? bulletMatch[1] : line);
    if (!cleaned || cleaned.length < 2) continue;
    const clipped = cleaned.length > 140 ? `${cleaned.slice(0, 139)}…` : cleaned;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (bulletMatch) bullets.push(clipped);
    else paragraphs.push(clipped);
  }

  const chosen = bullets.length ? bullets : paragraphs;
  return chosen.slice(0, Math.max(1, maxLines));
}

function normalizeLatestRelease(payload, { owner, repo, platform, arch }) {
  if (!payload || typeof payload !== "object") return null;
  if (payload.draft === true || payload.prerelease === true) return null;
  const tag = typeof payload.tag_name === "string" ? payload.tag_name.trim() : "";
  const parsed = parseSemver(tag);
  if (!parsed) return null;
  const fallbackHtmlUrl = `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  const htmlUrl = sanitizeReleaseUrl(payload.html_url, { owner, repo }) || fallbackHtmlUrl;
  const body = typeof payload.body === "string" ? payload.body.slice(0, 16000) : "";
  const name = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim().slice(0, 160) : tag;
  const publishedAt = typeof payload.published_at === "string" && Number.isFinite(Date.parse(payload.published_at))
    ? new Date(payload.published_at).toISOString()
    : null;
  const { recommendedAsset, alternateAsset, assets } = pickPlatformAssets(payload.assets, { platform, arch, owner, repo });
  return {
    tag,
    version: parsed.version,
    name,
    body,
    summaryLines: extractSummaryLines(body, 6),
    publishedAt,
    htmlUrl,
    recommendedAsset,
    alternateAsset,
    assets,
  };
}

function createReleaseChecker(options = {}) {
  const owner = options.owner || REPO_OWNER;
  const repo = options.repo || REPO_NAME;
  const repoUrl = `https://github.com/${owner}/${repo}/releases`;
  const apiUrl = options.apiUrl || `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
  const currentVersionRaw = typeof options.currentVersion === "string" && options.currentVersion.trim()
    ? options.currentVersion.trim()
    : "0.6.0";
  const currentParsed = parseSemver(currentVersionRaw);
  const currentVersion = currentParsed ? currentParsed.version : currentVersionRaw.replace(/^v/i, "");
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const httpRequest = typeof options.httpRequest === "function" ? options.httpRequest : requestViaSystemProxy;
  const cacheTtlMs = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0 ? options.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
  const forceCooldownMs = Number.isFinite(options.forceCooldownMs) && options.forceCooldownMs >= 0 ? options.forceCooldownMs : DEFAULT_FORCE_COOLDOWN_MS;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  let state = {
    ok: true,
    currentVersion,
    checkedAt: null,
    status: "idle",
    hasUpdate: false,
    updateKind: null,
    repoUrl,
    latest: null,
    error: null,
  };
  let cachedSuccess = null;
  let cachedAtMs = 0;
  let lastAttemptMs = 0;
  let cachedEtag = null;
  let inflight = null;

  function cloneState(snapshot) {
    return JSON.parse(JSON.stringify(snapshot));
  }

  function buildErrorState(message) {
    return {
      ok: false,
      currentVersion,
      checkedAt: new Date(now()).toISOString(),
      status: "error",
      hasUpdate: false,
      updateKind: null,
      repoUrl,
      latest: null,
      error: message,
    };
  }

  function getState() {
    return cloneState(state);
  }

  async function runCheck({ force = false } = {}) {
    const startMs = now();
    if (!force && cachedSuccess && (startMs - cachedAtMs) < cacheTtlMs) {
      return cloneState(cachedSuccess);
    }
    if (force && lastAttemptMs > 0 && (startMs - lastAttemptMs) < forceCooldownMs && state.status !== "idle") {
      return cloneState(state);
    }
    if (inflight) return inflight;

    inflight = (async () => {
      const attemptMs = now();
      lastAttemptMs = attemptMs;
      const headers = {
        Accept: "application/vnd.github+json",
        "User-Agent": `Huixin/${currentVersion}`,
        "X-GitHub-Api-Version": "2022-11-28",
      };
      if (cachedEtag && cachedSuccess) {
        headers["If-None-Match"] = cachedEtag;
      }

      try {
        const res = await httpRequest({
          url: apiUrl,
          method: "GET",
          headers,
          timeoutMs,
          retries: 0,
          responseType: "json",
          maxBytes: MAX_RELEASE_BYTES,
        });
        const status = Number(res?.status || 0);
        const checkedIso = new Date(now()).toISOString();

        if (status === 304 && cachedSuccess) {
          cachedAtMs = now();
          cachedSuccess = { ...cachedSuccess, checkedAt: checkedIso };
          state = cachedSuccess;
          return cloneState(state);
        }

        if (status === 404) {
          cachedSuccess = {
            ok: true,
            currentVersion,
            checkedAt: checkedIso,
            status: "up_to_date",
            hasUpdate: false,
            updateKind: null,
            repoUrl,
            latest: null,
            error: null,
          };
          cachedAtMs = now();
          state = cachedSuccess;
          return cloneState(state);
        }

        if (status === 403 || status === 429) {
          state = buildErrorState("GitHub API 请求频率受限，请稍后再试或直接前往 Releases 页面查看");
          return cloneState(state);
        }

        if (status !== 200 || !res?.data || typeof res.data !== "object") {
          state = buildErrorState("无法连接 GitHub 检查新版本，请检查网络或代理后重试");
          return cloneState(state);
        }

        const respEtag = res.headers && (res.headers.etag || res.headers.ETag);
        if (typeof respEtag === "string" && respEtag.trim()) {
          cachedEtag = respEtag.trim();
        }

        const latest = normalizeLatestRelease(res.data, { owner, repo, platform, arch });
        if (!latest) {
          cachedSuccess = {
            ok: true,
            currentVersion,
            checkedAt: checkedIso,
            status: "up_to_date",
            hasUpdate: false,
            updateKind: null,
            repoUrl,
            latest: null,
            error: null,
          };
          cachedAtMs = now();
          state = cachedSuccess;
          return cloneState(state);
        }

        const cmp = compareSemver(currentVersion, latest.version);
        const hasUpdate = Boolean(cmp.valid && cmp.hasUpdate);
        cachedSuccess = {
          ok: true,
          currentVersion,
          checkedAt: checkedIso,
          status: hasUpdate ? "update_available" : "up_to_date",
          hasUpdate,
          updateKind: hasUpdate ? cmp.updateKind : null,
          repoUrl,
          latest,
          error: null,
        };
        cachedAtMs = now();
        state = cachedSuccess;
        return cloneState(state);
      } catch (_) {
        state = buildErrorState("无法连接 GitHub 检查新版本，请检查网络或代理后重试");
        return cloneState(state);
      } finally {
        inflight = null;
      }
    })();

    return inflight;
  }

  return {
    getState,
    check: runCheck,
  };
}

module.exports = {
  REPO_OWNER,
  REPO_NAME,
  REPO_RELEASES_URL,
  LATEST_RELEASE_API_URL,
  parseSemver,
  compareSemver,
  sanitizeReleaseUrl,
  pickPlatformAssets,
  extractSummaryLines,
  createReleaseChecker,
};
