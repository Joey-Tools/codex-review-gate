import { createHash } from "node:crypto";

import { CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE } from "./core.mjs";

export const V2_REQUIRED_CHECK_NAME = "codex/github-review-gate";
export const V2_VERIFIER_WORKFLOW_PATH = "codex-review-gate.yml";
export const V2_VERIFIER_WORKFLOW_NAME = "Codex Review Gate Verifier";
export const V2_GITHUB_ACTIONS_APP_ID = 15_368;
export const V2_REQUEST_MARKER = "codex-review-gate-request-v2";
export const V2_STICKY_MARKER = "codex-review-gate:v2:diagnostic";
export const V2_STABILITY_INTERVAL_MS = 5_000;
export const V2_STABILITY_WINDOW_MS = 60_000;
export const V2_REACTION_FETCH_CONCURRENCY = 4;
export const V2_OUTPUT_KEYS = Object.freeze([
  "execution_health",
  "gate_outcome",
  "recovery_code",
  "retry_safe",
]);

export const V2_LIMITS_PROFILES = Object.freeze({
  default: Object.freeze({
    maxPages: 100,
    maxObjects: 2_000,
    maxAttempts: 128,
    maxSnapshotBytes: 32 * 1024 * 1024,
    requestTimeoutMs: 10_000,
    reconcileBudgetMs: 60_000,
  }),
  expanded: Object.freeze({
    maxPages: 500,
    maxObjects: 10_000,
    maxAttempts: 512,
    maxSnapshotBytes: 64 * 1024 * 1024,
    requestTimeoutMs: 20_000,
    reconcileBudgetMs: 300_000,
  }),
});

export const V2_HARD_LIMITS = Object.freeze({
  maxPages: 1_000,
  maxObjects: 20_000,
  maxAttempts: 2_048,
  maxSnapshotBytes: 64 * 1024 * 1024,
  requestTimeoutMs: 30_000,
  reconcileBudgetMs: 720_000,
});

export const V2_RECOVERY_CODES = Object.freeze(new Set([
  "none",
  "wait_provider",
  "reconcile",
  "fix_findings",
  "request_clean_generation",
  "retry_reconcile",
  "wait_then_reconcile",
  "use_expanded_limits",
  "raise_protected_limit",
  "refresh_head",
  "repair_permissions",
  "retry_begin",
  "unsupported_target",
  "create_verifier_run",
]));

export const FULL_SHA = /^[0-9a-f]{40}$/u;
export const POSITIVE_DECIMAL = /^[1-9][0-9]*$/u;
export const SAFE_REPOSITORY_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/u;
export const OFFICIAL_CODEX_BOT_LOGIN = "chatgpt-codex-connector[bot]";
export const OFFICIAL_CODEX_APP_SLUG = "chatgpt-codex-connector";
export const EXACT_CODEX_LOGINS = new Set([OFFICIAL_CODEX_BOT_LOGIN]);
export const GITHUB_ACTIONS_BOT_LOGIN = "github-actions[bot]";
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
export const V2_RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => [key, canonicalize(value[key])]),
  );
}

export function canonicalPositiveId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string" && POSITIVE_DECIMAL.test(value)) return value;
  return null;
}

export function isCanonicalUtcTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3}))?Z$/u.exec(value);
  if (!match) return false;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return false;
  return new Date(time).toISOString() === `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
}

export function oneLine(value, fallback) {
  const normalized = String(value ?? "").replace(/[\r\n]+/gu, " ").trim();
  return normalized || fallback;
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function sleepMilliseconds(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validateV2StabilityTiming(intervalMs, windowMs) {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs <= 0 ||
    !Number.isSafeInteger(windowMs) ||
    windowMs < intervalMs
  ) {
    throw new TypeError("snapshot stability timing must be positive bounded integers");
  }
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function normalizeV2EvidenceError(value) {
  const message = typeof value === "string" ? value : value?.message;
  const createdAt = typeof value === "string" ? null : value?.createdAt;
  const rawHeadSha = typeof value === "string" ? "" : String(value?.headSha || "").toLowerCase();
  const recoveryProvenance =
    typeof value !== "string" &&
    value?.recoveryProvenance === CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE
      ? CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE
      : null;
  return {
    message: oneLine(message, "Unknown Codex evidence error"),
    createdMs: isCanonicalUtcTimestamp(createdAt) ? Date.parse(createdAt) : null,
    headSha: FULL_SHA.test(rawHeadSha) ? rawHeadSha : null,
    ...(recoveryProvenance ? { recoveryProvenance } : {}),
  };
}

export function exitCodeForV2Report(report, triggerKind) {
  if (triggerKind === "verifier") {
    return report.executionHealth === "healthy" && report.gateOutcome === "success" ? 0 : 1;
  }
  return report.executionHealth === "healthy" ? 0 : 1;
}

export function normalizeV2ReviewThreadCommentUrl(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "github.com" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) return null;
    return parsed.href;
  } catch {
    return null;
  }
}
