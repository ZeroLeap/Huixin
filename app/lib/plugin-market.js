"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { requestViaSystemProxy } = require("./proxy-http");
const { huixinUserRoot, checkedDirectory, safeStat } = require("./mh-resource-files");
const { isReservedMcp } = require("./library-sources");
const { publicMcp } = require("./skills-mcp");

const DEFAULT_MANIFEST_URL = "https://raw.githubusercontent.com/ZeroLeap/Huixin/main/market/catalog.json";
const ALLOWED_MANIFEST_HOSTS = new Set(["raw.githubusercontent.com", "github.com", "cdn.jsdelivr.net"]);
const REMOTE_TIMEOUT_MS = 5000;
const REMOTE_MAX_BYTES = 512 * 1024;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const BUILTIN_UPDATED_AT = "2026-06-01T00:00:00.000Z";

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const RESERVED_WIN_NAME = /^(?:con|prn|nul|aux|com[1-9]|lpt[1-9])$/i;
const ALLOWED_KINDS = new Set(["skill", "mcp", "web-ext"]);
const ALLOWED_TRUST = new Set(["official", "curated"]);
const ALLOWED_CATEGORIES = new Set(["dev", "office", "design"]);
const FORBIDDEN_MCP_KEYS = new Set(["env", "headers", "http_headers", "bearer_token", "apiKey", "token", "secret", "password", "authorization"]);
const ALLOWED_MCP_KEYS = new Set(["name", "transport", "command", "args", "url", "envRefs", "headerRefs"]);
const SKILL_MAX_BYTES = 128 * 1024;
const MARKET_MARKER_FILE = ".huixin-market.json";

function fail(statusCode, message, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

function isPlainObject(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isValidItemId(id) {
  return typeof id === "string" && ID_RE.test(id) && !RESERVED_WIN_NAME.test(id);
}

function validateSkillContent(id, content) {
  if (typeof content !== "string" || !content.trim() || content.includes("\0")) return false;
  if (Buffer.byteLength(content, "utf8") > SKILL_MAX_BYTES) return false;
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!header) return false;
  const declared = /^name:[ \t]*(.+)$/m.exec(header[1]);
  if (!declared) return false;
  const parsedName = declared[1].trim().replace(/^(['"])(.*)\1$/, "$2");
  if (parsedName !== id) return false;
  return /^description:[ \t]*\S/m.test(header[1]);
}

function validateHttpsUrl(raw, maxLen = 512) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f]/.test(trimmed)) return null;
  let parsed;
  try { parsed = new URL(trimmed); } catch (_) { return null; }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password || !parsed.hostname) return null;
  return parsed.href;
}

function validateManifestUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { valid: false, url: null, reason: "未提供远端清单地址" };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 1024 || /[\x00-\x1f]/.test(trimmed)) {
    return { valid: false, url: null, reason: "远端清单地址格式无效" };
  }
  let parsed;
  try { parsed = new URL(trimmed); } catch (_) {
    return { valid: false, url: null, reason: "远端清单地址不是合法 URL" };
  }
  if (parsed.protocol !== "https:") {
    return { valid: false, url: null, reason: "远端清单仅允许 HTTPS 协议" };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, url: null, reason: "远端清单地址不允许包含内嵌账号密码" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { valid: false, url: null, reason: "远端清单仅允许标准 HTTPS 443 端口" };
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_MANIFEST_HOSTS.has(host)) {
    return { valid: false, url: null, reason: "远端清单域名不在白名单内（仅允许 raw.githubusercontent.com / github.com / cdn.jsdelivr.net）" };
  }
  return { valid: true, url: parsed.href, reason: null };
}

function sanitizeText(raw, maxLen) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\r\n\0]/g, " ").trim().slice(0, maxLen).trimEnd();
}

function sanitizeStringArray(raw, maxItems, maxLen) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const text = sanitizeText(item, maxLen);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function buildMcpPreview(cfg) {
  if (!cfg) return null;
  return {
    name: cfg.name,
    transport: cfg.transport,
    ...(cfg.url ? { url: cfg.url } : {}),
    ...(cfg.command ? { command: cfg.command } : {}),
    ...(Array.isArray(cfg.args) && cfg.args.length ? { args: cfg.args.slice() } : {}),
    ...(cfg.envRefs && Object.keys(cfg.envRefs).length ? { envRefs: { ...cfg.envRefs } } : {}),
    ...(cfg.headerRefs && Object.keys(cfg.headerRefs).length ? { headerRefs: { ...cfg.headerRefs } } : {}),
  };
}

function validateMcpConfig(raw) {
  if (!isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_MCP_KEYS.has(key) || !ALLOWED_MCP_KEYS.has(key)) return null;
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(name) || isReservedMcp(name) || ["__proto__", "constructor", "prototype"].includes(name)) {
    return null;
  }
  if (!["stdio", "http", "sse"].includes(raw.transport)) return null;
  const candidate = { name, transport: raw.transport };
  if (raw.transport === "stdio") {
    if (typeof raw.command !== "string" || !raw.command.trim() || /[\r\n\0]/.test(raw.command)) return null;
    if (raw.url != null || raw.headerRefs != null) return null;
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.length > 32 || raw.args.some(a => typeof a !== "string" || /[\r\n\0]/.test(a))) return null;
      candidate.args = raw.args.slice();
    } else {
      candidate.args = [];
    }
    candidate.command = raw.command.trim();
    if (raw.envRefs !== undefined) {
      if (!isPlainObject(raw.envRefs)) return null;
      candidate.envRefs = { ...raw.envRefs };
    }
  } else {
    if (raw.command != null || (Array.isArray(raw.args) && raw.args.length) || raw.envRefs != null) return null;
    const safeUrl = validateHttpsUrl(raw.url, 512);
    if (!safeUrl) return null;
    const parsedUrl = new URL(safeUrl);
    if (parsedUrl.search || parsedUrl.hash) return null;
    candidate.url = parsedUrl.href;
    if (raw.headerRefs !== undefined) {
      if (!isPlainObject(raw.headerRefs)) return null;
      candidate.headerRefs = { ...raw.headerRefs };
    }
  }
  const checked = publicMcp({ ...candidate, source: "mh", runtimeVersion: 1 });
  if (checked.runtimeBlocked) return null;
  return candidate;
}

function validateManifestItem(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!isValidItemId(id)) return null;
  if (!ALLOWED_KINDS.has(raw.kind)) return null;
  const name = sanitizeText(raw.name, 120);
  const publisher = sanitizeText(raw.publisher, 80);
  const summary = sanitizeText(raw.summary, 240);
  const description = typeof raw.description === "string" ? raw.description.replace(/\0/g, "").trim().slice(0, 1600) : summary;
  const version = sanitizeText(raw.version || "1.0.0", 40) || "1.0.0";
  const category = ALLOWED_CATEGORIES.has(raw.category) ? raw.category : null;
  const trust = ALLOWED_TRUST.has(raw.trust) ? raw.trust : null;
  if (!name || !publisher || !summary || !category || !trust) return null;
  const homepage = raw.homepage == null || raw.homepage === "" ? "" : validateHttpsUrl(raw.homepage, 512);
  if (raw.homepage && !homepage) return null;
  const tags = sanitizeStringArray(raw.tags || [], 12, 40);
  const permissions = sanitizeStringArray(raw.permissions || [], 12, 120);
  if (!tags || !permissions) return null;

  if (raw.kind === "skill") {
    if (!validateSkillContent(id, raw.skillContent)) return null;
    return {
      id, kind: "skill", name, publisher, category, summary, description, version, homepage, tags, trust, permissions,
      installTarget: `~/.huixin/skills/${id}`,
      skillContent: raw.skillContent,
      mcpConfig: null,
      webConfig: null,
    };
  }
  if (raw.kind === "mcp") {
    const mcpConfig = validateMcpConfig(raw.mcpConfig);
    if (!mcpConfig) return null;
    return {
      id, kind: "mcp", name, publisher, category, summary, description, version, homepage, tags, trust, permissions,
      installTarget: `彗心 MCP 配置（${mcpConfig.name}）`,
      skillContent: null,
      mcpConfig,
      webConfig: null,
    };
  }
  if (raw.kind === "web-ext") {
    if (!isPlainObject(raw.webConfig)) return null;
    const url = validateHttpsUrl(raw.webConfig.url, 512);
    const shortTitle = sanitizeText(raw.webConfig.shortTitle || name, 24);
    if (!url || !shortTitle) return null;
    return {
      id, kind: "web-ext", name, publisher, category, summary, description, version, homepage: homepage || url, tags, trust, permissions,
      installTarget: `侧栏扩展（${shortTitle}）`,
      skillContent: null,
      mcpConfig: null,
      webConfig: { url, shortTitle },
    };
  }
  return null;
}

function validateManifestPayload(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.items)) {
    return { valid: false, items: null, updatedAt: null, reason: "远端清单缺少有效的 items 数组" };
  }
  if (!payload.items.length || payload.items.length > 128) {
    return { valid: false, items: null, updatedAt: null, reason: "远端清单条目数量无效" };
  }
  const seen = new Set();
  const items = [];
  for (const raw of payload.items) {
    const normalized = validateManifestItem(raw);
    if (!normalized || seen.has(normalized.id)) {
      return { valid: false, items: null, updatedAt: null, reason: "远端清单包含非法或重复条目" };
    }
    seen.add(normalized.id);
    items.push(normalized);
  }
  const updatedAt = typeof payload.updatedAt === "string" && Number.isFinite(Date.parse(payload.updatedAt))
    ? new Date(payload.updatedAt).toISOString()
    : new Date().toISOString();
  return { valid: true, items, updatedAt, reason: null };
}

/* ---------------- Built-in Curated Catalog (16 items: 6 Skills, 6 MCP, 4 Web-Ext) ---------------- */

const BUILTIN_RAW_ITEMS = [
  // ---- Skills (6) ----
  {
    id: "code-review-pro",
    kind: "skill",
    name: "代码审查专家",
    publisher: "Huixin Curated",
    category: "dev",
    summary: "面向 PR / Diff 的系统化审查流程，按严重级别定位正确性、安全与性能缺陷。",
    description: "提供结构化的代码评审检查清单与分级输出模板，重点聚焦边界条件、并发竞态、输入校验、资源泄露与可维护性回归，避免空泛点评。",
    version: "1.1.0",
    homepage: "https://github.com/ZeroLeap/Huixin",
    tags: ["code-review", "pr", "quality", "security"],
    trust: "curated",
    permissions: ["写入 ~/.huixin/skills/code-review-pro/SKILL.md", "纯提示词规范，不执行命令"],
    skillContent: `---
name: code-review-pro
description: Systematic code review for pull requests and diffs covering correctness, security, edge cases, performance, and maintainability with severity-ranked findings.
---

# Code Review Pro

Perform a high-signal, evidence-based review of the requested diff, commit range, or changed files.

## Review Workflow

1. **Understand the Intent First**
   - Summarize the change scope, entry points, and behavioral contract before listing issues.
   - Inspect surrounding callers and tests rather than reviewing isolated hunks blindly.

2. **Check Five Core Dimensions**
   - **Correctness & Edge Cases**: null/empty inputs, off-by-one boundaries, error propagation, partial failure states, idempotency, and retry safety.
   - **Concurrency & Lifecycle**: race conditions, stale closures, timer/listener/file-handle leaks, and shutdown cleanup.
   - **Security & Trust Boundaries**: path traversal, command/SQL/XSS injection, SSRF, secret leakage in logs, and missing origin/authorization checks.
   - **Performance & Scale**: accidental O(N^2) loops, unbounded memory caches, sync I/O on hot paths, and redundant queries.
   - **Tests & Contracts**: verify new behavior has targeted regression coverage and public API shapes remain backward compatible.

3. **Report Format**
   - Group findings by severity: **Blocker**, **Major**, **Minor**, **Suggestion**.
   - For every finding include: exact \`file:line\`, concrete failure scenario, and a minimal fix direction.
   - Do not invent nitpicks when the code is sound; explicitly state what was verified and any residual risk.
`,
  },
  {
    id: "git-release-craft",
    kind: "skill",
    name: "Git 提交与 PR 规范",
    publisher: "Huixin Curated",
    category: "dev",
    summary: "生成规范的 Conventional Commits、原子提交拆分建议与高信噪比 PR 说明。",
    description: "帮助梳理暂存区与分支差异，产出清晰的提交信息、变更日志分类（Feat/Fix/Perf/Breaking）以及便于评审者快速聚焦的 Pull Request 摘要。",
    version: "1.0.0",
    homepage: "https://github.com/ZeroLeap/Huixin",
    tags: ["git", "commit", "pr", "release"],
    trust: "curated",
    permissions: ["写入 ~/.huixin/skills/git-release-craft/SKILL.md", "纯提示词规范，不自动执行推送"],
    skillContent: `---
name: git-release-craft
description: Craft Conventional Commits, split mixed diffs into atomic commits, and write concise high-signal pull request descriptions and release notes.
---

# Git Release Craft

Help authors package code changes cleanly for reviewers and release pipelines.

## Standards

1. **Conventional Commit Format**
   - Header: \`<type>(<optional-scope>): <imperative summary <= 72 chars>\`
   - Types: \`feat\`, \`fix\`, \`refactor\`, \`perf\`, \`test\`, \`docs\`, \`build\`, \`chore\`.
   - Body explains *why* the change was needed and any trade-offs; never merely restate filenames.
   - Mark breaking changes explicitly with \`BREAKING CHANGE:\` in the footer.

2. **Atomic Commit Hygiene**
   - Separate mechanical formatting/renames from behavioral logic changes.
   - Never stage untracked secrets, temporary artifacts, or unrelated edits.

3. **Pull Request Template**
   - **Summary**: 2-4 bullet points describing user-visible or architectural impact.
   - **Verification**: exact commands executed and observed outcomes.
   - **Risk & Rollback**: compatibility notes, migration steps, or feature flags.

4. **Safety Guardrail**
   - Never run destructive Git commands (\`reset --hard\`, \`push --force\`) unless explicitly instructed by the user.
`,
  },
  {
    id: "sql-query-tuner",
    kind: "skill",
    name: "SQL 与性能调优",
    publisher: "Huixin Curated",
    category: "dev",
    summary: "分析执行计划、设计复合索引、消除慢查询与 N+1 问题并防范锁竞争。",
    description: "适用于 PostgreSQL、MySQL 与 SQLite 的查询诊断技能，指导从 EXPLAIN 输出定位全表扫描、索引失效、隐式类型转换及事务长锁问题。",
    version: "1.0.0",
    homepage: "https://github.com/ZeroLeap/Huixin",
    tags: ["sql", "database", "postgres", "performance"],
    trust: "curated",
    permissions: ["写入 ~/.huixin/skills/sql-query-tuner/SKILL.md", "纯提示词规范，不直接连库"],
    skillContent: `---
name: sql-query-tuner
description: Diagnose slow SQL queries, inspect EXPLAIN plans, design selective composite indexes, eliminate N+1 patterns, and prevent lock contention.
---

# SQL Query Tuner

Optimize relational queries with measurable evidence rather than guesswork.

## Diagnostic Checklist

1. **Inspect the Execution Plan**
   - Request or analyze \`EXPLAIN (ANALYZE, BUFFERS)\` (PostgreSQL), \`EXPLAIN ANALYZE\` (MySQL 8+), or \`EXPLAIN QUERY PLAN\` (SQLite).
   - Compare estimated rows vs actual rows to spot stale statistics or skewed distributions.

2. **Common Bottlenecks to Check**
   - Non-sargable predicates (\`LOWER(col) = ...\`, arithmetic on indexed columns, leading \`%LIKE\`) preventing index usage.
   - Composite index column ordering: equality columns first, range/sort columns next, covering columns via \`INCLUDE\` when beneficial.
   - Deep \`OFFSET\` pagination causing linear discard; recommend keyset (cursor) pagination.
   - N+1 query loops in ORM/service code that should be batched with \`IN\` / \`ANY\` or a single join.
   - Implicit casts between \`VARCHAR\` and \`INT\` / mismatched collations.

3. **Safe Rollout**
   - Recommend online index creation (\`CREATE INDEX CONCURRENTLY\` in PostgreSQL, \`ALGORITHM=INPLACE, LOCK=NONE\` where supported).
   - Always note write amplification and storage overhead for every proposed index.
`,
  },
  {
    id: "api-contract-architect",
    kind: "skill",
    name: "API 接口设计规范",
    publisher: "Huixin Curated",
    category: "dev",
    summary: "设计清晰一致的 REST / JSON-RPC 接口契约、幂等键、游标分页与错误码体系。",
    description: "沉淀工业级后端接口设计准则：资源建模、状态码语义、请求校验白名单、向后兼容演进与契约文档输出。",
    version: "1.0.0",
    homepage: "https://github.com/ZeroLeap/Huixin",
    tags: ["api", "rest", "schema", "architecture"],
    trust: "curated",
    permissions: ["写入 ~/.huixin/skills/api-contract-architect/SKILL.md", "纯提示词规范"],
    skillContent: `---
name: api-contract-architect
description: Design consistent, backward-compatible HTTP and JSON-RPC API contracts with strict validation, idempotency keys, cursor pagination, and structured error schemas.
---

# API Contract Architect

Design predictable, evolvable APIs that are easy for both frontend clients and automated tests to consume.

## Design Principles

1. **Clear Resource & Action Modeling**
   - Use predictable nouns for resources and explicit sub-actions for state transitions.
   - Enforce strict request schema allowlists; reject unknown fields and malformed query parameters with \`400\`.

2. **Idempotency & Concurrency**
   - Support \`clientRequestId\` / \`Idempotency-Key\` on create and side-effecting endpoints.
   - Use optimistic concurrency tokens (\`revision\` / \`ETag\`) and return \`409 Conflict\` on stale writes.

3. **Pagination & Filtering**
   - Prefer opaque cursor pagination (\`cursor\`, \`limit\`, \`nextCursor\`) over offset pagination for mutable collections.
   - Bound \`limit\` strictly and return stable ordering.

4. **Consistent Error Envelope**
   - Return structured JSON errors (\`{ error, code, details? }\`) without leaking stack traces, credentials, or internal file paths.

5. **Backward Compatibility**
   - Treat additive optional fields as safe; never silently change field types or repurpose existing status codes.
`,
  },
  {
    id: "root-cause-debugger",
    kind: "skill",
    name: "排障根因分析",
    publisher: "Huixin Curated",
    category: "dev",
    summary: "用最小复现与假设证伪法定位偶发 Bug、回归故障与线上异常根因。",
    description: "引导从症状回溯到第一因果链，杜绝盲目猜改；产出可复现用例、根因结论、最小化修复补丁与防复发回归测试。",
    version: "1.0.0",
    homepage: "https://github.com/ZeroLeap/Huixin",
    tags: ["debugging", "rca", "testing", "reliability"],
    trust: "curated",
    permissions: ["写入 ~/.huixin/skills/root-cause-debugger/SKILL.md", "纯提示词规范"],
    skillContent: `---
name: root-cause-debugger
description: Systematic root-cause debugging workflow using minimal reproduction, hypothesis falsification, evidence gathering, targeted fixes, and regression verification.
---

# Root Cause Debugger

Fix defects at their source instead of layering speculative workarounds.

## Debugging Loop

1. **Capture Exact Evidence**
   - Record the exact failing command, input payload, stack trace, environment, and expected vs actual outcome.
   - Distinguish deterministic failures from timing/state-dependent flakes.

2. **Build a Minimal Reproduction**
   - Narrow the failure down to the smallest test case or script that triggers it reliably.
   - Confirm the reproduction fails *before* editing production code.

3. **Form and Falsify Hypotheses**
   - List 2-3 plausible causes and inspect code/logs to rule them in or out systematically.
   - Trace state mutations backward from the failure site to the first point where invariants break.

4. **Apply Minimal Fix & Lock Regression**
   - Implement the cleanest fix that restores the invariant without masking other errors.
   - Add an automated regression test covering both the failing case and nearby boundary conditions.
   - Re-run the failing test and surrounding suite to verify zero collateral breakage.
`,
  },
  {
    id: "tech-docs-writer",
    kind: "skill",
    name: "技术文档与 README 撰写",
    publisher: "Huixin Curated",
    category: "office",
    summary: "撰写结构清晰、开箱即用的 README、架构设计说明、变更日志与 ADR 决策文档。",
    description: "以读者任务为中心组织技术文档，确保快速上手步骤可验证、概念与操作分层明确、配置表格和故障排查条目一目了然。",
    version: "1.0.0",
    homepage: "https://github.com/ZeroLeap/Huixin",
    tags: ["docs", "readme", "adr", "writing"],
    trust: "curated",
    permissions: ["写入 ~/.huixin/skills/tech-docs-writer/SKILL.md", "纯提示词规范"],
    skillContent: `---
name: tech-docs-writer
description: Write clear, task-oriented technical documentation including READMEs, architecture guides, API references, runbooks, and Architecture Decision Records (ADRs).
---

# Tech Docs Writer

Produce concise, accurate documentation grounded in the actual codebase.

## Documentation Standards

1. **Verify Against Source Code**
   - Read actual scripts, config schemas, and CLI flags before documenting them; never invent options or defaults.

2. **Structure for Fast Scanning**
   - Lead with a 2-sentence overview answering *what this does* and *when to use it*.
   - Provide a copy-pasteable Quick Start with prerequisites and expected output.
   - Organize reference tables for configuration keys, defaults, and constraints.

3. **ADR (Architecture Decision Record) Structure**
   - **Context**: concrete constraints and drivers.
   - **Decision**: exact chosen design.
   - **Alternatives Considered**: why other paths were rejected.
   - **Consequences**: trade-offs, operational impact, and follow-up actions.

4. **Style Hygiene**
   - Prefer active voice, concrete examples, and short paragraphs.
   - Keep terminology consistent across headings, code comments, and UI copy.
`,
  },

  // ---- MCP Servers (6) ----
  {
    id: "github-mcp",
    kind: "mcp",
    name: "GitHub 官方 MCP",
    publisher: "GitHub",
    category: "dev",
    summary: "连接 GitHub 官方远程 HTTP MCP，检索仓库、Issue、PR、代码与工作流状态。",
    description: "通过 GitHub 官方 Streamable HTTP 端点接入，仅通过环境变量引用 GITHUB_MCP_AUTHORIZATION 传递凭据，配置文件绝不保存明文 Token。",
    version: "1.0.0",
    homepage: "https://github.com/github/github-mcp-server",
    tags: ["github", "git", "issues", "pr", "mcp"],
    trust: "official",
    permissions: ["访问 https://api.githubcopilot.com/mcp/", "读取环境变量 GITHUB_MCP_AUTHORIZATION 作为 Authorization 请求头"],
    mcpConfig: {
      name: "github",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      headerRefs: {
        Authorization: "GITHUB_MCP_AUTHORIZATION",
      },
    },
  },
  {
    id: "cloudflare-docs-mcp",
    kind: "mcp",
    name: "Cloudflare Docs MCP",
    publisher: "Cloudflare",
    category: "dev",
    summary: "直连 Cloudflare 官方文档 MCP，实时检索 Workers、Pages、R2、D1 与 Zero Trust 文档。",
    description: "公开免认证的远程 HTTP MCP 服务，无需配置本地运行环境或 API 密钥，即可让智能体精准查询最新 Cloudflare 平台文档与示例。",
    version: "1.0.0",
    homepage: "https://github.com/cloudflare/mcp-server-cloudflare",
    tags: ["cloudflare", "docs", "workers", "mcp"],
    trust: "official",
    permissions: ["访问公开 HTTPS 端点 https://docs.mcp.cloudflare.com/mcp", "无需密钥或本地进程"],
    mcpConfig: {
      name: "cloudflare-docs",
      transport: "http",
      url: "https://docs.mcp.cloudflare.com/mcp",
    },
  },
  {
    id: "figma-mcp",
    kind: "mcp",
    name: "Figma 官方 MCP",
    publisher: "Figma",
    category: "design",
    summary: "读取 Figma 设计稿节点、设计令牌与组件层级，加速高保真 UI 还原。",
    description: "接入 Figma 官方远程 MCP 服务，通过环境变量引用 FIGMA_MCP_AUTHORIZATION 授权访问设计文件，配置中绝不落盘明文凭据。",
    version: "1.0.0",
    homepage: "https://developers.figma.com/docs/figma-mcp-server/",
    tags: ["figma", "design", "ui", "tokens", "mcp"],
    trust: "official",
    permissions: ["访问 https://mcp.figma.com/mcp", "读取环境变量 FIGMA_MCP_AUTHORIZATION 作为 Authorization 请求头"],
    mcpConfig: {
      name: "figma",
      transport: "http",
      url: "https://mcp.figma.com/mcp",
      headerRefs: {
        Authorization: "FIGMA_MCP_AUTHORIZATION",
      },
    },
  },
  {
    id: "context7-mcp",
    kind: "mcp",
    name: "Context7 实时文档 MCP",
    publisher: "Upstash",
    category: "dev",
    summary: "按版本拉取最新开源库官方文档与代码示例，减少过时 API 幻觉。",
    description: "通过 Context7 公共 HTTP MCP 端点实时获取 React、Next.js、Tailwind、Node.js、Python 等主流开源库的最新文档片段。",
    version: "1.0.0",
    homepage: "https://github.com/upstash/context7",
    tags: ["docs", "context7", "libraries", "mcp"],
    trust: "curated",
    permissions: ["访问公开 HTTPS 端点 https://mcp.context7.com/mcp", "无需本地进程"],
    mcpConfig: {
      name: "context7",
      transport: "http",
      url: "https://mcp.context7.com/mcp",
    },
  },
  {
    id: "playwright-mcp",
    kind: "mcp",
    name: "Playwright 浏览器自动化 MCP",
    publisher: "Microsoft",
    category: "dev",
    summary: "基于可访问性快照驱动真实浏览器交互、表单回归测试与端到端页面验证。",
    description: "微软官方开源 Playwright MCP（stdio 模式），通过 npx 按需运行，适用于复杂前端调试、自动化页面核对与端到端验收。",
    version: "1.0.0",
    homepage: "https://github.com/microsoft/playwright-mcp",
    tags: ["playwright", "browser", "e2e", "testing", "mcp"],
    trust: "official",
    permissions: ["通过 stdio 启动本地 npx @playwright/mcp@latest", "可控制本地浏览器页面"],
    mcpConfig: {
      name: "playwright",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@playwright/mcp@latest"],
    },
  },
  {
    id: "sequential-thinking-mcp",
    kind: "mcp",
    name: "Sequential Thinking 深度思考 MCP",
    publisher: "Model Context Protocol",
    category: "office",
    summary: "提供结构化分步推理、分支假设验证与结论修正工具，适合复杂方案拆解。",
    description: "MCP 官方参考实现之一，通过可追踪的思考步骤帮助智能体在复杂架构规划、多约束权衡和方案推演中保持逻辑一致。",
    version: "1.0.0",
    homepage: "https://github.com/modelcontextprotocol/servers",
    tags: ["reasoning", "planning", "analysis", "mcp"],
    trust: "official",
    permissions: ["通过 stdio 启动本地 npx @modelcontextprotocol/server-sequential-thinking", "纯内存推理，无网络访问"],
    mcpConfig: {
      name: "sequential-thinking",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    },
  },

  // ---- Web-Ext Sidebar Tools (4) ----
  {
    id: "mdn-web-docs",
    kind: "web-ext",
    name: "MDN Web Docs",
    publisher: "Mozilla",
    category: "dev",
    summary: "在右侧栏常驻权威 Web 标准文档，随时查阅 HTML、CSS、DOM 与 JS API。",
    description: "将 MDN 中文技术文档注册为彗心侧栏网页工具，写代码与排障时无需频繁切出窗口，即点即查。",
    version: "1.0.0",
    homepage: "https://developer.mozilla.org/zh-CN/",
    tags: ["mdn", "web", "css", "javascript", "docs"],
    trust: "official",
    permissions: ["在右侧栏加载公开 HTTPS 网页 https://developer.mozilla.org/zh-CN/", "不访问本地文件"],
    webConfig: {
      url: "https://developer.mozilla.org/zh-CN/",
      shortTitle: "MDN",
    },
  },
  {
    id: "devdocs-io",
    kind: "web-ext",
    name: "DevDocs 极速文档",
    publisher: "DevDocs",
    category: "dev",
    summary: "聚合上百种编程语言与框架文档的轻量搜索界面，支持浏览器离线缓存。",
    description: "开源免费的多语言 API 文档聚合站，覆盖 Node.js、Python、Go、Rust、SQL、Docker 等常用技术栈，适合侧栏快速检索。",
    version: "1.0.0",
    homepage: "https://github.com/freeCodeCamp/devdocs",
    tags: ["devdocs", "docs", "reference", "offline"],
    trust: "curated",
    permissions: ["在右侧栏加载公开 HTTPS 网页 https://devdocs.io/", "不访问本地文件"],
    webConfig: {
      url: "https://devdocs.io/",
      shortTitle: "DevDocs",
    },
  },
  {
    id: "excalidraw-board",
    kind: "web-ext",
    name: "Excalidraw 架构白板",
    publisher: "Excalidraw",
    category: "design",
    summary: "手绘风开源在线白板，随时在侧栏勾勒系统架构图、流程图与界面草图。",
    description: "开源零注册白板工具，所有绘图数据默认保存在本地浏览器存储中，适合边与智能体讨论架构边同步梳理草图。",
    version: "1.0.0",
    homepage: "https://github.com/excalidraw/excalidraw",
    tags: ["whiteboard", "diagram", "architecture", "design"],
    trust: "curated",
    permissions: ["在右侧栏加载公开 HTTPS 网页 https://excalidraw.com/", "不访问本地文件"],
    webConfig: {
      url: "https://excalidraw.com/",
      shortTitle: "白板",
    },
  },
  {
    id: "transform-tools",
    kind: "web-ext",
    name: "Transform JSON/类型工具箱",
    publisher: "Transform",
    category: "design",
    summary: "开源多语言格式互转工具，支持 JSON、YAML、TypeScript、JSON Schema 与 SVG 转换。",
    description: "轻量纯前端开源开发者工具箱，在侧栏即可一键将接口 JSON 转为 TypeScript 类型、Zod Schema、YAML 或格式化校验。",
    version: "1.0.0",
    homepage: "https://github.com/ritz078/transform",
    tags: ["json", "yaml", "typescript", "tools"],
    trust: "curated",
    permissions: ["在右侧栏加载公开 HTTPS 网页 https://transform.tools/", "不访问本地文件"],
    webConfig: {
      url: "https://transform.tools/",
      shortTitle: "格式转换",
    },
  },
];

const BUILTIN_ITEMS = Object.freeze(
  BUILTIN_RAW_ITEMS.map((raw) => {
    const validated = validateManifestItem(raw);
    if (!validated) throw new Error(`Invalid builtin market item: ${raw.id}`);
    return Object.freeze(validated);
  })
);

function atomicWriteFileSync(dir, filename, content) {
  const target = path.join(dir, filename);
  safeStat(target);
  const temp = path.join(dir, "." + randomUUID() + ".tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } finally {
    try { fs.unlinkSync(temp); } catch (err) { if (err.code !== "ENOENT") throw err; }
  }
  return target;
}

function runCompleteSync(relay) {
  if (typeof relay?.syncLibrary !== "function") return null;
  let view = relay.syncLibrary({});
  let rounds = 1;
  while (view?.syncProgress?.pending && rounds < 20) {
    view = relay.syncLibrary({});
    rounds += 1;
  }
  return view;
}

function samePath(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  return path.relative(path.resolve(a), path.resolve(b)) === "";
}

function normalizeUrlForCompare(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return `${u.origin}${u.pathname.replace(/\/+$/, "") || "/"}`;
  } catch (_) {
    return String(raw || "").trim();
  }
}

function inspectInstalledState(item, { relay, extensionsHost, options }) {
  if (item.kind === "skill") {
    try {
      const root = huixinUserRoot(options);
      const skillDir = path.join(root, "skills", item.id);
      const dirStat = fs.lstatSync(skillDir, { throwIfNoEntry: false });
      if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
        const mdStat = fs.lstatSync(path.join(skillDir, "SKILL.md"), { throwIfNoEntry: false });
        if (mdStat && !mdStat.isSymbolicLink() && mdStat.isFile()) {
          const markerStat = fs.lstatSync(path.join(skillDir, MARKET_MARKER_FILE), { throwIfNoEntry: false });
          return {
            installed: true,
            installedSource: markerStat && !markerStat.isSymbolicLink() && markerStat.isFile() ? "market" : "huixin",
          };
        }
      }
    } catch (_) {}
    try {
      const lib = relay?.listLibrary?.();
      const groups = lib?.skills?.groups || [];
      const hit = groups.find((g) => g && g.available !== false && (
        String(g.originalName || "").toLowerCase() === item.id ||
        String(g.name || "").toLowerCase() === item.id
      ));
      if (hit) return { installed: true, installedSource: hit.source || "local" };
    } catch (_) {}
    return { installed: false, installedSource: null };
  }

  if (item.kind === "mcp") {
    const targetName = item.mcpConfig.name;
    try {
      const lib = relay?.listLibrary?.();
      const groups = lib?.mcp?.groups || [];
      const hit = groups.find((g) => g && g.available !== false && (g.name === targetName || g.originalName === targetName));
      if (hit) {
        return { installed: true, installedSource: hit.manual ? "market" : (hit.source || "local") };
      }
    } catch (_) {}
    try {
      const listed = relay?.listMcp?.();
      const hit = (listed?.servers || []).find((s) => s && s.available !== false && (s.name === targetName || s.originalName === targetName));
      if (hit) return { installed: true, installedSource: hit.source || "local" };
    } catch (_) {}
    return { installed: false, installedSource: null };
  }

  if (item.kind === "web-ext") {
    try {
      const listed = extensionsHost?.list?.();
      const extensions = Array.isArray(listed?.extensions) ? listed.extensions : [];
      const targetUrl = normalizeUrlForCompare(item.webConfig.url);
      const hit = extensions.find((ext) => ext && (
        ext.id === item.id ||
        (ext.kind === "web" && normalizeUrlForCompare(ext.url) === targetUrl)
      ));
      if (hit) return { installed: true, installedSource: hit.source || "custom-web" };
    } catch (_) {}
    return { installed: false, installedSource: null };
  }

  return { installed: false, installedSource: null };
}

function toPublicItem(item, ctx) {
  const status = inspectInstalledState(item, ctx);
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    publisher: item.publisher,
    category: item.category,
    summary: item.summary,
    description: item.description,
    version: item.version,
    homepage: item.homepage,
    tags: item.tags.slice(),
    trust: item.trust,
    permissions: item.permissions.slice(),
    installTarget: item.installTarget,
    installed: status.installed,
    installedSource: status.installedSource,
    mcpPreview: item.kind === "mcp" ? buildMcpPreview(item.mcpConfig) : null,
    webPreview: item.kind === "web-ext" ? { url: item.webConfig.url, shortTitle: item.webConfig.shortTitle } : null,
  };
}

function createPluginMarket(defaultOptions = {}) {
  let cachedRemote = null; // { items, updatedAt, manifestUrl, fetchedAt }

  function resolveConfig(options = {}) {
    const merged = { ...defaultOptions, ...options };
    const env = merged.env || process.env;
    const explicit = Object.prototype.hasOwnProperty.call(merged, "manifestUrl")
      ? merged.manifestUrl
      : (typeof env.HUIXIN_MARKET_MANIFEST_URL === "string" && env.HUIXIN_MARKET_MANIFEST_URL.trim()
        ? env.HUIXIN_MARKET_MANIFEST_URL.trim()
        : undefined);
    const hasExplicitUrl = explicit !== undefined;
    const manifestUrl = hasExplicitUrl ? explicit : DEFAULT_MANIFEST_URL;
    const offline = merged.offline === true || manifestUrl === null || manifestUrl === "";
    const cacheTtlMs = Number.isFinite(merged.cacheTtlMs) && merged.cacheTtlMs >= 0 ? merged.cacheTtlMs : DEFAULT_CACHE_TTL_MS;
    const timeoutMs = Number.isFinite(merged.timeoutMs) && merged.timeoutMs > 0 ? Math.min(merged.timeoutMs, REMOTE_TIMEOUT_MS) : REMOTE_TIMEOUT_MS;
    const httpRequest = typeof merged.httpRequest === "function" ? merged.httpRequest : requestViaSystemProxy;
    const now = typeof merged.now === "function" ? merged.now : () => Date.now();
    return { merged, manifestUrl, hasExplicitUrl, offline, cacheTtlMs, timeoutMs, httpRequest, now };
  }

  async function resolveCatalogSource({ refresh = false, options = {} } = {}) {
    const cfg = resolveConfig(options);
    const nowMs = cfg.now();

    if (cfg.offline) {
      return {
        source: "builtin",
        manifestUrl: null,
        updatedAt: BUILTIN_UPDATED_AT,
        offlineReason: "已处于离线模式，当前使用内置精选目录",
        items: BUILTIN_ITEMS,
      };
    }

    const urlCheck = validateManifestUrl(cfg.manifestUrl);
    if (!urlCheck.valid) {
      return {
        source: "builtin",
        manifestUrl: null,
        updatedAt: BUILTIN_UPDATED_AT,
        offlineReason: urlCheck.reason,
        items: BUILTIN_ITEMS,
      };
    }

    if (!refresh && cachedRemote && cachedRemote.manifestUrl === urlCheck.url && (nowMs - cachedRemote.fetchedAt) < cfg.cacheTtlMs) {
      return {
        source: "remote",
        manifestUrl: cachedRemote.manifestUrl,
        updatedAt: cachedRemote.updatedAt,
        offlineReason: null,
        items: cachedRemote.items,
      };
    }

    // Without an explicit manifest URL configured, return builtin immediately on
    // regular loads and only hit the network when the user explicitly refreshes.
    if (!refresh && !cfg.hasExplicitUrl) {
      return {
        source: "builtin",
        manifestUrl: urlCheck.url,
        updatedAt: BUILTIN_UPDATED_AT,
        offlineReason: null,
        items: BUILTIN_ITEMS,
      };
    }

    try {
      const res = await cfg.httpRequest({
        url: urlCheck.url,
        method: "GET",
        headers: {
          Accept: "application/json",
          "User-Agent": "Huixin-Market/1.0",
        },
        timeoutMs: cfg.timeoutMs,
        retries: 0,
        responseType: "json",
        maxBytes: REMOTE_MAX_BYTES,
      });
      const status = Number(res?.status || 0);
      if (status !== 200 || !res?.data) {
        return {
          source: "builtin",
          manifestUrl: urlCheck.url,
          updatedAt: BUILTIN_UPDATED_AT,
          offlineReason: status ? `远端清单暂不可用（HTTP ${status}），已使用内置精选目录` : "远端清单暂不可达，已使用内置精选目录",
          items: BUILTIN_ITEMS,
        };
      }
      const validated = validateManifestPayload(res.data);
      if (!validated.valid) {
        return {
          source: "builtin",
          manifestUrl: urlCheck.url,
          updatedAt: BUILTIN_UPDATED_AT,
          offlineReason: `${validated.reason}，已回退到内置精选目录`,
          items: BUILTIN_ITEMS,
        };
      }
      cachedRemote = {
        items: validated.items,
        updatedAt: validated.updatedAt,
        manifestUrl: urlCheck.url,
        fetchedAt: cfg.now(),
      };
      return {
        source: "remote",
        manifestUrl: urlCheck.url,
        updatedAt: validated.updatedAt,
        offlineReason: null,
        items: validated.items,
      };
    } catch (err) {
      const reason = err?.code === "RESPONSE_TOO_LARGE"
        ? "远端清单体积超过 512 KiB 安全上限，已使用内置精选目录"
        : err?.code === "TIMEOUT"
          ? "远端清单连接超时（5 秒），已使用内置精选目录"
          : "当前处于离线或网络受限状态，已使用内置精选目录";
      return {
        source: "builtin",
        manifestUrl: urlCheck.url,
        updatedAt: BUILTIN_UPDATED_AT,
        offlineReason: reason,
        items: BUILTIN_ITEMS,
      };
    }
  }

  function findItem(id) {
    const activeItems = cachedRemote?.items || BUILTIN_ITEMS;
    return activeItems.find((entry) => entry.id === id) || BUILTIN_ITEMS.find((entry) => entry.id === id) || null;
  }

  async function getCatalog({ refresh = false, relay, extensionsHost, options = {} } = {}) {
    const resolved = await resolveCatalogSource({ refresh: Boolean(refresh), options });
    const ctx = { relay, extensionsHost, options: { ...defaultOptions, ...options } };
    return {
      ok: true,
      source: resolved.source,
      manifestUrl: resolved.manifestUrl,
      updatedAt: resolved.updatedAt,
      offlineReason: resolved.offlineReason,
      items: resolved.items.map((item) => toPublicItem(item, ctx)),
    };
  }

  async function installItem({ id, confirm, relay, extensionsHost, options = {} } = {}) {
    if (!isValidItemId(id)) {
      throw fail(400, "插件标识无效（仅允许小写字母、数字、连字符或下划线，最长 64 位）");
    }
    const item = findItem(id);
    if (!item) throw fail(404, "市场中未找到该条目");
    const mergedOptions = { ...defaultOptions, ...options };
    const ctx = { relay, extensionsHost, options: mergedOptions };

    if (item.kind === "skill") {
      const root = huixinUserRoot(mergedOptions);
      const parent = path.dirname(root);
      if (!checkedDirectory(parent, false)) throw fail(404, "用户主目录不存在");
      if (path.relative(parent, fs.realpathSync(parent)) !== "") throw fail(409, "不能通过目录链接安装技能");
      checkedDirectory(root, true);
      const skillsDir = path.join(root, "skills");
      checkedDirectory(skillsDir, true);
      const targetDir = path.join(skillsDir, item.id);
      if (path.dirname(path.resolve(targetDir)) !== path.resolve(skillsDir)) {
        throw fail(400, "技能安装路径无效");
      }
      checkedDirectory(targetDir, true);
      const realSkillsDir = fs.realpathSync(skillsDir);
      const realTargetDir = fs.realpathSync(targetDir);
      if (path.dirname(realTargetDir) !== realSkillsDir) {
        throw fail(409, "技能目标目录链接超出允许范围");
      }
      const existingMd = safeStat(path.join(targetDir, "SKILL.md"));
      const existingMarker = safeStat(path.join(targetDir, MARKET_MARKER_FILE));
      if (existingMd && !existingMarker) {
        throw fail(409, "目标目录已存在手动维护的技能，为防止覆盖已拒绝安装");
      }
      atomicWriteFileSync(targetDir, "SKILL.md", item.skillContent);
      atomicWriteFileSync(targetDir, MARKET_MARKER_FILE, JSON.stringify({
        id: item.id,
        name: item.name,
        version: item.version,
        installedAt: new Date().toISOString(),
        source: "huixin-market",
      }, null, 2) + "\n");
      relay?.invalidateCapabilityCatalog?.();
      runCompleteSync(relay);
      return {
        ok: true,
        item: toPublicItem(item, ctx),
        installedPath: targetDir,
      };
    }

    if (item.kind === "mcp") {
      if (confirm !== true) {
        throw fail(400, "安装 MCP 服务前请先确认配置预览（confirm: true）");
      }
      if (typeof relay?.upsertMcp !== "function") {
        throw fail(501, "当前工作台未启用 MCP 登记服务");
      }
      const mcpConfig = validateMcpConfig(item.mcpConfig);
      if (!mcpConfig) throw fail(400, "MCP 配置未通过安全校验");
      relay.upsertMcp(mcpConfig);
      runCompleteSync(relay);
      return {
        ok: true,
        item: toPublicItem(item, ctx),
        mcpName: mcpConfig.name,
      };
    }

    if (item.kind === "web-ext") {
      if (!extensionsHost || typeof extensionsHost.registerExtension !== "function") {
        throw fail(501, "当前工作台未启用侧栏扩展宿主");
      }
      const existing = typeof extensionsHost.getDefinition === "function" ? extensionsHost.getDefinition(item.id) : null;
      let extension;
      if (existing && existing.kind === "web" && normalizeUrlForCompare(existing.url) === normalizeUrlForCompare(item.webConfig.url)) {
        if (!existing.enabled && typeof extensionsHost.setEnabled === "function") {
          const enabledRes = await extensionsHost.setEnabled(existing.id, true);
          extension = enabledRes?.extension || extensionsHost.toPublicInfo?.(existing);
        } else {
          extension = extensionsHost.toPublicInfo?.(existing) || existing;
        }
      } else {
        const reg = extensionsHost.registerExtension({
          kind: "web",
          id: item.id,
          displayName: item.name,
          shortTitle: item.webConfig.shortTitle,
          description: item.summary,
          url: item.webConfig.url,
        });
        extension = reg?.extension || null;
      }
      return {
        ok: true,
        item: toPublicItem(item, ctx),
        extension,
      };
    }

    throw fail(400, "不支持的市场条目类型");
  }

  async function uninstallItem({ id, relay, extensionsHost, options = {} } = {}) {
    if (!isValidItemId(id)) {
      throw fail(400, "插件标识无效");
    }
    const item = findItem(id);
    if (!item) throw fail(404, "市场中未找到该条目");
    const mergedOptions = { ...defaultOptions, ...options };

    if (item.kind === "skill") {
      const root = huixinUserRoot(mergedOptions);
      const parent = path.dirname(root);
      if (!checkedDirectory(parent, false) || path.relative(parent, fs.realpathSync(parent)) !== "") {
        throw fail(409, "不能通过目录链接卸载技能");
      }
      if (!checkedDirectory(root, false)) throw fail(404, "该技能未安装在 ~/.huixin/skills 中");
      const skillsDir = path.join(root, "skills");
      if (!checkedDirectory(skillsDir, false)) throw fail(404, "该技能未安装在 ~/.huixin/skills 中");
      const targetDir = path.join(skillsDir, item.id);
      if (path.dirname(path.resolve(targetDir)) !== path.resolve(skillsDir)) {
        throw fail(400, "技能卸载路径无效");
      }
      const stat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
      if (!stat) throw fail(404, "该技能未安装在 ~/.huixin/skills 中");
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw fail(409, "目标路径不是普通目录，已拒绝卸载");
      }
      const realSkillsDir = fs.realpathSync(skillsDir);
      const realTargetDir = fs.realpathSync(targetDir);
      if (path.dirname(realTargetDir) !== realSkillsDir) {
        throw fail(409, "技能目录链接超出允许范围，已拒绝卸载");
      }
      const markerStat = safeStat(path.join(targetDir, MARKET_MARKER_FILE));
      if (!markerStat) {
        throw fail(409, "该技能并非由插件市场安装，为防止误删已拒绝卸载");
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
      relay?.invalidateCapabilityCatalog?.();
      const synced = runCompleteSync(relay);
      if (synced && typeof relay?.pruneMissingLibrary === "function") {
        const missingIds = (synced.skills?.groups || [])
          .filter((g) => g && g.available === false && (
            samePath(g.path, targetDir) ||
            (Array.isArray(g.sources) && g.sources.some((s) => samePath(s?.path, targetDir)))
          ))
          .map((g) => g.id);
        if (missingIds.length) {
          relay.pruneMissingLibrary({ kind: "skills", ids: missingIds });
        }
      }
      return { ok: true, id: item.id };
    }

    if (item.kind === "mcp") {
      if (typeof relay?.removeMcp !== "function") {
        throw fail(501, "当前工作台未启用 MCP 管理服务");
      }
      const mcpName = item.mcpConfig.name;
      const groups = relay.listLibrary?.()?.mcp?.groups || [];
      const found = groups.find((g) => g && (g.name === mcpName || g.originalName === mcpName));
      if (!found) throw fail(404, "未找到已登记的 MCP 服务");
      if (found.builtin) throw fail(400, "内置服务不可卸载");
      if (found.managed && !found.manual) {
        throw fail(409, "该 MCP 来自外部 CLI 配置，请在对应配置文件中移除");
      }
      relay.removeMcp(found.name);
      runCompleteSync(relay);
      return { ok: true, id: item.id, mcpName: found.name };
    }

    if (item.kind === "web-ext") {
      if (!extensionsHost || typeof extensionsHost.removeExtension !== "function") {
        throw fail(501, "当前工作台未启用侧栏扩展宿主");
      }
      await extensionsHost.removeExtension(item.id);
      return { ok: true, id: item.id };
    }

    throw fail(400, "不支持的市场条目类型");
  }

  function clearCache() {
    cachedRemote = null;
  }

  return {
    getCatalog,
    installItem,
    uninstallItem,
    clearCache,
  };
}

const defaultMarket = createPluginMarket();

module.exports = {
  DEFAULT_MANIFEST_URL,
  ALLOWED_MANIFEST_HOSTS,
  REMOTE_TIMEOUT_MS,
  REMOTE_MAX_BYTES,
  BUILTIN_ITEMS,
  validateManifestUrl,
  validateManifestPayload,
  validateMcpConfig,
  validateSkillContent,
  createPluginMarket,
  getCatalog: defaultMarket.getCatalog,
  installItem: defaultMarket.installItem,
  uninstallItem: defaultMarket.uninstallItem,
};
