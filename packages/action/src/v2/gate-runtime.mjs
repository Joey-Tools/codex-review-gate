#!/usr/bin/env node

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import {
  CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE,
  codexInlineParentReviewBodyHasClosedGrammar,
  isCodexSecurityReviewBody,
  parseCodexIssueCommentArtifact,
  parseCodexReviewArtifact,
  parseCodexSecurityIssueCommentArtifact,
  parseCodexSecurityReviewArtifact,
  projectCodexBodyForGrammar,
} from "../core.mjs";

export const V2_REQUIRED_CHECK_NAME = "codex/github-review-gate";
export const V2_VERIFIER_WORKFLOW_PATH = "codex-review-gate.yml";
const V2_VERIFIER_WORKFLOW_NAME = "Codex Review Gate Verifier";
export const V2_GITHUB_ACTIONS_APP_ID = 15_368;
export const V2_REQUEST_MARKER = "codex-review-gate-request-v2";
export const V2_STICKY_MARKER = "codex-review-gate:v2:diagnostic";
export const V2_STABILITY_INTERVAL_MS = 5_000;
export const V2_STABILITY_WINDOW_MS = 60_000;
export const V2_REACTION_FETCH_CONCURRENCY = 4;
const V2_REACTION_BATCH_SIZE = 8;
const V2_REACTION_PAGE_SIZE = 100;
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

const FULL_SHA = /^[0-9a-f]{40}$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/u;
const SAFE_REPOSITORY_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/u;
const OFFICIAL_CODEX_BOT_LOGIN = "chatgpt-codex-connector[bot]";
const OFFICIAL_DEPENDABOT_LOGIN = "dependabot[bot]";
const OFFICIAL_DEPENDABOT_ACCOUNT_ID = 49_699_333;
const V2_REACTION_CONTENTS = new Set([
  "+1",
  "-1",
  "confused",
  "eyes",
  "heart",
  "hooray",
  "laugh",
  "rocket",
]);
const V2_CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER =
  "<!-- codex-pull-request-review-summary -->";
const V2_DELETED_COMMENTS_PAGE_SIZE = 100;
const V2_OBSERVED_HISTORY_POISON = Symbol("v2-observed-history-poison");
const V2_OBSERVED_HISTORY_COUNT_FLOOR = Symbol("v2-observed-history-count-floor");
const V2_OBSERVED_HISTORY_RAW_IDENTITIES = Symbol(
  "v2-observed-history-raw-identities",
);
const V2_OBSERVED_HISTORY_PARTIAL_FACTS = Symbol(
  "v2-observed-history-partial-facts",
);
const V2_OBSERVED_BASE_EPOCH_COUNT_FLOOR = Symbol(
  "v2-observed-base-epoch-count-floor",
);
const V2_OBSERVED_BASE_EPOCH_LATEST = Symbol(
  "v2-observed-base-epoch-latest",
);
const V2_OBSERVED_CARRIER_FINGERPRINTS = Symbol(
  "v2-observed-carrier-fingerprints",
);
const V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS = Symbol(
  "v2-observed-diagnostic-summary-ids",
);
const V2_PENDING_REVIEW_DELETION_CONFIRMATIONS = Symbol(
  "v2-pending-review-deletion-confirmations",
);
const V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS = Symbol(
  "v2-confirmed-deleted-pending-review-fingerprints",
);
const V2_DELETED_COMMENTS_QUERY = `query CodexReviewGateDeletedComments(
  $owner: String!
  $repo: String!
  $number: Int!
  $cursor: String
  $commentCursor: String
  $includeDeleted: Boolean!
  $includeComments: Boolean!
  $includeBaseEpoch: Boolean = false
) {
  repository(owner: $owner, name: $repo) {
    nameWithOwner
    pullRequest(number: $number) {
      number
      baseEpochTimelineItems: timelineItems(
        last: 1
        itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]
      ) @include(if: $includeBaseEpoch) {
        filteredCount
        pageCount
        nodes {
          __typename
          ... on BaseRefChangedEvent {
            id
            createdAt
            previousRefName
            currentRefName
            actor { __typename login }
          }
          ... on BaseRefForcePushedEvent {
            id
            createdAt
            beforeCommit { oid }
            afterCommit { oid }
            ref { name }
            actor { __typename login }
          }
        }
      }
      timelineItems(
        first: ${V2_DELETED_COMMENTS_PAGE_SIZE}
        after: $cursor
        itemTypes: [COMMENT_DELETED_EVENT]
      ) @include(if: $includeDeleted) {
        totalCount
        filteredCount
        pageCount
        nodes {
          __typename
          ... on CommentDeletedEvent {
            id
            createdAt
            actor { __typename login }
            deletedCommentAuthor { __typename login }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
      comments(
        first: ${V2_DELETED_COMMENTS_PAGE_SIZE}
        after: $commentCursor
      ) @include(if: $includeComments) {
        totalCount
        nodes {
          databaseId: fullDatabaseId
          body
          createdAt
          updatedAt
          lastEditedAt
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
export function normalizeV2Operation(raw) {
  const operation = String(raw ?? "").trim() || "reconcile";
  if (
    operation !== "reconcile" &&
    operation !== "begin-review" &&
    operation !== "report-completion"
  ) {
    throw new Error(
      "OPERATION_INPUT must be exactly reconcile, begin-review, or report-completion",
    );
  }
  return operation;
}

export function normalizeV2RequestReview(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "" || value === "true") return true;
  if (value === "false") return false;
  throw new Error("REQUEST_REVIEW_INPUT must be exactly true or false");
}

export function normalizeV2LimitsProfile(raw) {
  const profile = String(raw ?? "").trim() || "default";
  if (!Object.hasOwn(V2_LIMITS_PROFILES, profile)) {
    throw new Error("LIMITS_PROFILE must be exactly default or expanded");
  }
  return profile;
}

export function buildCanonicalV2ReviewRequestBody({
  repositoryId,
  prNumber,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  runId,
} = {}) {
  const rawHead = String(headSha ?? "");
  const normalizedHead = rawHead.toLowerCase();
  if (!FULL_SHA.test(normalizedHead) || rawHead !== normalizedHead) {
    throw new Error("canonical Codex review request head must be one full lowercase SHA");
  }
  const rawBase = String(baseSha ?? "");
  const normalizedBase = rawBase.toLowerCase();
  if (!FULL_SHA.test(normalizedBase) || rawBase !== normalizedBase) {
    throw new Error("canonical Codex review request base must be one full lowercase SHA");
  }
  const normalizedBaseRef = String(baseRef ?? "");
  if (
    normalizedBaseRef.trim() === "" ||
    normalizedBaseRef !== normalizedBaseRef.trim() ||
    /[\u0000-\u001f\u007f]/u.test(normalizedBaseRef)
  ) {
    throw new Error("canonical Codex review request base ref must be one non-empty ref name");
  }
  const normalizedRepositoryId = canonicalPositiveId(repositoryId);
  const normalizedPrNumber = canonicalPositiveId(prNumber);
  const normalizedBaseRepositoryId = canonicalPositiveId(baseRepositoryId);
  const normalizedRunId = canonicalPositiveId(runId);
  if (
    !normalizedRepositoryId ||
    !normalizedPrNumber ||
    !normalizedBaseRepositoryId ||
    !normalizedRunId
  ) {
    throw new Error(
      "canonical Codex review request requires repository, base-repository, PR, and run ids",
    );
  }
  const binding = canonicalJson({
    version: 2,
    repositoryId: normalizedRepositoryId,
    prNumber: normalizedPrNumber,
    headSha: normalizedHead,
    baseSha: normalizedBase,
    baseRef: normalizedBaseRef,
    baseRepositoryId: normalizedBaseRepositoryId,
    runId: normalizedRunId,
  });
  return `@codex review\n\n<!-- ${V2_REQUEST_MARKER}\n${binding}\n-->`;
}

export function parseCanonicalV2ReviewRequestBody(body) {
  if (typeof body !== "string") return null;
  const match = new RegExp(
    `^@codex review\\n\\n<!-- ${escapeRegExp(V2_REQUEST_MARKER)}\\n([^\\n]+)\\n-->$`,
    "u",
  ).exec(body);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (
    !isPlainRecord(parsed) ||
    Object.keys(parsed).sort().join(",") !==
      "baseRef,baseRepositoryId,baseSha,headSha,prNumber,repositoryId,runId,version" ||
    parsed.version !== 2 ||
    !FULL_SHA.test(String(parsed.headSha ?? "")) ||
    !FULL_SHA.test(String(parsed.baseSha ?? "")) ||
    typeof parsed.baseRef !== "string" ||
    parsed.baseRef.trim() === "" ||
    parsed.baseRef !== parsed.baseRef.trim() ||
    /[\u0000-\u001f\u007f]/u.test(parsed.baseRef) ||
    !canonicalPositiveId(parsed.repositoryId) ||
    !canonicalPositiveId(parsed.prNumber) ||
    !canonicalPositiveId(parsed.baseRepositoryId) ||
    !canonicalPositiveId(parsed.runId)
  ) {
    return null;
  }
  const headSha = String(parsed.headSha).toLowerCase();
  const baseSha = String(parsed.baseSha).toLowerCase();
  const binding = {
    version: 2,
    repositoryId: canonicalPositiveId(parsed.repositoryId),
    prNumber: canonicalPositiveId(parsed.prNumber),
    headSha,
    baseSha,
    baseRef: parsed.baseRef,
    baseRepositoryId: canonicalPositiveId(parsed.baseRepositoryId),
    runId: canonicalPositiveId(parsed.runId),
  };
  return body === buildCanonicalV2ReviewRequestBody(binding)
    ? binding
    : null;
}

export function canonicalV2RequestComments(comments) {
  return (comments ?? []).flatMap((comment) => {
    const binding = parseCanonicalV2ReviewRequestBody(comment?.body);
    if (
      !binding ||
      !canonicalPositiveId(comment?.id) ||
      comment?.user?.login !== "github-actions[bot]" ||
      comment?.user?.type !== "Bot" ||
      hasV2ObservedIssueCommentEdit(comment)
    ) {
      return [];
    }
    return [{ comment, binding }];
  });
}

export function buildV2ReactionCleanArtifacts(requests, reactionsByCommentId) {
  const artifacts = [];
  const errors = [];
  let livenessVetoed = false;
  const canonicalReactionIdCounts = new Map();
  for (const inventory of reactionsByCommentId?.values() ?? []) {
    for (const reaction of inventory) {
      const id = canonicalPositiveId(reaction?.id);
      if (id) canonicalReactionIdCounts.set(id, (canonicalReactionIdCounts.get(id) || 0) + 1);
    }
  }
  const reportedDuplicateReactionIds = new Set();
  for (const { comment, binding } of requests ?? []) {
    const commentId = String(comment.id);
    if (
      !isCanonicalUtcTimestamp(comment.created_at) ||
      !isCanonicalUtcTimestamp(comment.updated_at)
    ) {
      errors.push(`Review request ${commentId} has invalid creation or update time`);
      continue;
    }
    const requestCreatedAt = Date.parse(comment.created_at);
    const requestUpdatedAt = Date.parse(comment.updated_at);
    if (requestUpdatedAt < requestCreatedAt) {
      errors.push(`Review request ${commentId} was updated before it was created`);
      continue;
    }
    const plusOnes = [];
    const eyes = [];
    for (const reaction of reactionsByCommentId?.get(commentId) ?? []) {
      if (reaction?.content !== "+1" && reaction?.content !== "eyes") continue;
      if (reaction?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN) continue;
      if (reaction?.user?.type !== "Bot") {
        errors.push(v2InvalidProviderReactionProvenanceError(reaction));
        continue;
      }
      const reactionId = canonicalPositiveId(reaction.id);
      if (!reactionId) {
        errors.push(
          `Codex ${reaction.content} reaction on request ${commentId} has no canonical positive id`,
        );
        continue;
      }
      if (canonicalReactionIdCounts.get(reactionId) !== 1) {
        if (!reportedDuplicateReactionIds.has(reactionId)) {
          errors.push(
            `Codex ${reaction.content} reaction identity ${reactionId} appears more than once`,
          );
          reportedDuplicateReactionIds.add(reactionId);
        }
        continue;
      }
      if (!isCanonicalUtcTimestamp(reaction.created_at)) {
        errors.push(`Codex ${reaction.content} reaction ${reactionId} has no canonical creation time`);
        continue;
      }
      const reactionTime = Date.parse(reaction.created_at);
      if (reaction.content === "+1" && reactionTime <= requestUpdatedAt) {
        errors.push(
          `Codex +1 reaction ${reactionId} is not strictly after the current request revision ${commentId}`,
        );
        continue;
      }
      if (reactionTime <= requestUpdatedAt) continue;
      (reaction.content === "+1" ? plusOnes : eyes).push({
        reaction,
        id: reactionId,
        createdMs: reactionTime,
      });
    }
    plusOnes.sort(compareV2ReactionSignalsNewestFirst);
    const selected = plusOnes[0] || null;
    if (!selected) continue;
    if (eyes.some((candidate) => candidate.createdMs >= selected.createdMs)) {
      livenessVetoed = true;
      continue;
    }
    const reaction = selected.reaction;
    const reactionId = selected.id;
    const carrier = {
      request: {
        id: commentId,
        body: comment.body,
        createdAt: comment.created_at ?? null,
        updatedAt: comment.updated_at ?? null,
        author: {
          login: comment.user?.login ?? null,
          type: comment.user?.type ?? null,
        },
      },
      reaction: {
        id: reactionId,
        content: reaction.content,
        createdAt: reaction.created_at,
        author: {
          login: reaction.user.login,
          type: reaction.user.type,
        },
      },
    };
    artifacts.push({
      kind: "clean",
      source: "request-reaction",
      id: reactionId,
      requestId: commentId,
      headSha: binding.headSha,
      createdAt: reaction.created_at,
      carrierCreatedAt: comment.created_at ?? null,
      carrierUpdatedAt: reaction.created_at,
      carrierDigest: `sha256:${sha256(canonicalJson(carrier))}`,
    });
  }
  return { artifacts, errors, livenessVetoed };
}

export function fingerprintV2Snapshot(snapshot) {
  return `sha256:${sha256(canonicalJson(snapshot))}`;
}

export async function waitForStableV2Snapshot({
  loadSnapshot,
  sleep = sleepMilliseconds,
  now = monotonicMilliseconds,
  intervalMs = V2_STABILITY_INTERVAL_MS,
  windowMs = V2_STABILITY_WINDOW_MS,
} = {}) {
  if (
    typeof loadSnapshot !== "function" ||
    typeof sleep !== "function" ||
    typeof now !== "function"
  ) {
    throw new TypeError(
      "waitForStableV2Snapshot requires loadSnapshot, sleep, and monotonic clock functions",
    );
  }
  validateV2StabilityTiming(intervalMs, windowMs);

  const comparisons = Math.floor(windowMs / intervalMs);
  const deadlineMs = now() + windowMs;
  let previous = await loadSnapshot();
  let loads = 1;
  if (now() >= deadlineMs) {
    return { kind: "unstable", snapshot: previous, loads };
  }
  for (let comparison = 0; comparison < comparisons; comparison += 1) {
    const remainingMs = deadlineMs - now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(intervalMs, remainingMs));
    if (now() >= deadlineMs) break;
    const current = await loadSnapshot();
    loads += 1;
    if (now() >= deadlineMs) {
      previous = current;
      break;
    }
    if (
      previous?.selfConsistent === true &&
      current?.selfConsistent === true &&
      previous.headSha === current.headSha &&
      previous.fingerprint === current.fingerprint
    ) {
      return { kind: "stable", snapshot: current, loads };
    }
    previous = current;
  }
  return { kind: "unstable", snapshot: previous, loads };
}

export function buildV2GateReport({
  executionHealth,
  gateOutcome,
  reason,
  recoveryCode,
  retrySafe,
  requiresReplacementPr = false,
  findingsUnresolved = 0,
  findingsResolved = 0,
  findingsHistorical = 0,
  findingsIndeterminate = 0,
  reviewThreads = null,
  carrierDiagnostics = [],
} = {}) {
  if (executionHealth !== "healthy" && executionHealth !== "unhealthy") {
    throw new Error("executionHealth must be healthy or unhealthy");
  }
  if (!new Set(["success", "failure", "pending", "not_applicable", "unknown"]).has(gateOutcome)) {
    throw new Error(
      "gateOutcome must be success, failure, pending, not_applicable, or unknown",
    );
  }
  if (executionHealth === "unhealthy" && gateOutcome === "success") {
    throw new Error("unhealthy/success is not a valid v2 result");
  }
  if (!V2_RECOVERY_CODES.has(recoveryCode)) {
    throw new Error(`recoveryCode is not in the closed v2 set: ${recoveryCode}`);
  }
  const counts = {
    unresolved: findingsUnresolved,
    resolved: findingsResolved,
    historical: findingsHistorical,
    indeterminate: findingsIndeterminate,
  };
  for (const [name, value] of Object.entries(counts)) {
    if (value !== "unknown" && (!Number.isSafeInteger(value) || value < 0)) {
      throw new Error(`count ${name} must be a non-negative safe integer or unknown`);
    }
  }
  const normalizedReason = oneLine(reason, "No reason was reported").slice(0, 2_000);
  const normalizedReviewThreads = normalizeV2ReviewThreadReport(reviewThreads);
  const normalizedRetrySafe = retrySafe ?? recoveryCode === "retry_reconcile";
  if (typeof normalizedRetrySafe !== "boolean") {
    throw new Error("retrySafe must be boolean");
  }
  if (typeof requiresReplacementPr !== "boolean") {
    throw new Error("requiresReplacementPr must be boolean");
  }
  return Object.freeze({
    executionHealth,
    gateOutcome,
    reason: normalizedReason,
    recoveryCode,
    retrySafe: normalizedRetrySafe,
    requiresReplacementPr,
    counts: Object.freeze(counts),
    reviewThreads: normalizedReviewThreads,
    carrierDiagnostics: Object.freeze(normalizeV2CarrierDiagnostics(carrierDiagnostics)),
  });
}

export function writeV2GateOutputs(outputPath, report) {
  if (!outputPath) throw new Error("GITHUB_OUTPUT is required for the v2 runtime");
  const values = reportOutputValues(report);
  const lines = V2_OUTPUT_KEYS.map((key) => `${key}=${values[key]}`);
  appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
}

export function appendV2GateSummary(summaryPath, report, context = {}) {
  if (!summaryPath) return;
  const currentRunUrl = validatedV2CurrentRunUrl(context);
  const pr = context.prNumber ? `#${context.prNumber}` : "unknown";
  const head = context.headSha ? `\`${context.headSha}\`` : "unknown";
  const testMerge = FULL_SHA.test(String(context.testMergeSha || ""))
    ? `\`${context.testMergeSha}\``
    : "unknown";
  const reason = formatV2DiagnosticText(report.reason, "No reason was reported");
  const reasonLines = formatV2SummaryReason(report, reason, context);
  const nextAction = formatV2DiagnosticText(
    v2ReportNextAction(report, context),
    "Inspect the workflow run and retry safely.",
  );
  const diagnosticMetadata = context.diagnosticObservation
    ? [
        "- Interpretation: **diagnostic-only snapshot, not the current gating result**",
        "- Authority: PR Checks and the verifier summary",
        ...(context.verifierObservedAt
          ? [`- Observation time: **${context.verifierObservedAt}**`]
          : []),
      ]
    : [
        `- Findings: ${formatV2FindingCounts(report.counts)}`,
        `- Review threads: ${formatV2ReviewThreadCounts(report.reviewThreads)}`,
        `- Review-thread inventory: ${formatV2ReviewThreadStatus(report.reviewThreads.status)}`,
        ...formatV2CarrierDiagnostics(report.carrierDiagnostics),
      ];
  const threadPolicyNote = report.reviewThreads.status === "not_read"
    ? [
        "- Inline conversations are not inventoried by this Action; GitHub's required conversation-resolution rule enforces them separately. Gate success is not merge readiness.",
      ]
    : [];
  const body = [
    "## Codex GitHub Review Gate",
    "",
    ...(currentRunUrl
      ? [
          `- Current run: [Open Actions Summary](<${currentRunUrl}>)`,
          "- [Jump to Steps to unblock](#steps-to-unblock)",
          "",
        ]
      : []),
    `- Execution health: **${report.executionHealth}**`,
    `- Gate outcome: **${report.gateOutcome}**`,
    `- Pull request: **${pr}**`,
    `- Exact head: ${head}`,
    `- Test-merge commit: ${testMerge}`,
    ...reasonLines,
    `- Recovery code: \`${report.recoveryCode}\``,
    ...diagnosticMetadata,
    ...threadPolicyNote,
    ...(context.verifierRunId
      ? [
          `- Verifier run: ${formatV2DiagnosticText(context.verifierRunUrl || context.verifierRunId, "unknown", 500)}`,
          `- Verifier attempt: **${context.verifierRunAttempt}**`,
        ]
      : []),
    ...(!context.diagnosticObservation
      ? formatV2UnresolvedReviewThreadSummary(report.reviewThreads)
      : []),
    "",
    "### Steps to unblock",
    "",
    `Steps to unblock: ${nextAction}`,
    "",
  ].join("\n");
  appendFileSync(summaryPath, body, "utf8");
}

export function buildV2StickyCommentBody(report, context = {}) {
  const prNumber = Number(context.prNumber);
  const headSha = String(context.headSha ?? "").toLowerCase();
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0 || !FULL_SHA.test(headSha)) {
    throw new Error("v2 sticky report requires one PR number and full lowercase head SHA");
  }
  const reason = formatV2DiagnosticText(report.reason, "No reason was reported");
  const nextAction = formatV2DiagnosticText(
    v2ReportNextAction(report, { ...context, prNumber }),
    "Inspect the workflow run and retry safely.",
  );
  const hidden = canonicalJson({
    version: 2,
    prNumber,
    headSha,
    executionHealth: report.executionHealth,
    gateOutcome: report.gateOutcome,
    reason,
    recoveryCode: report.recoveryCode,
    retrySafe: report.retrySafe,
    requiresReplacementPr: report.requiresReplacementPr,
    nextAction,
    findingsUnresolved: report.counts.unresolved,
    findingsResolved: report.counts.resolved,
    findingsHistorical: report.counts.historical,
    findingsIndeterminate: report.counts.indeterminate,
    reviewThreads: report.reviewThreads,
  });
  if (context.diagnosticObservation === true) {
    return buildV2DiagnosticStickyBody({
      prNumber,
      headSha,
      gateOutcome: report.gateOutcome,
      reason,
      recoveryCode: report.recoveryCode,
      nextAction,
      hidden,
    });
  }
  return [
    "## Codex GitHub Review Gate",
    "",
    `**${report.gateOutcome}** — ${reason}`,
    "",
    `Findings: ${formatV2FindingCounts(report.counts)}.`,
    `Review threads: ${formatV2ReviewThreadCounts(report.reviewThreads)}.`,
    `Review-thread inventory: ${formatV2ReviewThreadStatus(report.reviewThreads.status)}.`,
    ...formatV2ReviewThreadDiagnostics(report.reviewThreads.diagnostics),
    "",
    `Recovery: \`${report.recoveryCode}\``,
    `Next action: ${nextAction}`,
    "",
    `<!-- ${V2_STICKY_MARKER} -->`,
    `<!-- ${hidden} -->`,
  ].join("\n");
}

function buildV2DiagnosticStickyBody({
  prNumber,
  headSha,
  reason,
  recoveryCode,
  nextAction,
  hidden,
}) {
  return [
    "## Codex GitHub Review Gate",
    "",
    "**Diagnostic-only verifier observation**",
    "",
    "This is not the current gating result. PR Checks and verifier summary are authoritative.",
    "",
    `Pull request: #${prNumber}`,
    `Exact head: \`${headSha}\``,
    `Observation: ${reason}`,
    `Recovery: \`${recoveryCode}\``,
    `Next action: ${nextAction}`,
    "",
    `<!-- ${V2_STICKY_MARKER} -->`,
    `<!-- ${hidden} -->`,
  ].join("\n");
}

export function isV2StickyCommentBody(body) {
  return typeof body === "string" &&
    body.replace(/\r\n?/gu, "\n").split("\n").includes(`<!-- ${V2_STICKY_MARKER} -->`);
}

function parseCanonicalV2StickyCommentBody(body) {
  if (typeof body !== "string") return null;
  const normalized = body.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  if (
    lines.length < 11 ||
    lines.at(-2) !== `<!-- ${V2_STICKY_MARKER} -->` ||
    lines.filter((line) => line === `<!-- ${V2_STICKY_MARKER} -->`).length !== 1
  ) {
    return null;
  }
  const hiddenMatch = /^<!-- (\{.*\}) -->$/u.exec(lines.at(-1));
  if (!hiddenMatch) return null;
  let hidden;
  try {
    hidden = JSON.parse(hiddenMatch[1]);
  } catch {
    return null;
  }
  const oldExpectedKeys = [
    "executionHealth",
    "findingsHistorical",
    "findingsIndeterminate",
    "findingsResolved",
    "findingsUnresolved",
    "gateOutcome",
    "headSha",
    "nextAction",
    "prNumber",
    "reason",
    "recoveryCode",
    "requiresReplacementPr",
    "retrySafe",
    "version",
  ];
  const expectedKeys = [...oldExpectedKeys, "reviewThreads"].sort();
  const actualKeys = canonicalJson(Object.keys(hidden ?? {}).sort());
  const isNewShape = actualKeys === canonicalJson(expectedKeys);
  const isLegacyShape = actualKeys === canonicalJson(oldExpectedKeys.sort());
  if (
    !isPlainRecord(hidden) ||
    canonicalJson(hidden) !== hiddenMatch[1] ||
    (!isNewShape && !isLegacyShape) ||
    hidden.version !== 2 ||
    !Number.isSafeInteger(hidden.prNumber) ||
    hidden.prNumber <= 0 ||
    typeof hidden.headSha !== "string" ||
    !FULL_SHA.test(hidden.headSha) ||
    !new Set(["healthy", "unhealthy"]).has(hidden.executionHealth) ||
    !new Set(["success", "failure", "pending", "not_applicable", "unknown"])
      .has(hidden.gateOutcome) ||
    !V2_RECOVERY_CODES.has(hidden.recoveryCode) ||
    typeof hidden.reason !== "string" ||
    typeof hidden.nextAction !== "string" ||
    typeof hidden.retrySafe !== "boolean" ||
    typeof hidden.requiresReplacementPr !== "boolean"
  ) {
    return null;
  }
  const counts = {
    unresolved: hidden.findingsUnresolved,
    resolved: hidden.findingsResolved,
    historical: hidden.findingsHistorical,
    indeterminate: hidden.findingsIndeterminate,
  };
  if (Object.values(counts).some((value) =>
    value !== "unknown" && (!Number.isSafeInteger(value) || value < 0)
  )) {
    return null;
  }
  let reviewThreads = null;
  if (isNewShape) {
    try {
      reviewThreads = normalizeV2ReviewThreadReport(hidden.reviewThreads);
    } catch {
      return null;
    }
    if (canonicalJson(reviewThreads) !== canonicalJson(hidden.reviewThreads)) return null;
  }
  const expected = [
    "## Codex GitHub Review Gate",
    "",
    `**${hidden.gateOutcome}** — ${hidden.reason}`,
    "",
    `Findings: ${formatV2FindingCounts(counts)}.`,
    ...(isNewShape
      ? [
          `Review threads: ${formatV2ReviewThreadCounts(reviewThreads)}.`,
          `Review-thread inventory: ${formatV2ReviewThreadStatus(reviewThreads.status)}.`,
          ...formatV2ReviewThreadDiagnostics(reviewThreads.diagnostics),
        ]
      : []),
    "",
    `Recovery: \`${hidden.recoveryCode}\``,
    `Next action: ${hidden.nextAction}`,
    "",
    `<!-- ${V2_STICKY_MARKER} -->`,
    `<!-- ${hiddenMatch[1]} -->`,
  ].join("\n");
  const completionExpected = buildV2DiagnosticStickyBody({
    prNumber: hidden.prNumber,
    headSha: hidden.headSha,
    reason: formatV2DiagnosticText(hidden.reason, "No reason was reported"),
    recoveryCode: hidden.recoveryCode,
    nextAction: formatV2DiagnosticText(
      hidden.nextAction,
      "Inspect the workflow run and retry safely.",
    ),
    hidden: hiddenMatch[1],
  });
  if (body === expected || body === completionExpected) return hidden;
  return null;
}

function reportOutputValues(report) {
  return {
    execution_health: report.executionHealth,
    gate_outcome: report.gateOutcome,
    recovery_code: report.recoveryCode,
    retry_safe: String(report.retrySafe),
  };
}

function redactV2GateCliText(value, environment) {
  let text = String(value ?? "");
  const tokens = new Set([
    String(environment?.GITHUB_TOKEN ?? "").trim(),
    String(environment?.INPUT_GITHUB_TOKEN ?? "").trim(),
    String(environment?.REVIEW_REQUEST_TOKEN ?? "").trim(),
    String(environment?.INPUT_REVIEW_REQUEST_TOKEN ?? "").trim(),
  ]);
  for (const token of tokens) {
    if (token) text = text.replaceAll(token, "[REDACTED]");
  }
  return text.replace(/\bBearer\s+\S+/giu, "Bearer [REDACTED]");
}

export function writeV2GateCliReport(report, environment, nextActionOverride = null) {
  const reason = redactV2GateCliText(
    oneLine(report.reason, "No reason was reported"),
    environment,
  ).slice(0, 1_000);
  console.error(`[codex-review-gate] ${JSON.stringify({
    execution_health: report.executionHealth,
    gate_outcome: report.gateOutcome,
    recovery_code: report.recoveryCode,
    retry_safe: report.retrySafe,
    findings: report.counts,
    review_threads: report.reviewThreads,
    reason,
    carrier_diagnostics: report.carrierDiagnostics,
  })}`);
  const prNumber = environment?.PR_NUMBER || environment?.INPUT_PR_NUMBER;
  const nextAction = redactV2GateCliText(
    oneLine(
      typeof nextActionOverride === "string"
        ? nextActionOverride
        : v2ReportNextAction(report, { prNumber }),
      "Inspect the workflow run and retry safely.",
    ),
    environment,
  ).slice(0, 1_000);
  console.error(`[codex-review-gate] Steps to unblock: ${nextAction}`);
}

const V2_PARSE_REASON_LABELS = Object.freeze({
  accepted: "recognized clean result",
  finding_signal: "finding content is present",
  conclusion_invalid: "clean conclusion does not match the closed grammar",
  reviewed_commit_marker_invalid: "reviewed-commit marker or reference is invalid",
  separator_invalid: "required section separator is missing",
  disclosure_invalid: "official disclosure footer is malformed or unsupported",
});
const V2_PARSE_STAGES = new Set([
  "complete",
  "finding-signal",
  "conclusion",
  "reviewed-commit",
  "section-separator",
  "disclosure",
]);
const V2_PARSE_PROFILES = new Set(["top-level-clean-issue-comment-v2"]);
const V2_DISCLOSURE_PROFILES = new Set(["official-codex-disclosure-v1"]);

function normalizeV2CarrierDiagnostics(values) {
  if (!Array.isArray(values)) return [];
  return values.slice(0, 8).flatMap((value) => {
    if (!isPlainRecord(value) || value.source !== "issue-comment") return [];
    const id = boundedV2DiagnosticId(value.id);
    const parsed = value.parseDiagnostics;
    if (!id || !isPlainRecord(parsed)) return [];
    const { profile, stage, reasonCode } = parsed;
    if (
      !V2_PARSE_PROFILES.has(profile) ||
      !V2_PARSE_STAGES.has(stage) ||
      !Object.hasOwn(V2_PARSE_REASON_LABELS, reasonCode)
    ) return [];
    const disclosureProfile = V2_DISCLOSURE_PROFILES.has(parsed.disclosureProfile)
      ? parsed.disclosureProfile
      : null;
    const commitRefLength = isSafeIntegerBetween(parsed.commitRefLength, 7, 40)
      ? parsed.commitRefLength
      : null;
    const nativeHead = FULL_SHA.test(String(value.resolvedHeadSha || value.headSha || ""))
      ? String(value.resolvedHeadSha || value.headSha).toLowerCase()
      : null;
    const currentHeadSha = FULL_SHA.test(String(value.currentHeadSha || ""))
      ? String(value.currentHeadSha).toLowerCase()
      : null;
    const requestSelection = isPlainRecord(value.requestSelection)
      ? {
          currentGenerationCount: isNonNegativeSafeInteger(value.requestSelection.currentGenerationCount) &&
              value.requestSelection.currentGenerationCount <= V2_HARD_LIMITS.maxObjects
            ? value.requestSelection.currentGenerationCount
            : null,
          selectedRequestId: boundedV2DiagnosticId(value.requestSelection.selectedRequestId),
          selected: value.requestSelection.selected === true,
      }
      : null;
    const completeSnapshotCount = isSafeIntegerBetween(value.completeSnapshotCount, 1, 2)
      ? value.completeSnapshotCount
      : null;
    const sourceUrl = safeV2IssueCommentUrl(value.htmlUrl, id);
    return [Object.freeze({
      source: "issue-comment",
      id,
      url: sourceUrl,
      revisionAt: isCanonicalUtcTimestamp(value.revisionAt) ? value.revisionAt : null,
      profile,
      stage,
      reasonCode,
      disclosureProfile,
      commitRefLength,
      resolvedHeadSha: nativeHead,
      currentHeadSha,
      headResolution: nativeHead
        ? "resolved"
        : value.resolutionError === true
          ? "failed"
          : "not_evaluated",
      headMatch: nativeHead && currentHeadSha
        ? (nativeHead === currentHeadSha ? "exact" : "different")
        : "not_evaluated",
      requestSelection,
      paginationComplete: value.paginationComplete === true,
      snapshotConsistent: value.snapshotConsistent === true,
      completeSnapshotCount,
    })];
  });
}

function safeV2IssueCommentUrl(raw, id) {
  if (typeof raw !== "string" || raw.length > 500) return null;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "github.com" ||
      url.username || url.password || url.search ||
      !/^\/[^/]+\/[^/]+\/pull\/[1-9][0-9]*$/u.test(url.pathname) ||
      url.hash !== `#issuecomment-${id}`
    ) return null;
    return url.href;
  } catch {
    return null;
  }
}

function isSafeIntegerBetween(value, minimum, maximum) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function boundedV2DiagnosticId(value) {
  const id = canonicalPositiveId(value);
  return id && id.length <= 20 ? id : null;
}

function formatV2CarrierDiagnostics(diagnostics) {
  return diagnostics.map((item) => {
    const carrier = item.url
      ? `[issue comment #${item.id}](${item.url})`
      : `issue comment #${item.id}`;
    const revision = item.revisionAt ? `, revision ${item.revisionAt}` : "";
    const ref = item.commitRefLength === null
      ? ""
      : `, commit-ref length ${item.commitRefLength}`;
    const disclosure = item.disclosureProfile
      ? `, disclosure ${item.disclosureProfile}`
      : "";
    const resolvedHead = item.resolvedHeadSha
      ? `, resolved SHA \`${item.resolvedHeadSha}\``
      : "";
    const currentHead = item.currentHeadSha
      ? `, current SHA \`${item.currentHeadSha}\``
      : "";
    const head = `; head resolution ${item.headResolution}${resolvedHead}${currentHead}, exact-head match ${item.headMatch}`;
    const request = item.requestSelection
      ? `; current request generation: ${item.requestSelection.currentGenerationCount ?? "unknown"}, ` +
        `selected request #${item.requestSelection.selectedRequestId || "unknown"} ` +
        `(${item.requestSelection.selected ? "selected" : "not selected"})`
      : "";
    const snapshot = `; pagination ${item.paginationComplete ? "complete" : "unknown"}, ` +
      `snapshot ${item.snapshotConsistent ? "self-consistent" : "unknown"}, ` +
      `complete snapshots evaluated ${item.completeSnapshotCount ?? "unknown"}`;
    // Snapshot evidence is descriptive only and never participates in gate selection.
    return `- Carrier diagnostic: ${carrier}${revision}; ${item.profile}/${item.stage}/${item.reasonCode} ` +
      `(${V2_PARSE_REASON_LABELS[item.reasonCode]}${ref}${disclosure})${head}${request}${snapshot}`;
  });
}

function recoveryInstruction(
  code,
  prNumber,
  retrySafe = false,
  requiresReplacementPr = false,
  headCleanRecoveryAction = null,
) {
  const target = Number.isSafeInteger(Number(prNumber)) && Number(prNumber) > 0
    ? ` for PR #${prNumber}`
    : "";
  if (
    headCleanRecoveryAction === "current-head" &&
    (code === "request_clean_generation" || code === "wait_provider")
  ) {
    return (
      `Wait for or obtain a trusted, unedited top-level Codex terminal clean bound uniquely to ` +
      `the exact current PR head${target}; reconcile afterward. If a base retarget was observed, ` +
      `the clean must be strictly newer than that retarget. Older request or reaction lineage ` +
      `alone does not require another generation or a replacement PR.`
    );
  }
  if (
    headCleanRecoveryAction === "request" &&
    (code === "request_clean_generation" || code === "wait_provider")
  ) {
    return (
      `Post one fresh eligible, unedited @codex review request${target}, then wait for a ` +
      `trusted unedited top-level Codex terminal clean that resolves uniquely to the exact ` +
      `current PR head; reconcile only after it arrives.`
    );
  }
  if (
    headCleanRecoveryAction === "wait" &&
    (code === "request_clean_generation" || code === "wait_provider")
  ) {
    return (
      `Wait for the latest eligible @codex review request${target} to finish; reconcile only ` +
      `after a trusted unedited top-level Codex terminal clean resolves uniquely to the exact ` +
      `current PR head.`
    );
  }
  if (code === "fix_findings") {
    if (requiresReplacementPr) {
      return (
        `Fix the unresolved Codex findings${target}, then do not request another generation on ` +
        `the original PR because the reported evidence warning proves an unclosable historical ` +
        `lineage. Open a replacement PR with the fixes, run exactly one canonical review ` +
        `generation there, and then reconcile.`
      );
    }
    if (headCleanRecoveryAction === "current-head") {
      return (
        `Fix the unresolved Codex findings first, then wait for or obtain a trusted, unedited ` +
        `top-level Codex terminal clean bound uniquely to the exact current PR head${target}; ` +
        `reconcile afterward. Older request lineage alone does not require a replacement PR.`
      );
    }
    return `Fix the unresolved Codex findings, request a new review generation, then reconcile${target}.`;
  }
  if (code === "repair_permissions") {
    if (requiresReplacementPr) {
      return (
        `Repair the canonical workflow permissions or installation${target}, then do not add ` +
        `another review boundary on the original PR because its preserved structured lineage ` +
        `requires a replacement PR. Open the replacement PR, run exactly one canonical review ` +
        `generation there, and then reconcile.`
      );
    }
    return `Repair the canonical workflow permissions or installation, then retry${target}.`;
  }
  if (code === "wait_provider" && requiresReplacementPr) {
    return (
      `Wait for the latest eligible @codex review request${target} to finish if running. If it ` +
      `yields a trusted, unedited top-level Codex terminal clean uniquely bound to the exact ` +
      `current PR head, reconcile directly. Otherwise resolve findings; only with no base epoch ` +
      `(base retarget or force-push boundary) during this request lineage, all findings resolved, ` +
      `and request history intact and unedited, post exactly one fresh eligible, unedited @codex ` +
      `review request${target}. Wait for a trusted, unedited top-level Codex terminal clean ` +
      `uniquely bound to the exact current PR head, then reconcile. A missing terminal clean alone ` +
      `does not require a replacement PR. A new request or wait does not clear findings or waive ` +
      `request-history validation; a base epoch or edited, deleted, or unclosable history ` +
      `confirmed on reconciliation may still require a replacement PR.`
    );
  }
  if (requiresReplacementPr) {
    return (
      `Do not add another review boundary on the original PR${target}: its observed historical ` +
      `lineage cannot be closed safely. Open a replacement PR, run exactly one canonical review ` +
      `generation there, obtain its request-bound clean, and then reconcile.`
    );
  }
  if (code === "none") return "No recovery action is required.";
  if (code === "wait_provider") {
    return `Wait for Codex to publish a terminal result, then dispatch reconcile${target}.`;
  }
  if (code === "reconcile") return `Dispatch reconcile${target} against the exact current head.`;
  if (code === "request_clean_generation") {
    return (
      `Follow the reported request lineage${target}. If the latest current canonical request only ` +
      `lacks request-bound clean, obtain its qualifying direct +1 and then reconcile. Otherwise, ` +
      `because the structured lineage is safe to extend, create exactly one canonical generation, ` +
      `wait for its request-bound clean, and then reconcile.`
    );
  }
  if (code === "retry_reconcile") return `Retry the identical reconcile invocation${target}.`;
  if (code === "wait_then_reconcile") {
    return `Wait for GitHub evidence to settle, then dispatch reconcile${target}.`;
  }
  if (code === "use_expanded_limits") {
    return `Rerun reconcile${target} with limits_profile=expanded.`;
  }
  if (code === "raise_protected_limit") {
    return `Review the evidence volume and raise the protected runtime limit before reconciling${target}.`;
  }
  if (code === "refresh_head") {
    return `Read the PR's current head and dispatch a new exact-head operation${target}.`;
  }
  if (code === "retry_begin") {
    if (retrySafe) {
      return `Retry the identical exact-head begin-review invocation${target}.`;
    }
    return `Wait for the exact same-run request marker to settle${target}; if it remains absent, rerun the original workflow run instead of dispatching a new generation.`;
  }
  if (code === "create_verifier_run") {
    return `Create a fresh verifier for the current test-merge commit${target}. Base retargets now start a verifier automatically; if this workflow version predates that trigger, convert a ready PR to draft and mark it ready again, or mark an existing draft ready, then reconcile again.`;
  }
  return `Move the PR to a supported v2 target shape before retrying${target}.`;
}

function formatV2FindingCounts(counts) {
  return [
    `${counts.unresolved} unresolved`,
    `${counts.resolved} resolved`,
    `${counts.historical} historical`,
    `${counts.indeterminate} indeterminate`,
  ].join(", ");
}

function formatV2ReviewThreadCounts(counts) {
  return `${counts.unresolved} unresolved, ${counts.resolved} resolved, ${counts.total} total`;
}

function formatV2ReviewThreadStatus(status) {
  if (status === "complete") return "complete";
  if (status === "incomplete") return "incomplete";
  return "not read";
}

function formatV2SummaryReason(report, reason, context = {}) {
  const reviewThreads = report.reviewThreads;
  if (
    context.diagnosticObservation ||
    report.executionHealth !== "healthy" ||
    !["failure", "pending"].includes(report.gateOutcome) ||
    reviewThreads.status !== "complete" ||
    reviewThreads.unresolved === 0
  ) {
    return [`- Reason: ${reason}`];
  }

  const blockers = [];
  const unresolvedFindings = report.counts.unresolved;
  if (Number.isSafeInteger(unresolvedFindings) && unresolvedFindings > 0) {
    blockers.push(
      `${unresolvedFindings} unresolved non-inline ${unresolvedFindings === 1 ? "finding" : "findings"}`,
    );
  }
  blockers.push(
    `${reviewThreads.unresolved} unresolved pull-request review ${reviewThreads.unresolved === 1 ? "thread" : "threads"}`,
  );
  const verb = blockers.length > 1 || reviewThreads.unresolved > 1 ? "remain" : "remains";
  return [
    `- Reason: ${blockers.join(" and ")} ${verb}.`,
    `- Evaluator reason: ${reason}`,
  ];
}

function formatV2UnresolvedReviewThreadSummary(reviewThreads) {
  if (reviewThreads.status !== "complete" || reviewThreads.unresolved === 0) return [];
  const details = reviewThreads.diagnostics.slice(0, 5);
  const omitted = Math.max(0, reviewThreads.unresolved - details.length);
  return [
    "",
    "### Unresolved review threads",
    "",
    `- Verified inventory: **${reviewThreads.unresolved} unresolved, ${reviewThreads.total} total** review threads.`,
    `- Thread details: showing **${details.length} of ${reviewThreads.unresolved}**; **${omitted} omitted** (display capped at five).`,
    ...formatV2ReviewThreadDiagnostics(details),
  ];
}

function v2ReportNextAction(report, context = {}) {
  if (context.diagnosticObservation === true) {
    return "This verifier observation is a diagnostic snapshot, not the current gating result; PR Checks and the verifier summary are authoritative.";
  }
  if (
    report.recoveryCode === "request_clean_generation" &&
    report.reason.includes("ambiguous same-second ordering with the latest base epoch")
  ) {
    const target = Number.isSafeInteger(Number(context.prNumber)) &&
      Number(context.prNumber) > 0
      ? ` on PR #${context.prNumber}`
      : "";
    return `Do not retry begin-review${target}; after the current verifier run settles, post exactly one fresh unedited ordinary @codex review after the latest base epoch, wait for a trusted unedited exact-head clean, then reconcile.`;
  }
  const target = Number.isSafeInteger(Number(context.prNumber)) &&
    Number(context.prNumber) > 0
    ? ` on PR #${context.prNumber}`
    : "";
  const securityOnlyBlocker = !context.verifierRunId && (
    context.securityReviewBlocker?.codeReviewPassed === true ||
    /^Codex Security Review evidence is invalid or incomplete:/u.test(report.reason)
  );
  const securityAlsoBlocking = !context.verifierRunId && !securityOnlyBlocker && (
    context.securityReviewBlocker?.codeReviewPassed === false ||
    report.reason.includes("; Codex Security Review blocker:")
  );
  const securityEdited = context.securityReviewBlocker?.hasEditedArtifact === true ||
    /Edited Codex Security Review/u.test(report.reason);
  const securityUnrecoverable = context.securityReviewBlocker?.hasUnrecoverableArtifact === true ||
    securityEdited ||
    report.requiresReplacementPr === true ||
    /invalid Bot\/App provenance/u.test(report.reason);
  const reviewThreads = report.reviewThreads;
  let primaryAction;
  if (context.verifierRunId) {
    primaryAction = `Wait for verifier run ${context.verifierRunId} attempt ` +
      `${context.verifierRunAttempt} to complete, then require its exact ` +
      `${V2_REQUIRED_CHECK_NAME} result to be healthy/success before merge.`;
  } else if (securityOnlyBlocker) {
    primaryAction = securityUnrecoverable
      ? `Codex Security Review is blocking${target} (Code Review is evaluated separately; ${securityEdited ? "an official Security Review comment was edited and its prior body history is unobservable" : "a Codex Security Review artifact has unrecoverable provenance or ordering history"}). Inspect the flagged Codex Security Review history${target}; because this Security Review blocker cannot be cleared in place, open a replacement PR with clean unedited reviews, then reconcile.`
      : `Codex Security Review is blocking${target} (Code Review is evaluated separately; Security Review is optional when absent, but invalid or non-clean Security Review artifacts still block until superseded). Inspect the flagged Codex Security Review comment or review${target}, resolve any security findings, and obtain a fresh unedited clean Codex Security Review receipt for the exact current head (for example via @codex security review or a new commit), then reconcile.`;
  } else {
    primaryAction = recoveryInstruction(
      report.recoveryCode,
      context.prNumber,
      report.retrySafe,
      report.requiresReplacementPr,
      context.headCleanRecoveryAction,
    );
    if (securityAlsoBlocking) {
      primaryAction = `${primaryAction} Also address the separate Codex Security Review blocker${target}: ${securityUnrecoverable ? "an edited or invalid-provenance Security Review artifact cannot be cleared in place and requires a replacement PR" : "inspect the flagged Security Review comment or review, resolve any security findings, and obtain a fresh unedited clean Security Review receipt for the exact current head"} before reconciling.`;
    }
  }

  if (reviewThreads.status === "complete" && reviewThreads.unresolved > 0) {
    const target = Number.isSafeInteger(Number(context.prNumber)) &&
      Number(context.prNumber) > 0
      ? ` on PR #${context.prNumber}`
      : "";
    const followUp = report.recoveryCode === "wait_then_reconcile" &&
      /^GitHub reports [0-9]+ unresolved pull-request review thread/u.test(report.reason)
      ? `dispatch reconcile against the exact current head${target}`
      : primaryAction;
    return (
      `First resolve all ${reviewThreads.unresolved} unresolved pull-request review ` +
      `thread(s)${target}; then ${followUp}`
    );
  }

  if (reviewThreads.status === "incomplete") {
    return `${primaryAction} Thread inventory is incomplete and counts remain unknown. Resolve the reported read, permission, or limit condition, then rerun the safe exact-head reconcile to reacquire a complete stable inventory; rely on thread counts only after the runtime obtains two stable snapshots.`;
  }
  return primaryAction;
}

function normalizeV2ReviewThreadReport(value) {
  let counts = {
    unresolved: value?.unresolved ?? "unknown",
    resolved: value?.resolved ?? "unknown",
    total: value?.total ?? "unknown",
  };
  const status = value?.status ?? (
    Object.values(counts).every((count) => Number.isSafeInteger(count))
      ? "complete"
      : "not_read"
  );
  if (!new Set(["not_read", "complete", "incomplete"]).has(status)) {
    throw new Error("review-thread status must be not_read, complete, or incomplete");
  }
  if (status === "incomplete") {
    counts = { unresolved: "unknown", resolved: "unknown", total: "unknown" };
  }
  for (const [name, count] of Object.entries(counts)) {
    if (count !== "unknown" && (!Number.isSafeInteger(count) || count < 0)) {
      throw new Error(`review-thread ${name} count must be a non-negative safe integer or unknown`);
    }
  }
  if (
    counts.unresolved !== "unknown" &&
    counts.resolved !== "unknown" &&
    counts.total !== "unknown" &&
    counts.unresolved + counts.resolved !== counts.total
  ) {
    throw new Error("review-thread unresolved and resolved counts must equal the total");
  }
  if (
    status === "complete" &&
    !Object.values(counts).every((count) => Number.isSafeInteger(count))
  ) {
    throw new Error("complete review-thread inventory requires all verified counts");
  }
  if (
    status === "not_read" &&
    Object.values(counts).some((count) => count !== "unknown")
  ) {
    throw new Error("not-read review-thread inventory cannot claim verified counts");
  }
  return Object.freeze({
    ...counts,
    status,
    diagnostics: Object.freeze(normalizeV2ReviewThreadDiagnostics(value?.diagnostics)),
  });
}

function normalizeV2ReviewThreadDiagnostics(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 5).flatMap((thread) => {
    if (!isPlainRecord(thread) || typeof thread.isOutdated !== "boolean") return [];
    const path = typeof thread.path === "string"
      ? oneLine(thread.path, "unknown path").slice(0, 300)
      : "";
    return [{
      path,
      isOutdated: thread.isOutdated,
      url: normalizeV2ReviewThreadCommentUrl(thread.url),
    }];
  });
}

function formatV2ReviewThreadDiagnostics(diagnostics) {
  return (diagnostics ?? []).map((thread) => {
    const safePath = oneLine(thread.path, "unknown path")
      .slice(0, 300);
    const location = `${inlineV2CodeSpan(safePath)}${thread.isOutdated ? " (outdated)" : ""}`;
    return `  - ${location}${thread.url ? ` ([first comment](<${thread.url}>))` : ""}`;
  });
}

function inlineV2CodeSpan(value) {
  const longestBacktickRun = Math.max(
    0,
    ...[...value.matchAll(/`+/gu)].map(([run]) => run.length),
  );
  const delimiter = "`".repeat(longestBacktickRun + 1);
  return `${delimiter} ${value} ${delimiter}`;
}

function canonicalJson(value) {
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

function canonicalPositiveId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string" && POSITIVE_DECIMAL.test(value)) return value;
  return null;
}

function isCanonicalUtcTimestamp(value) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,3}))?Z$/u.exec(value);
  if (!match) return false;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return false;
  return new Date(time).toISOString() === `${match[1]}.${(match[2] ?? "").padEnd(3, "0")}Z`;
}

function oneLine(value, fallback) {
  const normalized = String(value ?? "").replace(/[\r\n]+/gu, " ").trim();
  return normalized || fallback;
}

function formatV2DiagnosticText(value, fallback, maxLength = 1_000) {
  const source = oneLine(value, fallback);
  const replacements = new Map([
    ["&", "&amp;"],
    ["<", "&lt;"],
    [">", "&gt;"],
    ["@", "&#64;"],
    ["\\", "\\\\"],
    ["`", "\\`"],
    ["*", "\\*"],
    ["_", "\\_"],
    ["[", "\\["],
    ["]", "\\]"],
    ["(", "\\("],
    [")", "\\)"],
    ["#", "\\#"],
    ["!", "\\!"],
    ["|", "\\|"],
    ["~", "\\~"],
  ]);
  let output = "";
  for (const character of source) {
    const encoded = replacements.get(character) || character;
    if (output.length + encoded.length > maxLength - 1) {
      return `${output}…`;
    }
    output += encoded;
  }
  return output;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sleepMilliseconds(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isPlainRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateV2StabilityTiming(intervalMs, windowMs) {
  if (
    !Number.isSafeInteger(intervalMs) ||
    intervalMs <= 0 ||
    !Number.isSafeInteger(windowMs) ||
    windowMs < intervalMs
  ) {
    throw new TypeError("snapshot stability timing must be positive bounded integers");
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const OFFICIAL_CODEX_APP_SLUG = "chatgpt-codex-connector";
const EXACT_CODEX_LOGINS = new Set([OFFICIAL_CODEX_BOT_LOGIN]);
const GITHUB_ACTIONS_BOT_LOGIN = "github-actions[bot]";
const V2_RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

class V2RuntimeFailure extends Error {
  constructor(message, {
    executionHealth = "unhealthy",
    recoveryCode = null,
    gateOutcome = null,
    counts = null,
    httpStatus = null,
    responseReceived = false,
    responsePhase = "none",
    retrySafe = undefined,
    requiresReplacementPr = false,
    reviewThreadsStatus = null,
  } = {}) {
    super(message);
    this.name = "V2RuntimeFailure";
    this.executionHealth = executionHealth;
    this.recoveryCode = recoveryCode;
    this.gateOutcome = gateOutcome;
    this.counts = counts;
    this.httpStatus = httpStatus;
    this.responseReceived = responseReceived;
    this.responsePhase = responsePhase;
    this.retrySafe = retrySafe;
    this.requiresReplacementPr = requiresReplacementPr === true;
    this.reviewThreadsStatus = reviewThreadsStatus;
  }
}

class V2ResponseSizeFailure extends V2RuntimeFailure {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "V2ResponseSizeFailure";
  }
}

function transientV2SafeReadFailure(message, {
  httpStatus = null,
  responseReceived = false,
  responsePhase = "transport",
} = {}) {
  return new V2RuntimeFailure(message, {
    recoveryCode: "retry_reconcile",
    retrySafe: true,
    httpStatus,
    responseReceived,
    responsePhase,
  });
}

function v2HttpFailure(method, path, response, data = null) {
  const detail = typeof data?.message === "string"
    ? `: ${oneLine(data.message, "GitHub API error").slice(0, 1_000)}`
    : "";
  const options = response.status === 401 || response.status === 403
    ? {
        recoveryCode: "repair_permissions",
        httpStatus: response.status,
        responseReceived: true,
        responsePhase: "http",
      }
    : {
        httpStatus: response.status,
        responseReceived: true,
        responsePhase: "http",
      };
  return new V2RuntimeFailure(
    `GitHub ${method} ${path} returned HTTP ${response.status}${detail}`,
    options,
  );
}

class V2SnapshotDeadlineFailure extends V2RuntimeFailure {
  constructor(label) {
    super(`The GitHub snapshot stability deadline expired while loading ${label}`, {
      recoveryCode: "wait_then_reconcile",
    });
    this.name = "V2SnapshotDeadlineFailure";
    this.stabilityDeadlineExceeded = true;
  }
}

class V2StaleFailure extends V2RuntimeFailure {
  constructor(message) {
    super(message, {
      executionHealth: "healthy",
      gateOutcome: "not_applicable",
      recoveryCode: "refresh_head",
    });
    this.name = "V2StaleFailure";
  }
}

class V2HeadChangedFailure extends V2StaleFailure {
  constructor(message) {
    super(message);
    this.name = "V2HeadChangedFailure";
  }
}

class V2SnapshotBudget {
  constructor(config, {
    deadlineMs = null,
    now = monotonicMilliseconds,
  } = {}) {
    this.profile = config.limitsProfile;
    this.maxPages = config.limits.maxPages;
    this.maxObjects = config.limits.maxObjects;
    this.maxAttempts = config.limits.maxAttempts;
    this.maxSnapshotBytes = config.limits.maxSnapshotBytes;
    this.requestTimeoutMs = config.limits.requestTimeoutMs;
    this.objects = 0;
    this.pages = 0;
    this.attempts = 0;
    this.responseBytes = 0;
    this.deadlineMs = deadlineMs;
    this.now = now;
  }

  remainingMilliseconds() {
    if (this.deadlineMs === null) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.deadlineMs - this.now());
  }

  assertWithinDeadline(label) {
    if (this.remainingMilliseconds() <= 0) {
      throw new V2SnapshotDeadlineFailure(label);
    }
  }

  requestTimeoutMilliseconds(label) {
    this.assertWithinDeadline(label);
    return Math.max(
      1,
      Math.ceil(Math.min(this.requestTimeoutMs, this.remainingMilliseconds())),
    );
  }

  consumeAttempt(label) {
    this.assertWithinDeadline(label);
    this.attempts += 1;
    if (this.attempts > this.maxAttempts) {
      throw this.limitFailure(
        `GitHub API attempt limit exceeded while loading ${label}: ` +
          `${this.attempts} > ${this.maxAttempts}`,
      );
    }
  }

  consumeObjects(count, label) {
    this.assertWithinDeadline(label);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new V2RuntimeFailure(`Invalid object count while loading ${label}`);
    }
    this.objects += count;
    if (this.objects > this.maxObjects) {
      throw this.limitFailure(
        `Evidence object soft limit exceeded while loading ${label}: ` +
          `${this.objects} > ${this.maxObjects}`,
      );
    }
  }

  consumePage(label) {
    this.assertWithinDeadline(label);
    this.pages += 1;
    if (this.pages > this.maxPages) {
      throw this.limitFailure(
        `Aggregate GitHub pagination limit exceeded while loading ${label}: ` +
          `${this.pages} > ${this.maxPages}`,
        { expandedCanHelp: this.maxPages < V2_LIMITS_PROFILES.expanded.maxPages },
      );
    }
  }

  consumeResponseBytes(count, label) {
    this.assertWithinDeadline(label);
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_RESPONSE_BYTES) {
      throw new V2RuntimeFailure(`GitHub response byte limit exceeded while loading ${label}`);
    }
    this.responseBytes += count;
    if (this.responseBytes > this.maxSnapshotBytes) {
      throw this.limitFailure(
        `Aggregate GitHub snapshot response byte limit exceeded: ` +
          `${this.responseBytes} > ${this.maxSnapshotBytes}`,
      );
    }
  }

  limitFailure(message, { expandedCanHelp = true } = {}) {
    return new V2RuntimeFailure(message, {
      recoveryCode:
        this.profile === "default" && expandedCanHelp
          ? "use_expanded_limits"
          : "raise_protected_limit",
    });
  }
}

class V2GitHubClient {
  constructor(config, fetchImpl) {
    if (typeof fetchImpl !== "function") {
      throw new V2RuntimeFailure("A fetch implementation is required");
    }
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  async request(method, path, body = undefined, { budget = null, safeRead = false } = {}) {
    const url = path.startsWith("http") ? path : `${this.config.apiUrl}${path}`;
    const attempts = safeRead ? 3 : 1;
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      budget?.consumeAttempt(path);
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error("GitHub API request timed out")),
        budget?.requestTimeoutMilliseconds(path) ?? V2_HARD_LIMITS.requestTimeoutMs,
      );
      let response;
      let raw;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${this.config.token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        raw = await readBoundedResponseText(response, MAX_RESPONSE_BYTES, path);
      } catch (error) {
        clearTimeout(timeout);
        if (budget && budget.remainingMilliseconds() <= 0) {
          throw new V2SnapshotDeadlineFailure(path);
        }
        if (
          response &&
          !response.ok &&
          (!safeRead || !V2_RETRYABLE_STATUS.has(response.status))
        ) {
          throw v2HttpFailure(method, path, response);
        }
        if (error instanceof V2ResponseSizeFailure) {
          error.httpStatus = response?.status ?? null;
          error.responseReceived = Boolean(response);
          error.responsePhase = response ? "body" : "transport";
          throw error;
        }
        const phase = response ? "response failed" : "failed";
        lastError = transientV2SafeReadFailure(
          `GitHub ${method} ${path} ${phase}: ${oneLine(
            error?.message || String(error),
            "unknown response failure",
          ).slice(0, 1_000)}`,
          {
            httpStatus: response?.status ?? null,
            responseReceived: Boolean(response),
            responsePhase: response ? "body" : "transport",
          },
        );
        if (safeRead && attempt < attempts) {
          await sleepV2RetryDelay(250 * attempt, budget, path);
          continue;
        }
        throw safeRead
          ? lastError
          : new V2RuntimeFailure(lastError.message, {
              httpStatus: lastError.httpStatus,
              responseReceived: lastError.responseReceived,
              responsePhase: lastError.responsePhase,
            });
      } finally {
        clearTimeout(timeout);
      }
      budget?.consumeResponseBytes(Buffer.byteLength(raw), path);
      let data = null;
      if (raw !== "") {
        try {
          data = JSON.parse(raw);
        } catch {
          if (
            !response.ok &&
            (!safeRead || !V2_RETRYABLE_STATUS.has(response.status))
          ) {
            throw v2HttpFailure(method, path, response);
          }
          lastError = transientV2SafeReadFailure(
            `GitHub ${method} ${path} returned non-JSON data`,
            {
              httpStatus: response.status,
              responseReceived: true,
              responsePhase: "decode",
            },
          );
          if (safeRead && attempt < attempts) {
            await sleepV2RetryDelay(250 * attempt, budget, path);
            continue;
          }
          throw safeRead
            ? lastError
            : new V2RuntimeFailure(lastError.message, {
                httpStatus: lastError.httpStatus,
                responseReceived: true,
                responsePhase: lastError.responsePhase,
              });
        }
      }
      if (response.ok) {
        return { data, headers: response.headers, status: response.status };
      }

      lastError = v2HttpFailure(method, path, response, data);
      if (
        safeRead &&
        attempt < attempts &&
        V2_RETRYABLE_STATUS.has(response.status)
      ) {
        await sleepV2RetryDelay(
          retryDelay(response.headers.get("retry-after"), attempt),
          budget,
          path,
        );
        continue;
      }
      if (safeRead && V2_RETRYABLE_STATUS.has(response.status)) {
        throw transientV2SafeReadFailure(lastError.message, {
          httpStatus: response.status,
          responseReceived: true,
          responsePhase: "http",
        });
      }
      throw lastError;
    }
    throw lastError || new V2RuntimeFailure(`GitHub ${method} ${path} failed`);
  }

  async paginate(path, {
    budget,
    label,
    identity = (item) => canonicalPositiveId(item?.id),
    validate = null,
    expectedCount = null,
    observe = null,
    poison = null,
  }) {
    const items = [];
    const seen = new Set();
    for (let page = 1; ; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const { data, headers } = await this.request(
        "GET",
        `${path}${separator}per_page=100&page=${page}`,
        undefined,
        { budget, safeRead: true },
      );
      budget.consumePage(label);
      if (!Array.isArray(data)) {
        throw new V2RuntimeFailure(`${label} endpoint did not return an array`);
      }
      if (data.length > 100) {
        throw new V2RuntimeFailure(`${label} endpoint exceeded per_page=100`);
      }
      for (const [index, item] of data.entries()) {
        validate?.(item, `${label} item ${items.length + index + 1}`);
        const id = identity(item);
        if (!id) {
          throw new V2RuntimeFailure(`${label} contains an item without a canonical identity`);
        }
        observe?.(item, id);
        if (seen.has(id)) {
          const message =
            `${label} contains duplicate identity ${id} across paginated evidence`;
          if (typeof poison === "function") throw poison(message);
          throw new V2RuntimeFailure(message, { recoveryCode: "wait_then_reconcile" });
        }
        seen.add(id);
      }
      budget.consumeObjects(data.length, label);
      items.push(...data);
      const { hasNext } = inspectV2PaginationLink(headers.get("link"), label);
      if (hasNext && data.length === 0) {
        throw new V2RuntimeFailure(`${label} returned an empty page with a next Link`);
      }
      const countProvesTerminal =
        isNonNegativeSafeInteger(expectedCount) && items.length === expectedCount;
      const needsAnotherPage = hasNext || (data.length === 100 && !countProvesTerminal);
      if (!needsAnotherPage) return items;
    }
  }
}

export async function runV2GateCli({
  environment = process.env,
  fetchImpl = globalThis.fetch,
  sleep = sleepMilliseconds,
  now = monotonicMilliseconds,
  stabilityIntervalMs = V2_STABILITY_INTERVAL_MS,
  stabilityWindowMs = null,
} = {}) {
  let config;
  let client;
  const context = {
    prNumber: null,
    headSha: "",
    expectedHeadSha: "",
    testMergeSha: "",
    repositoryId: "",
    issueComments: [],
    triggerKind: "",
    headValidated: false,
    completionSnapshotValidated: false,
    diagnosticObservation: false,
  };
  const withNextAction = (result) => ({
    ...result,
    nextAction: v2ReportNextAction(result.report, context),
  });
  try {
    config = readV2Config(environment);
    Object.assign(config, validateV2Trigger(config));
    context.prNumber = config.prNumber;
    context.triggerKind = config.triggerKind;
    context.repository = config.repository;
    context.runId = config.runId;
    context.runUrl = config.runUrl;
    context.serverUrl = config.serverUrl;
    context.summaryPath = config.summaryPath;
    context.githubActions = environment.GITHUB_ACTIONS === "true";
    client = new V2GitHubClient(config, fetchImpl);
    if (config.triggerKind === "verifier") {
      return withNextAction(await runV2Verifier(client, config, context, {
        sleep,
        now,
        stabilityIntervalMs,
        stabilityWindowMs: stabilityWindowMs ?? config.limits.reconcileBudgetMs,
      }));
    }
    return withNextAction(await runV2ControllerAction(client, config, context, {
      sleep,
      now,
      pollIntervalMs: stabilityIntervalMs,
      pollWindowMs: stabilityWindowMs ?? config.limits.reconcileBudgetMs,
    }));
  } catch (error) {
    const counts = normalizeV2FailureCounts(error?.counts);
    const stale = error instanceof V2StaleFailure;
    const completionSnapshot = config?.operation === "report-completion";
    const safeBeginRetry =
      config?.triggerKind === "controller" &&
      config?.operation === "begin-review" &&
      error?.recoveryCode === "retry_reconcile" &&
      error?.retrySafe === true;
    let report = buildV2GateReport({
      executionHealth: stale ? "healthy" : error?.executionHealth || "unhealthy",
      gateOutcome: stale
        ? "not_applicable"
        : error?.gateOutcome ?? (context.headValidated ? "pending" : "unknown"),
      reason: redactV2GateCliText(error?.message || String(error), environment),
      recoveryCode: stale
        ? "refresh_head"
        : safeBeginRetry
          ? "retry_begin"
          : error?.recoveryCode ?? (config ? "wait_then_reconcile" : "unsupported_target"),
      retrySafe: error?.retrySafe,
      requiresReplacementPr: error?.requiresReplacementPr === true,
      findingsUnresolved: completionSnapshot ? "unknown" : counts.unresolved,
      findingsResolved: completionSnapshot ? "unknown" : counts.resolved,
      findingsHistorical: completionSnapshot ? "unknown" : counts.historical,
      findingsIndeterminate: completionSnapshot ? "unknown" : counts.indeterminate,
      reviewThreads: completionSnapshot
        ? { status: "not_read" }
        : error?.reviewThreadsStatus === "incomplete"
        ? { status: "incomplete" }
        : null,
    });
    try {
      report = await finalizeV2Report(client, config || {
        outputPath: environment.GITHUB_OUTPUT || "",
        summaryPath: environment.GITHUB_STEP_SUMMARY || "",
      }, context, report, {
        diagnostic:
          config?.triggerKind === "controller" &&
          config?.triggerSource !== "auto" &&
          context.headValidated &&
          !completionSnapshot &&
          !stale,
      });
    } catch (reportError) {
      const preserveFindingFailure =
        error?.gateOutcome === "failure" &&
        error?.recoveryCode === "fix_findings" &&
        Object.values(counts).every((value) =>
          Number.isSafeInteger(value) && value >= 0
        );
      report = buildV2GateReport({
        executionHealth: "unhealthy",
        gateOutcome: preserveFindingFailure ? "failure" : "unknown",
        reason: redactV2GateCliText(
          `Failed to persist the v2 gate report: ${reportError.message}`,
          environment,
        ),
        recoveryCode: preserveFindingFailure ? error.recoveryCode : "repair_permissions",
        requiresReplacementPr: error?.requiresReplacementPr === true,
        findingsUnresolved: counts.unresolved,
        findingsResolved: counts.resolved,
        findingsHistorical: counts.historical,
        findingsIndeterminate: counts.indeterminate,
        reviewThreads: error?.reviewThreadsStatus === "incomplete"
          ? { status: "incomplete" }
          : null,
      });
      try {
        persistV2ReportFiles(config || {
          outputPath: environment.GITHUB_OUTPUT || "",
          summaryPath: environment.GITHUB_STEP_SUMMARY || "",
        }, report, context, { allowSummaryAfterOutputFailure: true });
      } catch {
        // The direct CLI reporter emits the final structured diagnostic.
      }
    }
    return {
      report,
      exitCode: exitCodeForV2Report(report, config?.triggerKind),
      nextAction: v2ReportNextAction(report, context),
    };
  }
}

async function runV2Verifier(client, config, context, {
  sleep,
  now,
  stabilityIntervalMs,
  stabilityWindowMs,
}) {
  const [repository, initialPr] = await Promise.all([
    loadV2Repository(client, config, null),
    loadV2PullRequest(client, config, null),
  ]);
  initializeV2Scope(config, context, repository, initialPr);
  const unsupported = classifyUnsupportedV2Target(repository, initialPr, config);
  if (unsupported) {
    const report = buildV2GateReport({
      executionHealth: "unhealthy",
      gateOutcome: "not_applicable",
      reason: unsupported,
      recoveryCode: "unsupported_target",
    });
    await finalizeV2Report(client, config, context, report);
    return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
  }
  assertV2VerifierLaunchScope(config, initialPr);
  context.headValidated = true;
  const verifierRun = await loadExactV2VerifierRun(
    client,
    config,
    initialPr,
    config.runId,
    new V2SnapshotBudget(config),
  );
  if (
    !isCanonicalUtcTimestamp(verifierRun.created_at) ||
    verifierRun.repository?.id !== repository.id ||
    verifierRun.repository?.full_name !== config.repository ||
    verifierRun.head_repository?.id !== repository.id ||
    verifierRun.head_repository?.full_name !== config.repository ||
    verifierRun.head_branch !== initialPr.head.ref
  ) {
    throw new V2RuntimeFailure(
      `Verifier workflow run ${config.runId} has no trustworthy creation boundary`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  config.verifierRunCreatedAt = verifierRun.created_at;
  config.verifierRunCreatedMs = Date.parse(verifierRun.created_at);
  return runV2Reconcile(client, config, context, {
    sleep,
    now,
    stabilityIntervalMs,
    stabilityWindowMs,
  });
}

async function runV2ControllerAction(client, config, context, {
  sleep,
  now,
  pollIntervalMs,
  pollWindowMs,
}) {
  const [repository, initialPr] = await Promise.all([
    loadV2Repository(client, config, null),
    loadV2PullRequest(client, config, null),
  ]);
  initializeV2Scope(config, context, repository, initialPr, {
    expectedHeadSha: config.expectedHeadSha || String(initialPr?.head?.sha || "").toLowerCase(),
  });
  if (
    config.triggerSource === "provider" &&
    isV2OfficialPullRequestReviewSummary(config.event?.comment)
  ) {
    const report = buildV2GateReport({
      executionHealth: "healthy",
      gateOutcome: "not_applicable",
      reason: "Official Codex pull-request review summary is diagnostic-only",
      recoveryCode: "none",
    });
    await finalizeV2Report(client, config, context, report);
    return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
  }
  if (
    (config.triggerSource === "provider" || config.triggerSource === "auto") &&
    !isOpenV2PullRequest(initialPr)
  ) {
    const report = staleV2Report(
      "The controller event arrived after the pull request stopped being open",
    );
    await finalizeV2Report(client, config, context, report);
    return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
  }
  const unsupported = classifyUnsupportedV2Target(repository, initialPr, config);
  if (unsupported) {
    const report = buildV2GateReport({
      executionHealth: "unhealthy",
      gateOutcome: "not_applicable",
      reason: unsupported,
      recoveryCode: "unsupported_target",
    });
    await finalizeV2Report(client, config, context, report);
    return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
  }
  if (initialPr.head.sha.toLowerCase() !== config.expectedHeadSha) {
    throw new V2RuntimeFailure(
      `Expected head ${config.expectedHeadSha} no longer matches current head ` +
        `${initialPr.head.sha.toLowerCase()}`,
      { gateOutcome: "not_applicable", recoveryCode: "refresh_head" },
    );
  }
  context.headValidated = true;
  if (config.triggerSource === "completion") {
    return runV2CompletionReport(client, config, context, repository, initialPr);
  }
  if (config.triggerSource === "auto") {
    await exactRefetchV2AutoVerifierRun(client, config, repository, initialPr);
  }
  if (config.triggerSource === "provider") {
    await exactRefetchV2ControllerProviderEvent(client, config);
    if (providerEventIsStale(config.event, config.expectedHeadSha, {
      owner: config.owner,
      repo: config.repo,
    })) {
      const report = staleV2Report("The provider event is bound to an older pull-request head");
      await finalizeV2Report(client, config, context, report);
      return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
    }
  }
  if (config.operation === "begin-review") {
    const reviewRequest = await ensureV2ControllerReviewRequest(
      client,
      config,
      context,
      initialPr,
      { now },
    );
    if (
      config.requestReview &&
      !canonicalPositiveId(reviewRequest.commentId) &&
      !(reviewRequest.kind === "native-completed" &&
        canonicalPositiveId(reviewRequest.summaryId))
    ) {
      throw new V2RuntimeFailure(
        "The adopted or created review request has no canonical comment identity",
      );
    }
    if (config.triggerSource === "auto" && reviewRequest.kind !== "native-completed") {
      const adoptedRequest = new Set([
        "adopted",
        "duplicates",
        "adopted-after-unknown",
        "duplicates-after-unknown",
      ]).has(reviewRequest.kind);
      const report = buildV2GateReport({
        executionHealth: "healthy",
        gateOutcome: "pending",
        reason: adoptedRequest
          ? `Existing Codex review request ${reviewRequest.commentId} was adopted; no new request was posted. Reconcile the exact current head to use any published clean or surface missing/terminal evidence.`
          : `Automatic Codex review request ${reviewRequest.commentId} is ${reviewRequest.kind}; wait for the provider result before reconciling`,
        recoveryCode: adoptedRequest ? "reconcile" : "wait_provider",
        retrySafe: false,
      });
      await finalizeV2Report(client, config, context, report);
      return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
    }
  }
  const refresh = await rerunCurrentV2Verifier(client, config, context, initialPr, {
    sleep,
    now,
    pollIntervalMs,
    pollWindowMs,
  });
  context.verifierRunId = refresh.runId;
  context.verifierRunAttempt = refresh.runAttempt;
  context.verifierRunUrl = refresh.runUrl;
  context.verifierObservedAt = new Date().toISOString();
  context.diagnosticObservation = true;
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason:
      `Verifier run ${refresh.runId} attempt ${refresh.runAttempt} ${refresh.runUrl} ` +
      `was observed at ${context.verifierObservedAt}; its unique ${V2_REQUIRED_CHECK_NAME} ` +
      "CheckRun is queued or in progress",
    recoveryCode: "wait_provider",
    retrySafe: false,
    findingsUnresolved: "unknown",
    findingsResolved: "unknown",
    findingsHistorical: "unknown",
    findingsIndeterminate: "unknown",
  });
  await finalizeV2Report(client, config, context, report, { diagnostic: true });
  return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
}

async function runV2CompletionReport(client, config, context, repository, initialPr) {
  const budget = new V2SnapshotBudget(config);
  assertV2ControllerRerunScopeSnapshot(initialPr, config);
  const workflow = await loadV2CompletionWorkflow(client, config, budget);
  let snapshot = await loadV2CompletionSnapshot(
    client,
    config,
    repository,
    initialPr,
    workflow,
    budget,
  );
  await assertV2CompletionTestMergeParents(client, config, initialPr, budget);

  context.verifierRunId = snapshot.run.id;
  context.verifierRunAttempt = snapshot.run.run_attempt;
  context.verifierRunUrl = snapshot.run.html_url;
  context.verifierCheckRunId = snapshot.check?.id ?? null;
  context.verifierObservedAt = snapshot.completedAt;
  context.diagnosticObservation = true;
  context.completionSnapshotValidated = true;

  const report = buildV2CompletionReport(snapshot, context);
  await finalizeV2Report(client, config, context, report, {
    diagnostic: true,
    beforeDiagnosticWrite: async () => {
      const finalBudget = new V2SnapshotBudget(config);
      const [finalRepository, finalPr] = await Promise.all([
        loadV2Repository(client, config, finalBudget),
        loadV2PullRequest(client, config, finalBudget),
      ]);
      assertV2ControllerRerunScopeSnapshot(finalPr, config);
      if (
        finalRepository.id !== repository.id ||
        finalRepository.full_name !== repository.full_name
      ) {
        throw new V2StaleFailure(
          "Repository identity changed before completion diagnostics were written",
        );
      }
      const finalSnapshot = await loadV2CompletionSnapshot(
        client,
        config,
        finalRepository,
        finalPr,
        workflow,
        finalBudget,
      );
      if (
        canonicalV2CompletionSnapshotFingerprint(finalSnapshot) !==
        canonicalV2CompletionSnapshotFingerprint(snapshot)
      ) {
        throw new V2StaleFailure(
          "The current verifier completion snapshot changed before diagnostics were written",
        );
      }
      snapshot = finalSnapshot;
      return true;
    },
  });
  return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
}

async function loadV2CompletionWorkflow(client, config, budget) {
  const { data } = await client.request(
    "GET",
    `${config.repoPath}/actions/workflows/${V2_VERIFIER_WORKFLOW_PATH}`,
    undefined,
    { budget, safeRead: true },
  );
  budget.consumeObjects(1, "canonical completion verifier workflow");
  const eventRun = config.event.workflow_run;
  if (
    !isPlainRecord(data) ||
    !canonicalPositiveId(data.id) ||
    data.name !== V2_VERIFIER_WORKFLOW_NAME ||
    data.path !== `.github/workflows/${V2_VERIFIER_WORKFLOW_PATH}` ||
    String(data.id) !== String(eventRun.workflow_id)
  ) {
    throw new V2StaleFailure(
      "The completed workflow_run is not bound to the canonical verifier workflow",
    );
  }
  return data;
}

async function loadV2CompletionSnapshot(
  client,
  config,
  repository,
  pullRequest,
  workflow,
  budget,
) {
  const eventRun = config.event.workflow_run;
  assertV2ControllerRerunScopeSnapshot(pullRequest, config);
  const title = parseCanonicalV2VerifierDisplayTitle(eventRun.display_title);
  if (
    !title ||
    title.prNumber !== config.prNumber ||
    title.testMergeSha !== config.testMergeSha ||
    !isPlainRecord(workflow) ||
    String(workflow.id) !== String(eventRun.workflow_id)
  ) {
    throw new V2StaleFailure(
      "The completion event no longer names this exact PR and test-merge snapshot",
    );
  }

  const [currentResponse, attemptResponse] = await Promise.all([
    client.request(
      "GET",
      `${config.repoPath}/actions/runs/${eventRun.id}`,
      undefined,
      { budget, safeRead: true },
    ),
    client.request(
      "GET",
      `${config.repoPath}/actions/runs/${eventRun.id}/attempts/${eventRun.run_attempt}`,
      undefined,
      { budget, safeRead: true },
    ),
  ]);
  const currentRun = currentResponse.data;
  const attempt = attemptResponse.data;
  budget.consumeObjects(2, "current completion verifier run and exact attempt");
  requireV2VerifierRunShape(currentRun, "current completion verifier run");
  requireV2VerifierRunShape(attempt, "exact completion verifier attempt");
  if (
    !v2CompletionVerifierRunMatchesScope(currentRun, config, repository, pullRequest) ||
    !v2CompletionVerifierRunMatchesScope(attempt, config, repository, pullRequest) ||
    String(currentRun.id) !== String(eventRun.id) ||
    String(attempt.id) !== String(eventRun.id) ||
    String(currentRun.workflow_id) !== String(eventRun.workflow_id) ||
    String(attempt.workflow_id) !== String(eventRun.workflow_id) ||
    currentRun.run_number !== eventRun.run_number ||
    attempt.run_number !== eventRun.run_number ||
    currentRun.run_attempt !== eventRun.run_attempt ||
    attempt.run_attempt !== eventRun.run_attempt ||
    currentRun.status !== "completed" ||
    attempt.status !== "completed" ||
    currentRun.conclusion !== eventRun.conclusion ||
    attempt.conclusion !== eventRun.conclusion ||
    currentRun.path !== eventRun.path ||
    attempt.path !== eventRun.path ||
    currentRun.display_title !== eventRun.display_title ||
    attempt.display_title !== eventRun.display_title
  ) {
    throw new V2StaleFailure(
      "The completed workflow_run is stale or no longer the exact current verifier attempt",
    );
  }

  const inventory = await listCurrentV2VerifierRuns(client, config, budget);
  const currentCandidates = inventory
    .filter((run) =>
      v2CompletionVerifierRunMatchesScope(run, config, repository, pullRequest)
    )
    .sort((left, right) =>
      right.run_number - left.run_number || right.id - left.id
    );
  if (
    currentCandidates.length > 1 &&
    currentCandidates[0].run_number === currentCandidates[1].run_number
  ) {
    throw new V2RuntimeFailure(
      "Current completion verifier run ordering is ambiguous",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  const latest = currentCandidates[0];
  if (
    !latest ||
    String(latest.id) !== String(eventRun.id) ||
    latest.run_attempt !== eventRun.run_attempt ||
    latest.status !== "completed" ||
    latest.conclusion !== eventRun.conclusion
  ) {
    throw new V2StaleFailure(
      "A newer or pending canonical verifier superseded this completion event",
    );
  }

  const expectedRunUrl =
    `${config.serverUrl}/${config.owner}/${config.repo}/actions/runs/${eventRun.id}`;
  if (currentRun.html_url !== expectedRunUrl) {
    throw new V2StaleFailure(
      "The completion verifier run URL does not match its canonical repository identity",
    );
  }

  let job = null;
  let check = null;
  let checkReadIssue = "";
  try {
    job = await loadUniqueV2VerifierJob(
      client,
      config,
      attempt,
      attempt.run_attempt,
      budget,
    );
    if (job) {
      check = await loadV2VerifierCheckRun(client, config, job, budget);
      const checkId = canonicalPositiveId(check.id);
      const urlCheckId = /\/check-runs\/([1-9][0-9]*)$/u.exec(job.check_run_url)?.[1];
      if (!checkId || checkId !== urlCheckId) {
        throw new V2StaleFailure(
          "The required verifier job CheckRun identity changed during readback",
        );
      }
    } else {
      checkReadIssue = `No ${V2_REQUIRED_CHECK_NAME} job was found in this verifier attempt`;
    }
  } catch (error) {
    if (
      error instanceof V2RuntimeFailure &&
      error.gateOutcome === "pending" &&
      error.message.includes("canonical jobs")
    ) {
      checkReadIssue = error.message;
      job = null;
      check = null;
    } else {
      throw error;
    }
  }

  const eventTimestamp = [
    eventRun.updated_at,
    attempt.updated_at,
    currentRun.updated_at,
    check?.completed_at,
  ].find(isCanonicalUtcTimestamp);
  if (!eventTimestamp) {
    throw new V2RuntimeFailure(
      "The completed verifier run has no canonical completion timestamp",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  return {
    run: currentRun,
    attempt,
    job,
    check,
    checkReadIssue,
    completedAt: eventTimestamp,
    workflowId: String(workflow.id),
  };
}

function v2CompletionVerifierRunMatchesScope(run, config, repository, pullRequest) {
  if (
    !isPlainRecord(run) ||
    run.event !== "pull_request" ||
    !isCanonicalV2VerifierWorkflowPath(run.path) ||
    run.display_title !== expectedV2VerifierDisplayTitle(config, pullRequest) ||
    String(run.head_sha || "").toLowerCase() !== config.expectedHeadSha ||
    String(run.workflow_id || "") !== String(config.event.workflow_run.workflow_id) ||
    run.repository?.id !== repository.id ||
    run.repository?.full_name !== repository.full_name ||
    run.head_repository?.id !== pullRequest.head.repo.id ||
    run.head_repository?.full_name !== pullRequest.head.repo.full_name ||
    run.head_branch !== pullRequest.head.ref ||
    !Array.isArray(run.pull_requests) ||
    run.pull_requests.length > 1
  ) {
    return false;
  }
  const title = parseCanonicalV2VerifierDisplayTitle(run.display_title);
  if (
    !title ||
    title.prNumber !== config.prNumber ||
    title.testMergeSha !== config.testMergeSha
  ) {
    return false;
  }
  if (run.pull_requests.length === 0) return true;
  const association = run.pull_requests[0];
  return (
    Number(association?.number) === config.prNumber &&
    String(association?.head?.sha || "").toLowerCase() === config.expectedHeadSha &&
    String(association?.base?.sha || "").toLowerCase() === config.snapshotScope.baseSha &&
    association?.base?.ref === config.snapshotScope.baseRef &&
    matchesV2VerifierAssociationRepository(
      association?.head?.repo,
      config,
      repository,
    ) &&
    association?.head?.repo?.id === pullRequest.head.repo.id &&
    matchesV2VerifierAssociationRepository(
      association?.base?.repo,
      config,
      repository,
    ) &&
    association?.base?.repo?.id === pullRequest.base.repo.id
  );
}

async function assertV2CompletionTestMergeParents(client, config, pullRequest, budget) {
  const mergeSha = String(pullRequest.merge_commit_sha || "").toLowerCase();
  const { data } = await client.request(
    "GET",
    `${config.repoPath}/commits/${mergeSha}`,
    undefined,
    { budget, safeRead: true },
  );
  budget.consumeObjects(1, "exact pull-request test-merge commit");
  const parents = Array.isArray(data?.parents)
    ? data.parents.map((parent) => String(parent?.sha || "").toLowerCase())
    : [];
  const uniqueParents = new Set(parents);
  if (
    !isPlainRecord(data) ||
    String(data.sha || "").toLowerCase() !== mergeSha ||
    parents.length !== 2 ||
    uniqueParents.size !== 2 ||
    !uniqueParents.has(config.expectedHeadSha) ||
    !uniqueParents.has(config.snapshotScope.baseSha)
  ) {
    throw new V2StaleFailure(
      "The test-merge commit does not prove the current PR head and base scope",
    );
  }
}

function canonicalV2CompletionSnapshotFingerprint(snapshot) {
  return canonicalJson({
    run: {
      id: snapshot.run.id,
      workflowId: snapshot.run.workflow_id,
      runNumber: snapshot.run.run_number,
      runAttempt: snapshot.run.run_attempt,
      status: snapshot.run.status,
      conclusion: snapshot.run.conclusion ?? null,
      path: snapshot.run.path,
      displayTitle: snapshot.run.display_title,
      headSha: snapshot.run.head_sha,
      htmlUrl: snapshot.run.html_url,
      updatedAt: snapshot.run.updated_at ?? null,
    },
    attempt: {
      runAttempt: snapshot.attempt.run_attempt,
      status: snapshot.attempt.status,
      conclusion: snapshot.attempt.conclusion ?? null,
      updatedAt: snapshot.attempt.updated_at ?? null,
    },
    job: snapshot.job
      ? {
          id: snapshot.job.id,
          runId: snapshot.job.run_id,
          runAttempt: snapshot.job.run_attempt,
          name: snapshot.job.name,
          headSha: snapshot.job.head_sha,
          status: snapshot.job.status,
          conclusion: snapshot.job.conclusion ?? null,
          checkRunUrl: snapshot.job.check_run_url,
        }
      : null,
    check: snapshot.check
      ? {
          id: snapshot.check.id,
          name: snapshot.check.name,
          headSha: snapshot.check.head_sha,
          status: snapshot.check.status,
          conclusion: snapshot.check.conclusion ?? null,
          completedAt: snapshot.check.completed_at ?? null,
          appId: snapshot.check.app?.id ?? null,
          appSlug: snapshot.check.app?.slug ?? null,
        }
      : null,
    checkReadIssue: snapshot.checkReadIssue,
    completedAt: snapshot.completedAt,
  });
}

function buildV2CompletionReport(snapshot, context) {
  const passed = snapshot.run.status === "completed" &&
    snapshot.run.conclusion === "success" &&
    snapshot.attempt.status === "completed" &&
    snapshot.attempt.conclusion === "success" &&
    snapshot.job?.status === "completed" &&
    snapshot.job?.conclusion === "success" &&
    snapshot.check?.status === "completed" &&
    snapshot.check?.conclusion === "success";
  const checkDescription = snapshot.check
    ? `required check ${V2_REQUIRED_CHECK_NAME} status ${snapshot.check.status}, conclusion ${snapshot.check.conclusion ?? "unknown"}`
    : snapshot.checkReadIssue || `required check ${V2_REQUIRED_CHECK_NAME} was not observed`;
  const exactUrl = String(context.verifierRunUrl || snapshot.run.html_url);
  const reason =
    `Diagnostic-only completion snapshot; not the current gating result. Verifier run ` +
    `${snapshot.run.id} attempt ${snapshot.run.run_attempt} ${exactUrl} completed at ` +
    `${snapshot.completedAt}; run conclusion ${snapshot.run.conclusion ?? "unknown"}; ` +
    `${checkDescription}. PR Checks and verifier summary are authoritative.`;
  return buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: passed
      ? "success"
      : snapshot.check?.status === "completed" ||
          snapshot.run.conclusion !== "success"
        ? "failure"
        : "pending",
    reason,
    recoveryCode: passed ? "none" : "wait_then_reconcile",
    retrySafe: false,
    findingsUnresolved: "unknown",
    findingsResolved: "unknown",
    findingsHistorical: "unknown",
    findingsIndeterminate: "unknown",
    reviewThreads: { status: "not_read" },
  });
}

function initializeV2Scope(
  config,
  context,
  repository,
  pullRequest,
  { expectedHeadSha = config.expectedHeadSha } = {},
) {
  context.repositoryId = String(repository.id);
  config.repositoryId = context.repositoryId;
  config.expectedHeadSha = expectedHeadSha;
  context.headSha = expectedHeadSha;
  context.expectedHeadSha = expectedHeadSha;
  context.testMergeSha = String(pullRequest?.merge_commit_sha || "").toLowerCase();
  config.testMergeSha = context.testMergeSha;
  config.snapshotScope = Object.freeze({
    repositoryId: repository.id,
    repositoryFullName: repository.full_name,
    defaultBranch: repository.default_branch,
    headRef: pullRequest.head.ref,
    headRepositoryId: pullRequest.head.repo.id,
    headRepositoryFullName: pullRequest.head.repo.full_name,
    baseSha: pullRequest.base.sha.toLowerCase(),
    baseRef: pullRequest.base.ref,
    baseRepositoryId: pullRequest.base.repo.id,
    baseRepositoryFullName: pullRequest.base.repo.full_name,
    nativeStack: captureV2NativeStackScope(pullRequest),
    testMergeSha: context.testMergeSha,
  });
}

function captureV2NativeStackScope(pullRequest) {
  if (!Object.hasOwn(pullRequest || {}, "stack") || pullRequest.stack == null) return null;
  const stack = pullRequest.stack;
  if (!isPlainRecord(stack) || !isPlainRecord(stack.base)) {
    return Object.freeze({ present: true, valid: false });
  }
  const baseRef = stack.base.ref;
  const baseSha = String(stack.base.sha || "").toLowerCase();
  const valid = Number.isSafeInteger(stack.number) && stack.number > 0 &&
    Number.isSafeInteger(stack.size) && stack.size > 0 &&
    Number.isSafeInteger(stack.position) && stack.position > 0 &&
    stack.position <= stack.size &&
    typeof baseRef === "string" && baseRef.trim() !== "" && FULL_SHA.test(baseSha);
  return Object.freeze(valid
    ? {
        present: true,
        valid: true,
        number: stack.number,
        size: stack.size,
        position: stack.position,
        baseRef,
        baseSha,
      }
    : { present: true, valid: false });
}

function sameV2NativeStackScope(left, right) {
  return left === null
    ? right === null
    : right !== null &&
      left.present === right.present &&
      left.valid === right.valid &&
      left.number === right.number &&
      left.position === right.position &&
      left.baseRef === right.baseRef &&
      left.baseSha === right.baseSha;
}

function assertV2NativeStackSnapshotScope(pullRequest, config) {
  const expected = config.snapshotScope?.nativeStack;
  const current = captureV2NativeStackScope(pullRequest);
  if (!sameV2NativeStackScope(current, expected)) {
    throw new V2RuntimeFailure(
      "Native pull-request stack membership or trunk scope changed",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
}

function assertV2VerifierLaunchScope(config, pullRequest) {
  const eventPr = config.event?.pull_request;
  const currentMergeSha = String(pullRequest?.merge_commit_sha || "").toLowerCase();
  const githubSha = String(config.environment.GITHUB_SHA || "").toLowerCase();
  const expectedMergeRef = `refs/pull/${config.prNumber}/merge`;
  const mismatches = [
    ["current_test_merge_sha", FULL_SHA.test(currentMergeSha)],
    ["runtime_github_sha", FULL_SHA.test(githubSha)],
    ["runtime_merge_sha", githubSha === currentMergeSha],
    ["runtime_merge_ref", config.environment.GITHUB_REF === expectedMergeRef],
    [
      "current_head_sha",
      String(pullRequest.head.sha || "").toLowerCase() === config.expectedHeadSha,
    ],
    [
      "event_head_sha",
      String(eventPr?.head?.sha || "").toLowerCase() === config.expectedHeadSha,
    ],
    [
      "event_base_sha",
      String(eventPr?.base?.sha || "").toLowerCase() ===
        String(pullRequest.base.sha || "").toLowerCase(),
    ],
    ["event_base_ref", eventPr?.base?.ref === pullRequest.base.ref],
    ["event_head_ref", eventPr?.head?.ref === pullRequest.head.ref],
    ["event_base_repository", eventPr?.base?.repo?.full_name === config.repository],
    ["event_head_repository", eventPr?.head?.repo?.full_name === config.repository],
  ]
    .filter(([, matches]) => !matches)
    .map(([field]) => field);
  if (mismatches.length > 0) {
    throw new V2StaleFailure(
      "The pull_request verifier is not bound to the exact current PR head, base, and " +
        `test-merge commit: ${mismatches.join(", ")}`,
    );
  }
}

async function finalizeV2Report(client, config, context, report, {
  diagnostic = false,
  beforeDiagnosticWrite = null,
} = {}) {
  persistV2ReportFiles(config || {
    outputPath: "",
    summaryPath: "",
  }, report, context);
  if (
    diagnostic &&
    client &&
    config &&
    Number.isSafeInteger(context.prNumber) &&
    FULL_SHA.test(context.headSha)
  ) {
    await writeV2StickyBestEffort(client, config, context, report, {
      allowUpdate: config.operation === "report-completion" &&
        context.completionSnapshotValidated === true,
      beforeWrite: beforeDiagnosticWrite,
    });
  }
  return report;
}

function exitCodeForV2Report(report, triggerKind) {
  if (triggerKind === "verifier") {
    return report.executionHealth === "healthy" && report.gateOutcome === "success" ? 0 : 1;
  }
  return report.executionHealth === "healthy" ? 0 : 1;
}

async function exactRefetchV2ControllerProviderEvent(client, config) {
  const eventComment = config.event?.comment;
  if (isV2OfficialPullRequestReviewSummary(eventComment)) return;
  const commentId = canonicalPositiveId(eventComment?.id);
  if (!commentId) {
    throw new V2RuntimeFailure("The admitted provider comment has no canonical id", {
      gateOutcome: "not_applicable",
      recoveryCode: "unsupported_target",
    });
  }
  requireV2IssueCommentShape(eventComment, "admitted provider comment");
  const budget = new V2SnapshotBudget(config);
  const { data: refetched } = await client.request(
    "GET",
    `${config.repoPath}/issues/comments/${commentId}`,
    undefined,
    { budget, safeRead: true },
  );
  requireV2IssueCommentShape(refetched, "refetched provider comment");
  if (
    String(refetched.id) !== commentId ||
    !hasExactProviderIdentity(refetched) ||
    canonicalJson(fingerprintIssueComment(refetched)) !==
      canonicalJson(fingerprintIssueComment(eventComment))
  ) {
    throw new V2StaleFailure(
      "The admitted provider comment changed or lost exact Codex identity before controller readback",
    );
  }
}

async function rerunCurrentV2Verifier(client, config, context, pullRequest, {
  sleep,
  now,
  pollIntervalMs,
  pollWindowMs,
}) {
  validateV2StabilityTiming(pollIntervalMs, pollWindowMs);
  if (!FULL_SHA.test(context.testMergeSha)) {
    throw missingV2VerifierRunFailure(
      "The current pull request has no full test-merge commit SHA",
    );
  }
  const deadlineMs = now() + pollWindowMs;
  const budget = new V2SnapshotBudget(config, { deadlineMs, now });
  const currentPr = await loadV2PullRequest(client, config, budget);
  assertV2ExpectedSnapshotScope(currentPr, config);
  assertV2BeginReviewScopeSnapshot(currentPr, config, pullRequest);
  const inventory = await listCurrentV2VerifierRuns(client, config, budget);
  const current = selectCurrentV2VerifierRun(inventory, config, currentPr);
  if (!current) {
    throw missingV2VerifierRunFailure(
      `No canonical pull_request verifier run exists for feature head ${config.expectedHeadSha}`,
    );
  }
  const active = inventory.filter((run) =>
    run.id !== current.id && isActiveV2ActionsStatus(run.status)
  );
  if (active.length > 0 || isActiveV2ActionsStatus(current.status)) {
    throw new V2RuntimeFailure(
      "A canonical verifier attempt is already queued or running; wait for it to settle, then reconcile again",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  if (current.status !== "completed") {
    throw new V2RuntimeFailure(
      `Verifier run ${current.id} has unsupported baseline status ${current.status}`,
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  const inventoryFingerprint = canonicalV2VerifierInventoryFingerprint(inventory);
  const confirmedInventory = await listCurrentV2VerifierRuns(
    client,
    config,
    budget,
  );
  if (
    canonicalV2VerifierInventoryFingerprint(confirmedInventory) !==
    inventoryFingerprint
  ) {
    throw new V2RuntimeFailure(
      "Canonical verifier workflow-run inventory changed between pre-rerun snapshots",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  const prePostPr = await loadV2PullRequest(client, config, budget);
  assertV2ControllerRerunScopeSnapshot(prePostPr, config);
  const prePostInventory = await listCurrentV2VerifierRuns(client, config, budget);
  if (
    canonicalV2VerifierInventoryFingerprint(prePostInventory) !==
    inventoryFingerprint
  ) {
    throw new V2RuntimeFailure(
      "Canonical verifier workflow-run inventory changed immediately before rerun POST",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  const prePostCurrent = selectCurrentV2VerifierRun(prePostInventory, config, prePostPr);
  if (
    !prePostCurrent ||
    prePostCurrent.id !== current.id ||
    prePostCurrent.run_attempt !== current.run_attempt ||
    prePostCurrent.status !== "completed"
  ) {
    throw new V2RuntimeFailure(
      "The canonical verifier baseline changed immediately before rerun POST",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  const baselineAttempt = current.run_attempt;
  let rerunError = null;
  try {
    const response = await client.request(
      "POST",
      `${config.repoPath}/actions/runs/${current.id}/rerun`,
      undefined,
      { budget, safeRead: false },
    );
    if (response.status !== 201) {
      throw new V2RuntimeFailure(
        `Verifier rerun returned unexpected HTTP ${response.status}`,
        { responseReceived: true, httpStatus: response.status, responsePhase: "ack" },
      );
    }
  } catch (error) {
    if (error?.httpStatus === 401 || error?.httpStatus === 403) throw error;
    if (
      Number.isInteger(error?.httpStatus) &&
      error.httpStatus >= 400 &&
      error.httpStatus < 500 &&
      error.httpStatus !== 408 &&
      error.httpStatus !== 429
    ) {
      throw new V2RuntimeFailure(
        `GitHub definitely rejected verifier rerun ${current.id}: ${error.message}`,
        {
          gateOutcome: "pending",
          recoveryCode: "wait_then_reconcile",
          retrySafe: false,
          httpStatus: error.httpStatus,
          responseReceived: error.responseReceived,
          responsePhase: error.responsePhase,
        },
      );
    }
    rerunError = error;
  }

  try {
    for (;;) {
      if (now() >= deadlineMs) break;
      const observed = await loadExactV2VerifierRun(
        client,
        config,
        currentPr,
        current.id,
        budget,
      );
      if (observed.run_attempt > baselineAttempt + 1) {
        throw new V2RuntimeFailure(
          `Verifier run ${current.id} advanced from attempt ${baselineAttempt} to ` +
            `${observed.run_attempt}; the controller cannot attribute the competing rerun`,
          { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
        );
      }
      if (observed.run_attempt === baselineAttempt + 1) {
        if (observed.status === "completed") {
          throw new V2RuntimeFailure(
            `Verifier attempt ${observed.run_attempt} completed before the controller observed ` +
              "its canonical CheckRun queued or in progress",
            { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
          );
        }
        if (!isActiveV2ActionsStatus(observed.status) || observed.conclusion !== null) {
          throw new V2RuntimeFailure(
            `Verifier attempt ${observed.run_attempt} became inconsistent before the controller ` +
              "observed its canonical CheckRun queued or in progress",
            { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
          );
        }
        const job = await loadUniqueV2VerifierJob(
          client,
          config,
          observed,
          baselineAttempt + 1,
          budget,
        );
        if (job) {
          const checkRun = await loadV2VerifierCheckRun(client, config, job, budget);
          if (
            (job.status === "queued" || job.status === "in_progress") &&
            (checkRun.status === "queued" || checkRun.status === "in_progress")
          ) {
            if (
              canonicalV2VerifierRunLineageFingerprint(observed) !==
              canonicalV2VerifierRunLineageFingerprint(prePostCurrent)
            ) {
              throw new V2RuntimeFailure(
                "The exact verifier A+1 readback changed immutable run identity",
                { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
              );
            }
            const postObservationPr = await loadV2PullRequest(client, config, budget);
            assertV2ControllerRerunScopeSnapshot(postObservationPr, config);
            const postObservationInventory = await listCurrentV2VerifierRuns(
              client,
              config,
              budget,
            );
            const corroboratedRun = assertV2PostRerunInventory({
              baselineInventory: prePostInventory,
              observedInventory: postObservationInventory,
              config,
              pullRequest: postObservationPr,
              runId: current.id,
              runAttempt: baselineAttempt + 1,
              exactObservedRun: observed,
            });
            return {
              runId: String(corroboratedRun.id),
              runAttempt: corroboratedRun.run_attempt,
              runUrl: corroboratedRun.html_url,
              jobId: String(job.id),
              checkRunId: String(checkRun.id),
            };
          }
          if (job.status === "completed" || checkRun.status === "completed") {
            throw new V2RuntimeFailure(
              `Verifier attempt ${observed.run_attempt} completed before the controller observed ` +
                "its canonical CheckRun queued or in progress",
              { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
            );
          }
        }
      } else if (observed.run_attempt < baselineAttempt) {
        throw new V2RuntimeFailure(
          `Verifier run ${current.id} regressed below baseline attempt ${baselineAttempt}`,
          { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
        );
      }
      const remainingMs = deadlineMs - now();
      if (remainingMs <= 0) break;
      await sleep(Math.min(pollIntervalMs, remainingMs));
    }
    const suffix = rerunError
      ? `; the rerun POST result was ambiguous: ${rerunError.message}`
      : "";
    throw new V2RuntimeFailure(
      `Verifier rerun ${current.id} attempt ${baselineAttempt + 1} did not become ` +
        `uniquely observable before the controller deadline${suffix}`,
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  } catch (error) {
    throw failClosedAfterV2VerifierRerunSubmission(error, current.id);
  }
}

function assertV2ControllerRerunScopeSnapshot(pullRequest, config) {
  assertV2ExpectedSnapshotScope(pullRequest, config);
  const expected = config.snapshotScope;
  if (
    !isPlainRecord(expected) ||
    pullRequest.head?.ref !== expected.headRef ||
    pullRequest.head?.repo?.id !== expected.headRepositoryId ||
    pullRequest.head?.repo?.full_name !== expected.headRepositoryFullName ||
    String(pullRequest.base?.sha || "").toLowerCase() !== expected.baseSha ||
    pullRequest.base?.ref !== expected.baseRef ||
    pullRequest.base?.repo?.id !== expected.baseRepositoryId ||
    pullRequest.base?.repo?.full_name !== expected.baseRepositoryFullName ||
    String(pullRequest.merge_commit_sha || "").toLowerCase() !== expected.testMergeSha
  ) {
    throw new V2StaleFailure(
      "Pull-request head, base, or test-merge scope changed during verifier rerun",
    );
  }
}

function assertV2PostRerunInventory({
  baselineInventory,
  observedInventory,
  config,
  pullRequest,
  runId,
  runAttempt,
  exactObservedRun,
}) {
  if (
    canonicalV2VerifierInventoryLineageFingerprint(observedInventory, runId) !==
    canonicalV2VerifierInventoryLineageFingerprint(baselineInventory, runId)
  ) {
    throw new V2RuntimeFailure(
      "Canonical verifier workflow-run inventory changed after observing the new attempt",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  const current = selectCurrentV2VerifierRun(observedInventory, config, pullRequest);
  const competingActive = observedInventory.filter((run) =>
    run.id !== runId && isActiveV2ActionsStatus(run.status)
  );
  if (
    !current ||
    current.id !== runId ||
    current.run_attempt !== runAttempt ||
    !isActiveV2ActionsStatus(current.status) ||
    current.conclusion !== null ||
    canonicalV2VerifierRunLineageFingerprint(current) !==
      canonicalV2VerifierRunLineageFingerprint(exactObservedRun) ||
    competingActive.length > 0
  ) {
    throw new V2RuntimeFailure(
      "The canonical verifier run changed after observing the new attempt",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  return current;
}

function failClosedAfterV2VerifierRerunSubmission(error, runId) {
  if (
    error instanceof V2RuntimeFailure &&
    error.gateOutcome === "pending" &&
    error.recoveryCode === "wait_then_reconcile" &&
    error.retrySafe === false
  ) {
    return error;
  }
  return new V2RuntimeFailure(
    `Verifier rerun ${runId} may have been submitted, but its exact readback failed: ` +
      `${error?.message || String(error)}`,
    {
      gateOutcome: "pending",
      recoveryCode: "wait_then_reconcile",
      retrySafe: false,
      httpStatus: error?.httpStatus ?? null,
      responseReceived: error?.responseReceived ?? false,
      responsePhase: error?.responsePhase ?? "none",
    },
  );
}

async function listCurrentV2VerifierRuns(client, config, budget) {
  const workflow = encodeURIComponent(V2_VERIFIER_WORKFLOW_PATH);
  const runs = [];
  const seen = new Set();
  let queryCount = 0;
  let frozenTotalCount = null;
  for (let page = 1; ; page += 1) {
    const path =
      `${config.repoPath}/actions/workflows/${workflow}/runs` +
      `?event=pull_request&head_sha=${encodeURIComponent(config.expectedHeadSha)}` +
      `&per_page=100&page=${page}`;
    const { data, headers } = await client.request(
      "GET",
      path,
      undefined,
      { budget, safeRead: true },
    );
    budget.consumePage(`canonical verifier workflow runs for ${config.expectedHeadSha}`);
    if (
      !isPlainRecord(data) ||
      !isNonNegativeSafeInteger(data.total_count) ||
      !Array.isArray(data.workflow_runs) ||
      data.workflow_runs.length > 100
    ) {
      throw new V2RuntimeFailure("Verifier workflow-run inventory has an invalid shape");
    }
    if (frozenTotalCount === null) {
      frozenTotalCount = data.total_count;
    } else if (data.total_count !== frozenTotalCount) {
      throw new V2RuntimeFailure(
        `Verifier workflow-run inventory total_count changed across pages ` +
          `(${frozenTotalCount} != ${data.total_count})`,
        { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
      );
    }
    queryCount += data.workflow_runs.length;
    for (const [index, run] of data.workflow_runs.entries()) {
      requireV2VerifierRunShape(run, `verifier workflow run ${runs.length + index + 1}`);
      const id = String(run.id);
      if (seen.has(id)) {
        throw new V2RuntimeFailure(
          `Canonical verifier workflow runs contain duplicate identity ${id} ` +
            "across paginated evidence",
          { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
        );
      }
      seen.add(id);
      runs.push(run);
    }
    budget.consumeObjects(data.workflow_runs.length, "canonical verifier workflow runs");
    const { hasNext } = inspectV2PaginationLink(
      headers.get("link"),
      "canonical verifier workflow runs",
    );
    if (!hasNext) {
      if (queryCount !== frozenTotalCount) {
        throw new V2RuntimeFailure(
          `Verifier workflow-run inventory count changed (${queryCount} != ${frozenTotalCount})`,
          { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
        );
      }
      break;
    }
  }
  return runs;
}

function canonicalV2VerifierInventoryFingerprint(runs) {
  return canonicalJson(
    [...runs]
      .sort((left, right) => left.id - right.id)
      .map((run) => ({
        id: run.id,
        runNumber: run.run_number,
        runAttempt: run.run_attempt,
        event: run.event,
        path: run.path,
        displayTitle: run.display_title,
        headSha: String(run.head_sha).toLowerCase(),
        status: run.status,
        conclusion: run.conclusion ?? null,
        htmlUrl: run.html_url,
        pullRequests: run.pull_requests
          .map((pullRequest) => ({
            number: Number(pullRequest?.number),
            headSha: String(pullRequest?.head?.sha || "").toLowerCase(),
            baseSha: String(pullRequest?.base?.sha || "").toLowerCase(),
          }))
          .sort((left, right) =>
            left.number - right.number ||
            left.headSha.localeCompare(right.headSha) ||
            left.baseSha.localeCompare(right.baseSha)
          ),
      })),
  );
}

function canonicalV2VerifierInventoryLineageFingerprint(runs, mutableRunId) {
  return canonicalJson(
    [...runs]
      .sort((left, right) => left.id - right.id)
      .map((run) => ({
        id: run.id,
        runNumber: run.run_number,
        event: run.event,
        path: run.path,
        displayTitle: run.display_title,
        headSha: String(run.head_sha).toLowerCase(),
        htmlUrl: run.html_url,
        ...(run.id === mutableRunId
          ? {}
          : {
              runAttempt: run.run_attempt,
              status: run.status,
              conclusion: run.conclusion ?? null,
            }),
        pullRequests: run.pull_requests
          .map((pullRequest) => ({
            number: Number(pullRequest?.number),
            headSha: String(pullRequest?.head?.sha || "").toLowerCase(),
            baseSha: String(pullRequest?.base?.sha || "").toLowerCase(),
          }))
          .sort((left, right) =>
            left.number - right.number ||
            left.headSha.localeCompare(right.headSha) ||
            left.baseSha.localeCompare(right.baseSha)
          ),
      })),
  );
}

function canonicalV2VerifierRunLineageFingerprint(run) {
  return canonicalJson({
    id: run.id,
    runNumber: run.run_number,
    event: run.event,
    path: run.path,
    displayTitle: run.display_title,
    headSha: String(run.head_sha).toLowerCase(),
    htmlUrl: run.html_url,
    pullRequests: run.pull_requests
      .map((pullRequest) => ({
        number: Number(pullRequest?.number),
        headSha: String(pullRequest?.head?.sha || "").toLowerCase(),
        baseSha: String(pullRequest?.base?.sha || "").toLowerCase(),
      }))
      .sort((left, right) =>
        left.number - right.number ||
        left.headSha.localeCompare(right.headSha) ||
        left.baseSha.localeCompare(right.baseSha)
      ),
  });
}

function selectCurrentV2VerifierRun(runs, config, pullRequest) {
  const candidates = runs
    .filter((run) => v2VerifierRunMatchesScope(run, config, pullRequest))
    .sort((left, right) =>
      right.run_number - left.run_number || right.id - left.id
    );
  if (candidates.length > 1) {
    const first = candidates[0];
    const second = candidates[1];
    if (first.run_number === second.run_number) {
      throw new V2RuntimeFailure(
        "Canonical verifier workflow-run ordering is ambiguous",
        { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
      );
    }
  }
  return candidates[0] || null;
}

function v2VerifierRunMatchesScope(run, config, pullRequest) {
  const matchingPrs = run.pull_requests.filter((value) =>
    Number(value?.number) === config.prNumber &&
    String(value?.head?.sha || "").toLowerCase() === config.expectedHeadSha &&
    String(value?.base?.sha || "").toLowerCase() ===
      String(pullRequest.base.sha || "").toLowerCase()
  );
  return run.event === "pull_request" &&
    isCanonicalV2VerifierWorkflowPath(run.path) &&
    run.display_title === expectedV2VerifierDisplayTitle(config, pullRequest) &&
    String(run.head_sha || "").toLowerCase() === config.expectedHeadSha &&
    run.pull_requests.length === 1 &&
    matchingPrs.length === 1;
}

function expectedV2VerifierDisplayTitle(config, pullRequest) {
  return `codex-review-gate-verifier/${config.prNumber}/${String(
    pullRequest.merge_commit_sha || "",
  ).toLowerCase()}`;
}

function parseCanonicalV2VerifierDisplayTitle(value) {
  if (typeof value !== "string") return null;
  const match = /^codex-review-gate-verifier\/([1-9][0-9]*)\/([0-9a-f]{40})$/u.exec(value);
  if (!match) return null;
  const prNumber = Number(match[1]);
  if (!Number.isSafeInteger(prNumber)) return null;
  return { prNumber, testMergeSha: match[2] };
}

function isCanonicalV2VerifierWorkflowPath(path) {
  const canonical = `.github/workflows/${V2_VERIFIER_WORKFLOW_PATH}`;
  return path === canonical || path.startsWith(`${canonical}@`);
}

function requireV2VerifierRunShape(run, label) {
  if (
    !isPlainRecord(run) ||
    !Number.isSafeInteger(run.id) ||
    run.id <= 0 ||
    !Number.isSafeInteger(run.run_number) ||
    run.run_number <= 0 ||
    !Number.isSafeInteger(run.run_attempt) ||
    run.run_attempt <= 0 ||
    typeof run.event !== "string" ||
    typeof run.path !== "string" ||
    typeof run.display_title !== "string" ||
    !FULL_SHA.test(String(run.head_sha || "").toLowerCase()) ||
    typeof run.status !== "string" ||
    typeof run.html_url !== "string" ||
    !Array.isArray(run.pull_requests)
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent shape`);
  }
}

async function loadExactV2VerifierRun(client, config, pullRequest, runId, budget) {
  const { data } = await client.request(
    "GET",
    `${config.repoPath}/actions/runs/${runId}`,
    undefined,
    { budget, safeRead: true },
  );
  requireV2VerifierRunShape(data, `verifier workflow run ${runId}`);
  if (
    String(data.id) !== String(runId) ||
    !v2VerifierRunMatchesScope(data, config, pullRequest)
  ) {
    throw new V2RuntimeFailure(`Verifier workflow run ${runId} changed identity during readback`);
  }
  return data;
}

async function exactRefetchV2AutoVerifierRun(client, config, repository, pullRequest) {
  const eventRun = config.event.workflow_run;
  const budget = new V2SnapshotBudget(config);
  const [{ data: workflow }, { data: firstAttempt }, { data: currentRun }] = await Promise.all([
    client.request(
      "GET",
      `${config.repoPath}/actions/workflows/${V2_VERIFIER_WORKFLOW_PATH}`,
      undefined,
      { budget, safeRead: true },
    ),
    client.request(
      "GET",
      `${config.repoPath}/actions/runs/${config.autoUpstreamRunId}/attempts/${eventRun.run_attempt}`,
      undefined,
      { budget, safeRead: true },
    ),
    client.request(
      "GET",
      `${config.repoPath}/actions/runs/${config.autoUpstreamRunId}`,
      undefined,
      { budget, safeRead: true },
    ),
  ]);
  budget.consumeObjects(3, "auto-request upstream workflow and verifier attempts");
  requireV2VerifierRunShape(
    firstAttempt,
    `auto-request verifier run ${config.autoUpstreamRunId} attempt ${eventRun.run_attempt}`,
  );
  requireV2VerifierRunShape(currentRun, `auto-request verifier run ${config.autoUpstreamRunId}`);
  if (
    !isPlainRecord(workflow) ||
    !canonicalPositiveId(workflow.id) ||
    workflow.name !== V2_VERIFIER_WORKFLOW_NAME ||
    workflow.path !== `.github/workflows/${V2_VERIFIER_WORKFLOW_PATH}` ||
    String(workflow.id) !== String(eventRun.workflow_id) ||
    repository.id !== config.snapshotScope.repositoryId ||
    repository.full_name !== config.snapshotScope.repositoryFullName ||
    !v2AutoVerifierRunMatchesSnapshotScope(firstAttempt, config) ||
    firstAttempt.run_attempt !== 1 ||
    firstAttempt.status !== "completed" ||
    firstAttempt.conclusion !== "failure" ||
    !v2AutoVerifierRunMatchesSnapshotScope(currentRun, config) ||
    !isEligibleV2AutoVerifierAttempt(currentRun, firstAttempt)
  ) {
    throw new V2StaleFailure(
      "The completed workflow_run or current verifier attempt is not eligible for the exact current PR head and base",
    );
  }
  await assertV2AutoVerifierStillCurrent(client, config, pullRequest, budget);
}

function v2AutoVerifierRunMatchesSnapshotScope(run, config) {
  const expected = config.snapshotScope;
  const eventRun = config.event.workflow_run;
  const eventAssociation = eventRun.pull_requests?.[0];
  const association = run.pull_requests[0];
  const repository = {
    id: expected.repositoryId,
    full_name: expected.repositoryFullName,
  };
  return (
    String(run.id) === config.autoUpstreamRunId &&
    String(run.id) === String(eventRun.id) &&
    String(run.workflow_id) === String(eventRun.workflow_id) &&
    run.run_number === eventRun.run_number &&
    run.event === "pull_request" &&
    isCanonicalV2VerifierWorkflowPath(run.path) &&
    run.path === eventRun.path &&
    run.display_title === expectedV2VerifierDisplayTitle(config, {
      merge_commit_sha: expected.testMergeSha,
    }) &&
    String(run.head_sha).toLowerCase() === config.expectedHeadSha &&
    String(run.head_sha).toLowerCase() ===
      String(eventRun.head_sha).toLowerCase() &&
    run.head_branch === expected.headRef &&
    run.repository?.id === expected.repositoryId &&
    run.repository?.full_name === expected.repositoryFullName &&
    run.head_repository?.id === expected.headRepositoryId &&
    run.head_repository?.full_name === expected.headRepositoryFullName &&
    config.event.repository?.id === expected.repositoryId &&
    config.event.repository?.full_name === expected.repositoryFullName &&
    eventRun.repository?.id === expected.repositoryId &&
    eventRun.repository?.full_name === expected.repositoryFullName &&
    eventRun.pull_requests.length === 1 &&
    run.pull_requests.length === 1 &&
    isPlainRecord(eventAssociation) &&
    isPlainRecord(association) &&
    Number(association.number) === config.prNumber &&
    Number(eventAssociation.number) === config.prNumber &&
    String(association.head?.sha || "").toLowerCase() === config.expectedHeadSha &&
    String(eventAssociation.head?.sha || "").toLowerCase() === config.expectedHeadSha &&
    matchesV2VerifierAssociationRepository(association.head?.repo, config, repository) &&
    matchesV2VerifierAssociationRepository(eventAssociation.head?.repo, config, repository) &&
    String(association.base?.sha || "").toLowerCase() === expected.baseSha &&
    String(eventAssociation.base?.sha || "").toLowerCase() === expected.baseSha &&
    association.base?.ref === expected.baseRef &&
    eventAssociation.base?.ref === expected.baseRef &&
    matchesV2VerifierAssociationRepository(association.base?.repo, config, repository) &&
    matchesV2VerifierAssociationRepository(eventAssociation.base?.repo, config, repository)
  );
}

function isEligibleV2AutoVerifierAttempt(currentRun, firstAttempt) {
  if (
    firstAttempt.run_attempt !== 1 ||
    firstAttempt.status !== "completed" ||
    firstAttempt.conclusion !== "failure" ||
    currentRun.run_attempt < firstAttempt.run_attempt
  ) {
    return false;
  }
  if (currentRun.run_attempt === firstAttempt.run_attempt) {
    return currentRun.status === "completed" && currentRun.conclusion === "failure";
  }
  return isActiveV2ActionsStatus(currentRun.status) ||
    (currentRun.status === "completed" && currentRun.conclusion === "failure");
}

function matchesV2VerifierAssociationRepository(candidate, config, repository) {
  if (!isPlainRecord(candidate) || candidate.id !== repository.id) return false;
  if (Object.hasOwn(candidate, "full_name")) {
    return candidate.full_name === config.repository;
  }
  return candidate.name === config.repo &&
    candidate.url === `${config.apiUrl}${config.repoPath}`;
}

async function assertV2AutoVerifierStillCurrent(client, config, pullRequest, budget) {
  const inventory = await listCurrentV2VerifierRuns(client, config, budget);
  const current = selectCurrentV2VerifierRun(inventory, config, pullRequest);
  if (
    !current ||
    String(current.id) !== config.autoUpstreamRunId ||
    !v2AutoVerifierRunMatchesSnapshotScope(current, config) ||
    !isEligibleV2AutoVerifierAttempt(current, config.event.workflow_run)
  ) {
    throw new V2StaleFailure(
      "The failed workflow_run is no longer the current canonical verifier for an eligible auto-request on this PR head and base",
    );
  }
}

async function loadUniqueV2VerifierJob(client, config, run, attempt, budget) {
  const jobs = [];
  const seen = new Set();
  for (let page = 1; ; page += 1) {
    const path =
      `${config.repoPath}/actions/runs/${run.id}/attempts/${attempt}/jobs` +
      `?per_page=100&page=${page}`;
    const { data, headers } = await client.request(
      "GET",
      path,
      undefined,
      { budget, safeRead: true },
    );
    budget.consumePage(`verifier attempt ${attempt} jobs`);
    if (
      !isPlainRecord(data) ||
      !isNonNegativeSafeInteger(data.total_count) ||
      !Array.isArray(data.jobs) ||
      data.jobs.length > 100
    ) {
      throw new V2RuntimeFailure(`Verifier attempt ${attempt} jobs have an invalid shape`);
    }
    for (const job of data.jobs) {
      requireV2VerifierJobShape(job, run, attempt, config);
      const id = String(job.id);
      if (seen.has(id)) {
        throw new V2RuntimeFailure(`Verifier attempt ${attempt} repeats job ${id}`);
      }
      seen.add(id);
    }
    budget.consumeObjects(data.jobs.length, `verifier attempt ${attempt} jobs`);
    jobs.push(...data.jobs);
    const { hasNext } = inspectV2PaginationLink(
      headers.get("link"),
      `verifier attempt ${attempt} jobs`,
    );
    if (!hasNext) {
      if (jobs.length !== data.total_count) {
        throw new V2RuntimeFailure(
          `Verifier attempt ${attempt} job count changed (${jobs.length} != ${data.total_count})`,
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      break;
    }
  }
  const matches = jobs.filter((job) => job.name === V2_REQUIRED_CHECK_NAME);
  if (matches.length > 1) {
    throw new V2RuntimeFailure(
      `Verifier attempt ${attempt} has ${matches.length} canonical jobs`,
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  return matches[0] || null;
}

function requireV2VerifierJobShape(job, run, attempt, config) {
  if (
    !isPlainRecord(job) ||
    !Number.isSafeInteger(job.id) ||
    job.id <= 0 ||
    Number(job.run_id) !== run.id ||
    Number(job.run_attempt) !== attempt ||
    typeof job.name !== "string" ||
    String(job.head_sha || "").toLowerCase() !== config.expectedHeadSha ||
    typeof job.status !== "string" ||
    typeof job.check_run_url !== "string"
  ) {
    throw new V2RuntimeFailure(
      `Verifier attempt ${attempt} contains an incomplete or inconsistent job`,
    );
  }
}

async function loadV2VerifierCheckRun(client, config, job, budget) {
  const expectedPrefix = `${config.apiUrl}${config.repoPath}/check-runs/`;
  if (!job.check_run_url.startsWith(expectedPrefix)) {
    throw new V2RuntimeFailure("Canonical verifier job exposed an out-of-scope CheckRun URL");
  }
  const { data } = await client.request(
    "GET",
    job.check_run_url,
    undefined,
    { budget, safeRead: true },
  );
  if (
    !isPlainRecord(data) ||
    !Number.isSafeInteger(data.id) ||
    data.id <= 0 ||
    data.name !== V2_REQUIRED_CHECK_NAME ||
    String(data.head_sha || "").toLowerCase() !== config.expectedHeadSha ||
    typeof data.status !== "string" ||
    data.app?.id !== V2_GITHUB_ACTIONS_APP_ID ||
    data.app?.slug !== "github-actions"
  ) {
    throw new V2RuntimeFailure(
      "Canonical verifier CheckRun failed exact name, head, or GitHub Actions source readback",
    );
  }
  return data;
}

function isActiveV2ActionsStatus(status) {
  return new Set(["queued", "in_progress", "pending", "requested", "waiting"]).has(status);
}

function missingV2VerifierRunFailure(reason) {
  return new V2RuntimeFailure(reason, {
    gateOutcome: "not_applicable",
    recoveryCode: "create_verifier_run",
    retrySafe: false,
  });
}

async function ensureV2ControllerReviewRequest(client, config, context, initialPr, { now }) {
  const budget = new V2SnapshotBudget(config, {
    deadlineMs: now() + config.limits.reconcileBudgetMs,
    now,
  });
  const observedDeletedCommentEvents = new Map();
  const observedIssueCommentEdits = new Map();
  const observedBaseEpoch = new Map();
  if (!config.requestReview) {
    await assertV2BeginReviewScope(client, config, initialPr, budget);
    return { kind: "disabled", commentId: null };
  }

  const { comments, baseEpoch } = await loadV2IssueCommentsWithEditHistory(
    client,
    config,
    budget,
    {
      label: "pull-request issue comments",
      expectedCount: initialPr.comments,
      observedDeletedCommentEvents,
      observedIssueCommentEdits,
      observedBaseEpoch,
      includeBaseEpoch: true,
    },
  );
  context.issueComments = comments;
  if (comments.length !== initialPr.comments) {
    throw new V2RuntimeFailure(
      "Pull-request comments changed while checking for an existing review request",
      { recoveryCode: "wait_then_reconcile" },
    );
  }

  const nativeCompletion = selectV2NativeReviewCompletion(
    comments,
    config.expectedHeadSha,
    baseEpoch,
  );
  if (nativeCompletion) {
    await exactRefetchV2NativeReviewCompletion(
      client, config, budget, nativeCompletion, baseEpoch, observedIssueCommentEdits,
    );
    await assertV2BeginReviewScope(client, config, initialPr, budget);
    const adoptionBaseEpoch = await loadV2LatestBaseEpoch(
      client, config, budget, observedBaseEpoch,
    );
    assertV2BaseEpochUnchanged(baseEpoch, adoptionBaseEpoch, "before native review adoption");
    // Adoption suppresses a request, never supplies the verifier's verdict.
    // The controller reruns the protected verifier for a complete fresh read.
    return { kind: "native-completed", commentId: null, summaryId: nativeCompletion.id };
  }

  const requestClient = config.reviewRequestToken
    ? new V2GitHubClient({ ...config, token: config.reviewRequestToken }, client.fetchImpl)
    : client;
  const requestAuthor = config.reviewRequestToken
    ? await loadV2ReviewRequestAuthor(requestClient, budget)
    : null;

  const matchingScope = controllerV2RequestComments(comments, requestAuthor).filter(({ binding }) =>
    matchesV2BeginReviewRequestScope(binding, config, context, initialPr)
  );
  const matching = matchingScope.filter(({ comment }) =>
    isV2ReviewRequestAfterBaseEpoch(comment, baseEpoch) === "newer"
  );
  if (matching.length > 0) {
    await assertV2BeginReviewScope(client, config, initialPr, budget);
    const adoptionBaseEpoch = await loadV2LatestBaseEpoch(
      client,
      config,
      budget,
      observedBaseEpoch,
    );
    assertV2BaseEpochUnchanged(baseEpoch, adoptionBaseEpoch, "before request adoption");
    return {
      kind: matching.length === 1 ? "adopted" : "duplicates",
      commentId: canonicalPositiveId(matching[0].comment.id),
      duplicateCount: matching.length,
    };
  }
  if (matchingScope.some(({ comment }) =>
    isV2ReviewRequestAfterBaseEpoch(comment, baseEpoch) === "ambiguous"
  )) {
    throw new V2RuntimeFailure(
      "A same-scope canonical review request has ambiguous same-second ordering with the latest base epoch. Do not retry this begin-review invocation; after the current verifier run settles, post exactly one fresh unedited ordinary @codex review after the latest base epoch, wait for a trusted unedited exact-head clean, then reconcile",
      { gateOutcome: "pending", recoveryCode: "request_clean_generation", retrySafe: false },
    );
  }

  const prePostPr = await loadV2PullRequest(client, config, budget);
  assertV2BeginReviewScopeSnapshot(prePostPr, config, initialPr);
  if (!sameV2InventoryCounts(initialPr, prePostPr)) {
    throw new V2RuntimeFailure(
      "Pull-request inventory changed before the review request could be posted",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  if (config.triggerSource === "auto") {
    const prePostRepository = await loadV2Repository(client, config, budget);
    const expected = config.snapshotScope;
    if (
      prePostRepository.id !== expected.repositoryId ||
      prePostRepository.full_name !== expected.repositoryFullName ||
      prePostRepository.default_branch !== expected.defaultBranch ||
      prePostPr.head?.ref !== expected.headRef ||
      prePostPr.head?.repo?.id !== expected.headRepositoryId ||
      prePostPr.head?.repo?.full_name !== expected.headRepositoryFullName ||
      prePostPr.base?.ref !== expected.baseRef
    ) {
      throw new V2StaleFailure(
        "The auto-request PR or default-branch scope changed before review submission",
      );
    }
    await assertV2AutoVerifierStillCurrent(client, config, prePostPr, budget);
  }

  const prePostBaseEpoch = await loadV2LatestBaseEpoch(
    client,
    config,
    budget,
    observedBaseEpoch,
  );
  assertV2BaseEpochUnchanged(baseEpoch, prePostBaseEpoch, "before review-request POST");

  const requestBody = buildCanonicalV2ReviewRequestBody({
    repositoryId: context.repositoryId,
    prNumber: config.prNumber,
    headSha: context.expectedHeadSha,
    baseSha: String(initialPr.base.sha).toLowerCase(),
    baseRef: initialPr.base.ref,
    baseRepositoryId: initialPr.base.repo.id,
    runId: config.runId,
  });
  let mayHaveCommitted = false;
  let postReturnedSuccessfully = false;
  let createdId = null;
  try {
    try {
      mayHaveCommitted = true;
      const { data: created } = await requestClient.request(
        "POST",
        `${config.repoPath}/issues/${config.prNumber}/comments`,
        { body: requestBody },
        { budget },
      );
      postReturnedSuccessfully = true;
      createdId = canonicalPositiveId(created?.id);
      if (!createdId) {
        throw new V2RuntimeFailure(
          "Review-request POST response omitted a canonical comment id",
        );
      }
      const { data: refetched } = await client.request(
        "GET",
        `${config.repoPath}/issues/comments/${createdId}`,
        undefined,
        { budget, safeRead: true },
      );
      requireV2IssueCommentShape(refetched, "created review request");
      rememberV2ObservedCarrierFingerprint(
        observedIssueCommentEdits,
        "rest",
        createdId,
        canonicalJson(fingerprintIssueComment(refetched)),
      );
      const diagnosticSummaryIds = rememberV2OfficialSummaryIds(
        observedIssueCommentEdits,
        [...comments, refetched],
      );
      const { baseEpoch: postBaseEpoch, deletedCommentEvents, issueCommentEdits } = await loadV2CommentHistory(
        client,
        config,
        budget,
        observedDeletedCommentEvents,
        observedIssueCommentEdits,
        { diagnosticSummaryIds, includeBaseEpoch: true, observedBaseEpoch },
      );
      assertV2BaseEpochUnchanged(baseEpoch, postBaseEpoch, "after review-request POST");
      if (isV2ReviewRequestAfterBaseEpoch(refetched, postBaseEpoch) !== "newer") {
        throw new V2RuntimeFailure(
          "Created review request does not have an unambiguous timestamp after the latest base epoch",
          { recoveryCode: "retry_begin", retrySafe: false },
        );
      }
      retainV2ObservedDeletedCommentEvents(
        deletedCommentEvents,
        observedDeletedCommentEvents,
      );
      attachV2IssueCommentEditMetadata(
        [refetched],
        issueCommentEdits.filter((edit) => edit.id === createdId),
        observedIssueCommentEdits,
        diagnosticSummaryIds,
      );
      requireExactV2CreatedReviewRequest(
        refetched,
        createdId,
        requestBody,
        config.runId,
        requestAuthor,
      );
      context.issueComments = [...comments, refetched];

      const postRequestPr = await loadV2PullRequest(client, config, budget);
      assertV2BeginReviewScopeSnapshot(postRequestPr, config, initialPr);
      const finalBaseEpoch = await loadV2LatestBaseEpoch(
        client,
        config,
        budget,
        observedBaseEpoch,
      );
      assertV2BaseEpochUnchanged(baseEpoch, finalBaseEpoch, "before accepting request creation");
      if (isV2ReviewRequestAfterBaseEpoch(refetched, finalBaseEpoch) !== "newer") {
        throw new V2RuntimeFailure(
          "Created review request is not strictly newer than the latest base epoch",
          { recoveryCode: "retry_begin", retrySafe: false },
        );
      }
      mayHaveCommitted = false;
      return { kind: "created", commentId: createdId };
    } catch (postError) {
      if (postReturnedSuccessfully && postError?.exactReviewRequestBindingMismatch === true) {
        throw postError;
      }
      if (
        !postReturnedSuccessfully &&
        (postError?.httpStatus === 401 || postError?.httpStatus === 403)
      ) {
        mayHaveCommitted = false;
        throw postError;
      }
      let visible = [];
      let visibilityError = null;
      try {
        const reread = await loadV2IssueCommentsWithEditHistory(
          client,
          config,
          budget,
          {
            label: "post-unknown review-request comments",
            observedDeletedCommentEvents,
            observedIssueCommentEdits,
            observedBaseEpoch,
            includeBaseEpoch: true,
          },
        );
        context.issueComments = reread.comments;
        const sameRun = controllerV2RequestComments(reread.comments, requestAuthor).filter(({ binding }) =>
          matchesV2BeginReviewRequestScope(binding, config, context, initialPr)
        );
        const visibleSameRun = postReturnedSuccessfully
          ? sameRun.filter(({ comment }) =>
              canonicalPositiveId(comment.id) === createdId
            )
          : sameRun;
        visible = visibleSameRun.filter(({ comment }) =>
          isV2ReviewRequestAfterBaseEpoch(comment, reread.baseEpoch) === "newer"
        );
        if (visible.length > 0) {
          await exactRefetchV2RelevantObjects(
            client,
            config,
            budget,
            reread.comments,
            [],
            visible,
            observedIssueCommentEdits,
          );
          for (const { comment } of visible) {
            const refetched = await refetchV2ControllerReviewRequest(
              client,
              config,
              budget,
              comment,
              requestAuthor,
              context,
              initialPr,
            );
            if (postReturnedSuccessfully) {
              requireExactV2CreatedReviewRequest(
                refetched,
                createdId,
                requestBody,
                config.runId,
                requestAuthor,
              );
            }
          }
        }
      } catch (error) {
        visibilityError = error;
      }
      await assertV2BeginReviewScope(client, config, initialPr, budget);
      try {
        const finalBaseEpoch = await loadV2LatestBaseEpoch(
          client,
          config,
          budget,
          observedBaseEpoch,
        );
        assertV2BaseEpochUnchanged(baseEpoch, finalBaseEpoch, "before unknown-POST adoption");
        if (visible.some(({ comment }) =>
          isV2ReviewRequestAfterBaseEpoch(comment, finalBaseEpoch) !== "newer"
        )) {
          throw new V2RuntimeFailure(
            "Visible review request has ambiguous ordering with the latest base epoch",
            { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
          );
        }
      } catch (error) {
        visibilityError ??= error;
      }
      if (visible.length > 0 && visibilityError === null) {
        mayHaveCommitted = false;
        return {
          kind: visible.length === 1 ? "adopted-after-unknown" : "duplicates-after-unknown",
          commentId: canonicalPositiveId(visible[0].comment.id),
          duplicateCount: visible.length,
        };
      }
      const detail = visibilityError
        ? `; visibility verification failed: ${visibilityError.message}`
        : "";
      throw new V2RuntimeFailure(
        `Review-request POST visibility remains unknown: ${postError.message}${detail}`,
      );
    }
  } catch (error) {
    if (!mayHaveCommitted || isSaferV2BeginReviewFailure(error)) throw error;
    if (error?.recoveryCode === "retry_begin" && error?.retrySafe === false) {
      throw error;
    }
    throw new V2RuntimeFailure(
      `Review-request creation may have committed but was not fully verified: ${error.message}`,
      { recoveryCode: "retry_begin", retrySafe: false },
    );
  }
}

async function refetchV2ControllerReviewRequest(
  client,
  config,
  budget,
  listed,
  requestAuthor,
  context,
  initialPr,
) {
  const id = canonicalPositiveId(listed?.id);
  if (!id) throw new V2RuntimeFailure("Review request has no canonical comment id");
  const { data } = await client.request(
    "GET",
    `${config.repoPath}/issues/comments/${id}`,
    undefined,
    { budget, safeRead: true },
  );
  requireV2IssueCommentShape(data, "refetched review request");
  const binding = parseCanonicalV2ReviewRequestBody(data.body);
  const authorMatches = requestAuthor
    ? String(data?.user?.id ?? "") === requestAuthor.id &&
      data?.user?.login === requestAuthor.login &&
      data?.user?.type === requestAuthor.type
    : data?.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
      data?.user?.type === "Bot";
  if (
    String(data?.id ?? "") !== id ||
    data?.body !== listed.body ||
    !authorMatches ||
    hasV2ObservedIssueCommentEdit(listed) ||
    hasV2ObservedIssueCommentEdit(data) ||
    !binding ||
    !matchesV2BeginReviewRequestScope(binding, config, context, initialPr)
  ) {
    throw new V2RuntimeFailure(
      "Refetched review request failed exact author, body, or scope binding",
    );
  }
  return data;
}

async function loadV2ReviewRequestAuthor(client, budget) {
  const { data } = await client.request("GET", "/user", undefined, {
    budget,
    safeRead: true,
  });
  const id = canonicalPositiveId(data?.id);
  const login = typeof data?.login === "string" ? data.login : "";
  if (
    !id ||
    !login ||
    login !== login.trim() ||
    /[\u0000-\u001f\u007f]/u.test(login) ||
    data?.type !== "User"
  ) {
    throw new V2RuntimeFailure(
      "REVIEW_REQUEST_TOKEN must authenticate as a GitHub User before a review request can be posted",
    );
  }
  return Object.freeze({ id, login, type: "User" });
}

function controllerV2RequestComments(comments, requestAuthor) {
  if (!requestAuthor) return canonicalV2RequestComments(comments);
  return (comments ?? []).flatMap((comment) => {
    const binding = parseCanonicalV2ReviewRequestBody(comment?.body);
    if (
      !binding ||
      !canonicalPositiveId(comment?.id) ||
      String(comment?.user?.id ?? "") !== requestAuthor.id ||
      comment?.user?.login !== requestAuthor.login ||
      comment?.user?.type !== requestAuthor.type ||
      hasV2ObservedIssueCommentEdit(comment)
    ) {
      return [];
    }
    return [{ comment, binding }];
  });
}

function matchesV2BeginReviewRequestScope(binding, config, context, pullRequest) {
  return binding.repositoryId === context.repositoryId &&
    binding.prNumber === String(config.prNumber) &&
    binding.headSha === context.expectedHeadSha &&
    binding.baseSha === String(pullRequest.base.sha).toLowerCase() &&
    binding.baseRef === pullRequest.base.ref &&
    binding.baseRepositoryId === String(pullRequest.base.repo.id) &&
    (config.triggerSource === "auto" || binding.runId === config.runId);
}

async function loadV2IssueCommentsWithEditHistory(
  client,
  config,
  budget,
  {
    label,
    expectedCount = null,
    observedDeletedCommentEvents = null,
    observedIssueCommentEdits = null,
    observedBaseEpoch = null,
    includeBaseEpoch = false,
  },
) {
  const previouslyObservedSummaryIds = rememberV2OfficialSummaryIds(
    observedIssueCommentEdits,
    [],
  );
  const comments = await client.paginate(
    `${config.repoPath}/issues/${config.prNumber}/comments`,
    {
      budget,
      label,
      validate: requireV2IssueCommentShape,
      ...(isNonNegativeSafeInteger(expectedCount) ? { expectedCount } : {}),
      observe: (comment, id) => {
        if (isV2KnownOfficialSummary(comment)) return;
        rememberV2ObservedCarrierFingerprint(
          observedIssueCommentEdits,
          "rest",
          id,
          canonicalJson(fingerprintIssueComment(comment)),
        );
      },
      poison: (message) => poisonV2ObservedHistory(
        observedIssueCommentEdits,
        message,
      ),
    },
  );
  retainV2ObservedCarrierFingerprints(
    observedIssueCommentEdits,
    "rest",
    comments
      .filter((comment) => !isV2KnownOfficialSummary(comment))
      .map((comment) => [
        canonicalPositiveId(comment.id),
        canonicalJson(fingerprintIssueComment(comment)),
      ]),
  );
  const previouslyObservedAndCurrentSummaryIds = rememberV2OfficialSummaryIds(
    observedIssueCommentEdits,
    comments,
  );
  const diagnosticSummaryIds = currentV2OfficialSummaryIds(
    comments,
    previouslyObservedAndCurrentSummaryIds,
    observedIssueCommentEdits,
  );
  const history = await loadV2CommentHistory(
    client,
    config,
    budget,
    observedDeletedCommentEvents,
    observedIssueCommentEdits,
    { diagnosticSummaryIds, includeBaseEpoch, observedBaseEpoch },
  );
  const { deletedCommentEvents, issueCommentEdits } = history;
  retainV2ObservedDeletedCommentEvents(
    deletedCommentEvents,
    observedDeletedCommentEvents,
  );
  attachV2IssueCommentEditMetadata(
    comments,
    issueCommentEdits,
    observedIssueCommentEdits,
    diagnosticSummaryIds,
  );
  return { comments, baseEpoch: history.baseEpoch };
}

function requireExactV2CreatedReviewRequest(
  refetched,
  createdId,
  requestBody,
  runId,
  requestAuthor = null,
) {
  requireV2IssueCommentShape(refetched, "created review request");
  const exactAuthor = requestAuthor
    ? String(refetched?.user?.id ?? "") === requestAuthor.id &&
      refetched?.user?.login === requestAuthor.login &&
      refetched?.user?.type === requestAuthor.type
    : refetched?.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
      refetched?.user?.type === "Bot";
  const bindingMismatch =
    String(refetched?.id ?? "") !== createdId ||
    refetched?.body !== requestBody ||
    !exactAuthor ||
    parseCanonicalV2ReviewRequestBody(refetched.body)?.runId !== runId;
  if (bindingMismatch) {
    const error = new V2RuntimeFailure(
      "Created review request failed exact refetch binding",
      { recoveryCode: "retry_begin", retrySafe: false },
    );
    error.exactReviewRequestBindingMismatch = true;
    throw error;
  }
  if (hasV2ObservedIssueCommentEdit(refetched)) {
    throw new V2RuntimeFailure("Created review request failed exact refetch binding");
  }
}

function isSaferV2BeginReviewFailure(error) {
  return error instanceof V2HeadChangedFailure;
}

async function assertV2BeginReviewScope(client, config, initialPr, budget) {
  const current = await loadV2PullRequest(client, config, budget);
  assertV2BeginReviewScopeSnapshot(current, config, initialPr);
  return current;
}

function assertV2BeginReviewScopeSnapshot(current, config, initialPr) {
  assertV2ExpectedSnapshotScope(current, config);
  assertV2NativeStackSnapshotScope(current, config);
  if (
    String(current.base?.sha || "").toLowerCase() !==
      String(initialPr.base?.sha || "").toLowerCase() ||
    current.base?.ref !== initialPr.base?.ref ||
    current.base?.repo?.id !== initialPr.base?.repo?.id ||
    current.base?.repo?.full_name !== config.snapshotScope.baseRepositoryFullName
  ) {
    throw new V2StaleFailure("Pull-request base scope changed during begin-review");
  }
}

async function runV2Reconcile(client, config, context, {
  sleep,
  now,
  stabilityIntervalMs,
  stabilityWindowMs,
}) {
  validateV2StabilityTiming(stabilityIntervalMs, stabilityWindowMs);
  if (typeof now !== "function") {
    throw new TypeError("snapshot stability requires a monotonic clock function");
  }
  const comparisons = Math.floor(stabilityWindowMs / stabilityIntervalMs);
  const deadlineMs = now() + stabilityWindowMs;
  let previousClean = null;
  let latestComplete = null;
  let instabilityDetail = "";
  const observedDeletedCommentEvents = new Map();
  const observedIssueCommentEdits = new Map();
  const observedBaseEpoch = new Map();
  for (let attempt = 0; attempt <= comparisons; attempt += 1) {
    if (now() >= deadlineMs) {
      instabilityDetail ||= "The monotonic snapshot stability deadline expired";
      break;
    }
    let current;
    try {
      current = await loadCompleteV2Snapshot(client, config, {
        deadlineMs,
        now,
        observedDeletedCommentEvents,
        observedIssueCommentEdits,
        observedBaseEpoch,
      });
    } catch (error) {
      if (error?.recoveryCode !== "wait_then_reconcile") throw error;
      instabilityDetail = error.message;
      previousClean = null;
      current = null;
      if (error?.stabilityDeadlineExceeded) break;
    }

    if (now() >= deadlineMs) {
      instabilityDetail ||= "The monotonic snapshot stability deadline expired";
      break;
    }

    if (current?.selfConsistent === true) {
      latestComplete = current;
      if (current.decision.gateOutcome !== "success") {
        return publishV2SnapshotDecision(client, config, context, current, 1);
      }
      if (
        isV2PullRequestBaseRetargetEvent(config.event) &&
        !v2EditedRetargetHasObservedBaseEpoch(
          config.event,
          current.baseEpoch,
        )
      ) {
        current.decision = {
          ...current.decision,
          gateOutcome: "pending",
          reason:
            "The pull_request edited base-retarget event is not yet confirmed by the latest " +
            "base-ref timeline epoch; wait for matching base history and reconcile again",
          recoveryCode: "wait_then_reconcile",
          requiresReplacementPr: false,
        };
        return publishV2SnapshotDecision(client, config, context, current, 1);
      }
      if (
        previousClean &&
        previousClean.headSha === current.headSha &&
        previousClean.fingerprint === current.fingerprint
      ) {
        return publishV2SnapshotDecision(client, config, context, current, 2);
      }
      if (previousClean) {
        instabilityDetail = "Complete clean evidence changed between adjacent snapshots";
      }
      previousClean = current;
    } else if (current) {
      instabilityDetail = "Pull-request scope or inventory changed within a snapshot";
      previousClean = null;
    }

    if (attempt < comparisons) {
      const remainingMs = deadlineMs - now();
      if (remainingMs <= 0) break;
      await sleep(Math.min(stabilityIntervalMs, remainingMs));
    }
  }

  return publishV2UnstablePending(
    client,
    config,
    context,
    latestComplete,
    instabilityDetail,
  );
}

async function publishV2SnapshotDecision(client, config, context, snapshot, completeSnapshotCount) {
  context.headSha = snapshot.headSha;
  context.issueComments = snapshot.issueComments;
  const decision = snapshot.decision;
  context.headCleanRecoveryAction = decision.headCleanRecoveryAction ?? null;
  context.securityReviewBlocker = decision.securityReviewBlocker ?? null;
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: decision.gateOutcome,
    reason: decision.reason,
    recoveryCode: decision.recoveryCode,
    requiresReplacementPr: decision.requiresReplacementPr === true,
    findingsUnresolved: snapshot.counts.unresolved,
    findingsResolved: snapshot.counts.resolved,
    findingsHistorical: snapshot.counts.historical,
    findingsIndeterminate: snapshot.counts.indeterminate,
    reviewThreads: snapshot.reviewThreads,
    carrierDiagnostics: (snapshot.carrierDiagnostics ?? []).map((diagnostic) => ({
      ...diagnostic,
      paginationComplete: true,
      snapshotConsistent: snapshot.selfConsistent === true,
      completeSnapshotCount,
    })),
  });
  await finalizeV2Report(client, config, context, report);
  return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
}

async function publishV2UnstablePending(client, config, context, snapshot, detail = "") {
  if (FULL_SHA.test(snapshot?.headSha || "")) {
    context.headSha = snapshot.headSha;
  }
  context.issueComments = snapshot?.issueComments || [];
  const detailSuffix = detail ? `: ${oneLine(detail, "unstable evidence")}` : "";
  const report = buildV2GateReport({
    executionHealth: "unhealthy",
    gateOutcome: "pending",
    reason: `GitHub review evidence did not stabilize across two complete snapshots${detailSuffix}`,
    recoveryCode: "wait_then_reconcile",
    requiresReplacementPr: snapshot?.decision?.requiresReplacementPr === true,
    findingsUnresolved: snapshot?.counts?.unresolved ?? "unknown",
    findingsResolved: snapshot?.counts?.resolved ?? "unknown",
    findingsHistorical: snapshot?.counts?.historical ?? "unknown",
    findingsIndeterminate: snapshot?.counts?.indeterminate ?? "unknown",
    reviewThreads: {
      status: "incomplete",
      unresolved: "unknown",
      resolved: "unknown",
      total: "unknown",
      diagnostics: snapshot?.reviewThreads?.diagnostics ?? [],
    },
  });
  await finalizeV2Report(client, config, context, report);
  return { report, exitCode: exitCodeForV2Report(report, config.triggerKind) };
}

function staleV2Report(reason) {
  return buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "not_applicable",
    reason,
    recoveryCode: "refresh_head",
  });
}

function normalizeV2FailureCounts(counts) {
  return {
    unresolved: counts?.unresolved ?? "unknown",
    resolved: counts?.resolved ?? "unknown",
    historical: counts?.historical ?? "unknown",
    indeterminate: counts?.indeterminate ?? "unknown",
  };
}

function persistV2ReportFiles(config, report, context, {
  allowSummaryAfterOutputFailure = false,
} = {}) {
  const failures = [];
  let outputFailed = false;
  if (config.outputPath) {
    try {
      writeV2GateOutputs(config.outputPath, report);
    } catch (error) {
      outputFailed = true;
      failures.push(`Action outputs: ${error.message}`);
    }
  }
  if (outputFailed && !allowSummaryAfterOutputFailure) {
    throw v2ReportPersistenceFailure(failures, report);
  }
  try {
    appendV2GateSummary(config.summaryPath || "", report, context);
  } catch (error) {
    failures.push(`step summary: ${error.message}`);
  }
  if (failures.length > 0) {
    throw v2ReportPersistenceFailure(failures, report);
  }
  emitV2VerifierNavigationAnnotation(config, report, context);
}

function validatedV2CurrentRunUrl(context = {}) {
  const repository = typeof context.repository === "string" ? context.repository : "";
  const repositoryParts = repository.split("/");
  const [owner, repo] = repositoryParts;
  const runId = canonicalPositiveId(context.runId);
  const serverUrlValue = typeof context.serverUrl === "string" ? context.serverUrl : "";
  const runUrlValue = typeof context.runUrl === "string" ? context.runUrl : "";
  if (
    repositoryParts.length !== 2 ||
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".." ||
    !SAFE_REPOSITORY_PATH_SEGMENT.test(owner) ||
    !SAFE_REPOSITORY_PATH_SEGMENT.test(repo) ||
    !runId ||
    !serverUrlValue ||
    !runUrlValue ||
    /[\u0000-\u0020\u007f]/u.test(serverUrlValue) ||
    /[\u0000-\u0020\u007f]/u.test(runUrlValue)
  ) {
    return null;
  }

  let serverUrl;
  let runUrl;
  try {
    serverUrl = new URL(serverUrlValue);
    runUrl = new URL(runUrlValue);
  } catch {
    return null;
  }
  const allowedProtocols = new Set(["http:", "https:"]);
  if (
    !allowedProtocols.has(serverUrl.protocol) ||
    !allowedProtocols.has(runUrl.protocol) ||
    serverUrl.username ||
    serverUrl.password ||
    runUrl.username ||
    runUrl.password ||
    serverUrl.pathname !== "/" ||
    serverUrl.search ||
    serverUrl.hash ||
    runUrl.search ||
    runUrl.hash
  ) {
    return null;
  }

  const expectedPath = `/${owner}/${repo}/actions/runs/${runId}`;
  if (runUrl.origin !== serverUrl.origin || runUrl.pathname !== expectedPath) return null;
  return runUrl.href;
}

function escapeV2WorkflowCommandData(value) {
  return String(value)
    .replace(/%/gu, "%25")
    .replace(/\r/gu, "%0D")
    .replace(/\n/gu, "%0A");
}

function escapeV2WorkflowCommandProperty(value) {
  return String(value)
    .replace(/%/gu, "%25")
    .replace(/\r/gu, "%0D")
    .replace(/\n/gu, "%0A")
    .replace(/:/gu, "%3A")
    .replace(/,/gu, "%2C");
}

export function emitV2VerifierNavigationAnnotation(
  config,
  report,
  context = {},
  write = (command) => process.stdout.write(command),
) {
  if (
    context.triggerKind !== "verifier" ||
    context.diagnosticObservation === true ||
    context.githubActions !== true ||
    !config?.summaryPath ||
    exitCodeForV2Report(report, "verifier") === 0
  ) {
    return false;
  }
  const runUrl = validatedV2CurrentRunUrl(context);
  if (!runUrl) return false;
  const message = escapeV2WorkflowCommandData(
    `Open this run's Summary and follow Steps to unblock: ${runUrl}`,
  );
  const title = escapeV2WorkflowCommandProperty("Codex Review Gate: Steps to unblock");
  try {
    write(`::error title=${title}::${message}\n`);
    return true;
  } catch {
    // Annotation output is supplemental and must not change the gate result.
    return false;
  }
}

function v2ReportPersistenceFailure(failures, report) {
  const preserveFindingFailure =
    report.executionHealth === "healthy" &&
    report.gateOutcome === "failure" &&
    report.recoveryCode === "fix_findings" &&
    Object.values(report.counts).every((value) =>
      Number.isSafeInteger(value) && value >= 0
    );
  return new V2RuntimeFailure(
    `Failed to persist v2 report (${failures.join("; ")})`,
    preserveFindingFailure
      ? {
          gateOutcome: "failure",
          recoveryCode: report.recoveryCode,
          retrySafe: false,
          requiresReplacementPr: report.requiresReplacementPr === true,
          counts: report.counts,
        }
      : {
          requiresReplacementPr: report.requiresReplacementPr === true,
        },
  );
}

function readV2Config(environment) {
  const token = requiredRuntimeValue(environment, "GITHUB_TOKEN", "INPUT_GITHUB_TOKEN");
  const repository = requiredValue(environment, "GITHUB_REPOSITORY");
  const [owner, repo, extra] = repository.split("/");
  if (!owner || !repo || extra) throw new Error("GITHUB_REPOSITORY must be OWNER/REPO");
  const operation = normalizeV2Operation(runtimeValue(
    environment,
    "OPERATION_INPUT",
    "INPUT_OPERATION",
  ));
  const prNumberRaw = runtimeValue(environment, "PR_NUMBER", "INPUT_PR_NUMBER");
  const completionPrSentinel = operation === "report-completion" &&
    environment.GITHUB_EVENT_NAME === "workflow_run" &&
    prNumberRaw === "0";
  if (!completionPrSentinel && !POSITIVE_DECIMAL.test(prNumberRaw)) {
    throw new Error("PR_NUMBER must be one canonical positive decimal integer");
  }
  const prNumber = Number(prNumberRaw);
  if (!Number.isSafeInteger(prNumber) || (prNumber <= 0 && !completionPrSentinel)) {
    throw new Error("PR_NUMBER must be a positive safe integer");
  }
  const expectedHeadSha = runtimeValue(
    environment,
    "EXPECTED_HEAD_SHA",
    "INPUT_EXPECTED_HEAD_SHA",
  );
  if (expectedHeadSha !== "" && !FULL_SHA.test(expectedHeadSha)) {
    throw new Error("EXPECTED_HEAD_SHA must be empty or one full lowercase commit SHA");
  }
  const requestCommentId = runtimeValue(
    environment,
    "REQUEST_COMMENT_ID",
    "INPUT_REQUEST_COMMENT_ID",
  );
  if (requestCommentId !== "" && !canonicalPositiveId(requestCommentId)) {
    throw new Error("REQUEST_COMMENT_ID must be empty or one canonical positive decimal id");
  }
  const limitsProfile = normalizeV2LimitsProfile(runtimeValue(
    environment,
    "LIMITS_PROFILE",
    "INPUT_LIMITS_PROFILE",
  ));
  const runId = requiredValue(environment, "GITHUB_RUN_ID");
  if (!canonicalPositiveId(runId)) {
    throw new Error("GITHUB_RUN_ID must be one canonical positive decimal id");
  }
  const requestAuthorPermission = String(
    environment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION || "any",
  ).trim();
  if (requestAuthorPermission !== "write" && requestAuthorPermission !== "any") {
    throw new Error(
      "CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION must be exactly write or any",
    );
  }
  const apiUrl = stripSlashes(environment.GITHUB_API_URL || "https://api.github.com");
  const serverUrl = stripSlashes(environment.GITHUB_SERVER_URL || "https://github.com");
  const requestReview = normalizeV2RequestReview(runtimeValue(
    environment,
    "REQUEST_REVIEW_INPUT",
    "INPUT_REQUEST_REVIEW",
  ));
  return {
    environment,
    token,
    repository,
    owner,
    repo,
    prNumber,
    repoPath: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    apiUrl,
    serverUrl,
    runId,
    runUrl: `${serverUrl}/${owner}/${repo}/actions/runs/${runId}`,
    outputPath: requiredValue(environment, "GITHUB_OUTPUT"),
    summaryPath: environment.GITHUB_STEP_SUMMARY || "",
    operation,
    requestReview,
    reviewRequestToken: operation === "begin-review" && requestReview
      ? runtimeValue(environment, "REVIEW_REQUEST_TOKEN", "INPUT_REVIEW_REQUEST_TOKEN").trim()
      : "",
    expectedHeadSha,
    requestCommentId,
    limitsProfile,
    limits: V2_LIMITS_PROFILES[limitsProfile],
    requestAuthorPermission,
  };
}

function isV2PullRequestBaseRetargetEvent(event) {
  const previousRef = event?.changes?.base?.ref?.from;
  const currentRef = event?.pull_request?.base?.ref;
  return event?.action === "edited" &&
    typeof previousRef === "string" && previousRef.trim() !== "" &&
    typeof currentRef === "string" && currentRef.trim() !== "" &&
    previousRef !== currentRef &&
    isCanonicalUtcTimestamp(event?.pull_request?.updated_at);
}

function hasV2MalformedEditedBaseChange(event) {
  if (
    event?.action !== "edited" ||
    !isPlainRecord(event?.changes) ||
    !Object.hasOwn(event.changes, "base")
  ) {
    return false;
  }
  return !isV2PullRequestBaseRetargetEvent(event);
}

function v2EditedRetargetHasObservedBaseEpoch(event, baseEpoch) {
  if (!isV2PullRequestBaseRetargetEvent(event)) return true;
  const previousRef = event.changes.base.ref.from;
  const currentRef = event.pull_request.base.ref;
  const epoch = baseEpoch?.event;
  // PR.updated_at is only a conservative lower bound, never the base event's timestamp.
  const editedLowerBoundMs = Date.parse(event.pull_request.updated_at);
  if (
    !epoch ||
    !isCanonicalUtcTimestamp(epoch.createdAt) ||
    Date.parse(epoch.createdAt) < editedLowerBoundMs
  ) return false;
  if (
    epoch.typename === "BaseRefChangedEvent" &&
    epoch.previousRefName === previousRef &&
    epoch.currentRefName === currentRef
  ) {
    return true;
  }
  return (epoch.typename === "BaseRefChangedEvent" &&
      epoch.currentRefName === currentRef) ||
    (epoch.typename === "BaseRefForcePushedEvent" && epoch.refName === currentRef);
}

function validateV2Trigger(config) {
  const eventName = String(config.environment.GITHUB_EVENT_NAME || "");
  if (
    eventName !== "pull_request" &&
    eventName !== "issue_comment" &&
    eventName !== "workflow_dispatch" &&
    eventName !== "workflow_run"
  ) {
    throw new V2RuntimeFailure(`Unsupported v2 runtime event: ${eventName}`, {
      gateOutcome: "not_applicable",
      recoveryCode: "unsupported_target",
    });
  }
  const event = readEvent(config.environment.GITHUB_EVENT_PATH);
  if (eventName === "pull_request") {
    const allowedActions = new Set([
      "opened",
      "reopened",
      "synchronize",
      "ready_for_review",
      "stacked",
    ]);
    const eventPr = event?.pull_request;
    const eventHead = String(eventPr?.head?.sha || "").toLowerCase();
    const edited = event?.action === "edited";
    if (
      (!allowedActions.has(event?.action) && !edited) ||
      hasV2MalformedEditedBaseChange(event) ||
      !isPlainRecord(eventPr) ||
      Number(event?.number) !== config.prNumber ||
      Number(eventPr?.number) !== config.prNumber ||
      event?.repository?.full_name !== config.repository ||
      eventPr?.base?.repo?.full_name !== config.repository ||
      eventPr?.head?.repo?.full_name !== config.repository ||
      !FULL_SHA.test(eventHead) ||
      config.expectedHeadSha !== eventHead ||
      config.operation !== "reconcile" ||
      config.requestReview !== false ||
      config.requestCommentId !== ""
    ) {
      throw new V2RuntimeFailure(
        "pull_request trigger did not satisfy the exact read-only verifier contract",
        { gateOutcome: "not_applicable", recoveryCode: "unsupported_target" },
      );
    }
    return { triggerKind: "verifier", triggerSource: "pull_request", event };
  }
  if (eventName === "workflow_run") {
    const upstream = event?.workflow_run;
    if (config.operation === "report-completion") {
      const completionTitle = parseCanonicalV2VerifierDisplayTitle(
        upstream?.display_title,
      );
      const associations = upstream?.pull_requests;
      const association = Array.isArray(associations) && associations.length === 1
        ? associations[0]
        : null;
      const emptyAssociationSentinel = config.prNumber === 0 &&
        Array.isArray(associations) && associations.length === 0;
      const prNumber = emptyAssociationSentinel
        ? completionTitle?.prNumber
        : config.prNumber;
      const conclusionIsTerminal = new Set([
        "success",
        "failure",
        "cancelled",
        "timed_out",
        "action_required",
        "neutral",
        "skipped",
        "stale",
        "startup_failure",
      ]).has(upstream?.conclusion);
      if (
        event?.action !== "completed" ||
        event?.repository?.full_name !== config.repository ||
        !isPlainRecord(upstream) ||
        !canonicalPositiveId(upstream.id) ||
        !canonicalPositiveId(upstream.workflow_id) ||
        !Number.isSafeInteger(upstream.run_number) ||
        upstream.run_number <= 0 ||
        !Number.isSafeInteger(upstream.run_attempt) ||
        upstream.run_attempt <= 0 ||
        upstream.event !== "pull_request" ||
        upstream.status !== "completed" ||
        !conclusionIsTerminal ||
        !isCanonicalV2VerifierWorkflowPath(upstream.path) ||
        !completionTitle ||
        completionTitle.prNumber !== prNumber ||
        String(upstream.head_sha || "") !== config.expectedHeadSha ||
        upstream.repository?.full_name !== config.repository ||
        !Array.isArray(associations) ||
        associations.length > 1 ||
        (associations.length === 1 && (
          Number(association?.number) !== prNumber ||
          String(association?.head?.sha || "") !== config.expectedHeadSha ||
          !FULL_SHA.test(String(association?.base?.sha || "")) ||
          typeof association?.base?.ref !== "string" ||
          association.base.ref.trim() === "" ||
          (Object.hasOwn(association?.head?.repo || {}, "full_name") &&
            association.head.repo.full_name !== config.repository) ||
          (Object.hasOwn(association?.base?.repo || {}, "full_name") &&
            association.base.repo.full_name !== config.repository)
        )) ||
        !Number.isSafeInteger(prNumber) ||
        prNumber <= 0 ||
        (config.prNumber !== 0 && config.prNumber !== prNumber) ||
        config.requestReview !== false ||
        config.requestCommentId !== ""
      ) {
        throw new V2RuntimeFailure(
          "workflow_run did not bind a completed canonical verifier snapshot to the exact PR and head",
          { gateOutcome: "not_applicable", recoveryCode: "unsupported_target" },
        );
      }
      config.prNumber = prNumber;
      return {
        triggerKind: "controller",
        triggerSource: "completion",
        completionRunId: String(upstream.id),
        completionRunAttempt: upstream.run_attempt,
        event,
      };
    }
    const association = upstream?.pull_requests?.[0];
    if (
      config.environment.CODEX_REVIEW_GATE_AUTO_REQUEST !== "true" ||
      event?.action !== "completed" ||
      event?.repository?.full_name !== config.repository ||
      !isPlainRecord(upstream) ||
      !canonicalPositiveId(upstream.id) ||
      !canonicalPositiveId(upstream.workflow_id) ||
      !Number.isSafeInteger(upstream.run_number) ||
      upstream.run_number <= 0 ||
      !Number.isSafeInteger(upstream.run_attempt) ||
      upstream.run_attempt !== 1 ||
      upstream.event !== "pull_request" ||
      upstream.status !== "completed" ||
      upstream.conclusion !== "failure" ||
      !isCanonicalV2VerifierWorkflowPath(upstream.path) ||
      String(upstream.head_sha || "").toLowerCase() !== config.expectedHeadSha ||
      upstream.repository?.full_name !== config.repository ||
      !Array.isArray(upstream.pull_requests) ||
      upstream.pull_requests.length !== 1 ||
      Number(association?.number) !== config.prNumber ||
      String(association?.head?.sha || "").toLowerCase() !== config.expectedHeadSha ||
      config.operation !== "begin-review" ||
      config.requestReview !== true ||
      config.requestCommentId !== ""
    ) {
      throw new V2RuntimeFailure(
        "workflow_run trigger did not bind a completed failed canonical verifier and exact review request",
        { gateOutcome: "not_applicable", recoveryCode: "unsupported_target" },
      );
    }
    return {
      triggerKind: "controller",
      triggerSource: "auto",
      autoUpstreamRunId: String(upstream.id),
      event,
    };
  }
  if (eventName === "workflow_dispatch") {
    if (config.operation === "report-completion") {
      throw new V2RuntimeFailure(
        "report-completion is accepted only for a completed canonical workflow_run",
        { gateOutcome: "not_applicable", recoveryCode: "unsupported_target" },
      );
    }
    const inputs = event?.inputs;
    let eventRequestReview;
    try {
      eventRequestReview = normalizeV2RequestReview(inputs?.request_review);
    } catch {
      eventRequestReview = null;
    }
    if (
      !config.expectedHeadSha ||
      (event?.repository?.full_name != null &&
        event.repository.full_name !== config.repository) ||
      !isPlainRecord(inputs) ||
      String(inputs.operation || "") !== config.operation ||
      String(inputs.pr_number || "") !== String(config.prNumber) ||
      String(inputs.expected_head_sha || "").toLowerCase() !== config.expectedHeadSha ||
      String(inputs.request_comment_id || "") !== config.requestCommentId ||
      eventRequestReview !== config.requestReview
    ) {
      throw new V2RuntimeFailure(
        "workflow_dispatch did not bind the exact controller operation, repository, PR, and head",
        { gateOutcome: "not_applicable", recoveryCode: "unsupported_target" },
      );
    }
    return {
      triggerKind: "controller",
      triggerSource: "manual",
      event,
      requestReview: config.operation === "begin-review" ? config.requestReview : false,
    };
  }
  if (
    (event?.action !== "created" && event?.action !== "edited") ||
    Number(event?.issue?.number) !== config.prNumber ||
    !event?.issue?.pull_request ||
    event?.sender?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
    event?.sender?.type !== "Bot" ||
    !hasExactProviderIdentity(event?.comment) ||
    config.operation !== "reconcile" ||
    config.requestReview !== false ||
    config.expectedHeadSha !== "" ||
    (config.requestCommentId !== "" &&
      config.requestCommentId !== canonicalPositiveId(event?.comment?.id))
  ) {
    throw new V2RuntimeFailure(
      "issue_comment trigger did not satisfy the exact Codex sender/author contract",
      { gateOutcome: "not_applicable", recoveryCode: "unsupported_target" },
    );
  }
  return { triggerKind: "controller", triggerSource: "provider", event };
}

async function loadV2Repository(client, config, budget) {
  const { data } = await client.request(
    "GET",
    config.repoPath,
    undefined,
    { budget, safeRead: true },
  );
  budget?.consumeObjects(1, "repository metadata");
  if (
    !isPlainRecord(data) ||
    !Number.isSafeInteger(data.id) ||
    data.id <= 0 ||
    data.full_name !== config.repository ||
    typeof data.fork !== "boolean" ||
    typeof data.default_branch !== "string" ||
    data.default_branch.trim() === ""
  ) {
    throw new V2RuntimeFailure("GitHub repository response was incomplete or inconsistent");
  }
  return data;
}

function classifyUnsupportedV2Target(repository, pullRequest, config) {
  if (
    config.serverUrl !== "https://github.com" ||
    config.apiUrl !== "https://api.github.com"
  ) {
    return "Action v2 supports GitHub.com only";
  }
  if (config.environment.RUNNER_OS !== "Linux") {
    return `Action v2 supports Linux runners only (received RUNNER_OS=${config.environment.RUNNER_OS ?? "missing"})`;
  }
  if (
    !["github-hosted", "self-hosted"].includes(config.environment.RUNNER_ENVIRONMENT)
  ) {
    return `Action v2 requires a known Linux runner environment (github-hosted or self-hosted; received RUNNER_ENVIRONMENT=${config.environment.RUNNER_ENVIRONMENT ?? "missing"})`;
  }
  // A fork may own this installation. The head/base repository identities below,
  // not its upstream parent or fork flag, define the supported PR boundary.
  if (!isOpenV2PullRequest(pullRequest)) {
    return "Action v2 requires an open, unmerged pull request";
  }
  if (pullRequest.draft) return "Action v2 does not operate on draft pull requests";
  if (
    pullRequest.base?.repo?.id !== repository.id ||
    pullRequest.base?.repo?.full_name !== config.repository
  ) {
    return "Action v2 requires a same-repository pull-request base";
  }
  const nativeStack = captureV2NativeStackScope(pullRequest);
  if (config.triggerSource === "pull_request" && config.event?.action === "stacked" &&
      (!nativeStack || !nativeStack.valid)) {
    return "Action v2 requires current API native stack metadata for the stacked event";
  }
  if (nativeStack !== null &&
      (!nativeStack.valid || nativeStack.baseRef !== repository.default_branch)) {
    return "Action v2 requires valid native stack metadata rooted at the repository default branch";
  }
  if (
    pullRequest.base?.ref !== repository.default_branch &&
    (nativeStack === null || !nativeStack.valid)
  ) {
    return "Action v2 requires the repository default branch or a valid native stacked pull request";
  }
  if (
    pullRequest.head?.repo?.id !== repository.id ||
    pullRequest.head?.repo?.full_name !== config.repository
  ) {
    return "Action v2 does not support fork pull requests";
  }
  if (pullRequest.head.ref.startsWith("gh-readonly-queue/")) {
    return "Action v2 does not support merge queue branches";
  }
  if (pullRequest.head.user.type === "Bot") {
    return "Action v2 does not support bot-owned head repositories";
  }
  const author = pullRequest.user;
  // GitHub supplies the PR author; Dependabot branch naming is configurable.
  // This exception only admits the target to the usual review-evidence checks.
  if (
    author.type === "Bot" &&
    (author.login !== OFFICIAL_DEPENDABOT_LOGIN ||
      author.id !== OFFICIAL_DEPENDABOT_ACCOUNT_ID)
  ) {
    return "Action v2 supports bot-authored pull requests only from GitHub Dependabot";
  }
  if (config.triggerSource === "manual" || config.triggerSource === "auto") {
    const refType = String(config.environment.GITHUB_REF_TYPE || "");
    const refName = String(config.environment.GITHUB_REF_NAME || "");
    if (
      refType !== "branch" ||
      refName !== repository.default_branch ||
      (config.triggerSource === "auto" &&
        config.environment.GITHUB_REF !== `refs/heads/${repository.default_branch}`)
    ) {
      return `${config.triggerSource === "auto" ? "workflow_run" : "workflow_dispatch"} ` +
        "must run from the protected default branch";
    }
  }
  return null;
}

function providerEventIsStale(event, currentHead, { owner, repo } = {}) {
  const comment = event?.comment;
  if (!comment || !FULL_SHA.test(currentHead)) return false;
  const artifact = parseCodexIssueCommentArtifact(comment, {
    botLogins: EXACT_CODEX_LOGINS,
    allowShortCommitRefs: true,
    allowKnownReceiptEnvelope: true,
    allowBoundaryComments: true,
    owner,
    repo,
  });
  if (!artifact || artifact.kind === "malformed") return false;
  if (FULL_SHA.test(String(artifact.headSha || ""))) {
    return artifact.headSha.toLowerCase() !== currentHead;
  }
  if (artifact.commitRef) {
    return !currentHead.startsWith(String(artifact.commitRef).toLowerCase());
  }
  return false;
}

async function loadCompleteV2Snapshot(client, config, {
  deadlineMs = null,
  now = monotonicMilliseconds,
  observedDeletedCommentEvents = null,
  observedIssueCommentEdits = null,
  observedBaseEpoch = null,
} = {}) {
  const budget = new V2SnapshotBudget(config, { deadlineMs, now });
  const beforeRepository = await loadV2Repository(client, config, budget);
  let before = await loadV2PullRequest(client, config, budget);
  assertV2ExpectedSnapshotScope(before, config);
  assertV2FixedSnapshotScope(beforeRepository, before, config);
  const opening = await loadV2DecisionCarriers(
    client,
    config,
    budget,
    before,
    observedDeletedCommentEvents,
    observedIssueCommentEdits,
    observedBaseEpoch,
    null,
    { deferIssueCommentCountMismatch: true },
  );
  if (!opening.issueCommentCountMatched) {
    if (opening.diagnosticSummaryCount === 0) {
      requireMatchingV2InventoryCount(
        before.comments,
        opening.issueComments,
        "issue comments",
      );
    }
    const openingAuthority = await loadV2PullRequest(client, config, budget);
    assertV2ExpectedSnapshotScope(openingAuthority, config);
    assertV2FixedSnapshotScope(beforeRepository, openingAuthority, config);
    if (!sameV2PullRequestScopeWithoutCommentCount(before, openingAuthority)) {
      throw new V2RuntimeFailure(
        "Pull-request scope changed while reconciling the opening issue-comment count",
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    requireMatchingV2InventoryCount(
      openingAuthority.comments,
      opening.issueComments,
      "issue comments",
    );
    // Rebind only after fresh metadata proves the complete raw REST inventory
    // count. The official summaries remain diagnostic-only in the evidence
    // reducer; no count delta is subtracted or inferred here.
    before = openingAuthority;
  }
  const closing = await loadV2DecisionCarriers(
    client,
    config,
    budget,
    before,
    observedDeletedCommentEvents,
    observedIssueCommentEdits,
    observedBaseEpoch,
    opening.diagnosticSummaryCount,
  );
  const afterRepository = await loadV2Repository(client, config, budget);
  const after = await loadV2PullRequest(client, config, budget);
  assertV2ExpectedSnapshotScope(after, config);
  assertV2FixedSnapshotScope(afterRepository, after, config);

  const selfConsistent =
    sameV2RepositoryScope(beforeRepository, afterRepository) &&
    sameV2PullRequestScope(
      before,
      after,
      opening.diagnosticSummaryCount,
      closing.diagnosticSummaryCount,
    ) &&
    sameV2InventoryCounts(
      before,
      after,
      opening.diagnosticSummaryCount,
      closing.diagnosticSummaryCount,
    ) &&
    opening.fingerprint === closing.fingerprint;
  const fingerprintPayload = {
    verifierRun: {
      id: config.runId,
      createdAt: config.verifierRunCreatedAt,
    },
    repository: {
      opening: fingerprintV2RepositoryScope(beforeRepository),
      closing: fingerprintV2RepositoryScope(afterRepository),
    },
    pullRequest: {
      opening: fingerprintV2PullRequestScope(
        before,
        opening.diagnosticSummaryCount,
      ),
      closing: fingerprintV2PullRequestScope(
        after,
        closing.diagnosticSummaryCount,
      ),
    },
    decisionCarriers: {
      opening: opening.fingerprint,
      closing: closing.fingerprint,
    },
  };
  budget.assertWithinDeadline("complete GitHub snapshot");
  return {
    selfConsistent,
    headSha: config.expectedHeadSha,
    baseSha: after.base.sha.toLowerCase(),
    fingerprint: fingerprintV2Snapshot(fingerprintPayload),
    issueComments: closing.issueComments,
    baseEpoch: closing.decisionEvidence.baseEpoch,
    reviewThreads: closing.decisionEvidence.reviewThreads,
    counts: closing.decisionEvidence.counts,
    decision: closing.decisionEvidence.decision,
    carrierDiagnostics: closing.decisionEvidence.carrierDiagnostics,
  };
}

function sameV2GraphQlRepositoryName(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftParts = left.split("/");
  const rightParts = right.split("/");
  return leftParts.length === 2 && rightParts.length === 2 &&
    leftParts.every((part, index) => part.toLowerCase() === rightParts[index].toLowerCase());
}

function normalizeV2ReviewThreadCommentUrl(value) {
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

async function loadV2DecisionCarriers(
  client,
  config,
  budget,
  pullRequest,
  observedDeletedCommentEvents = null,
  observedIssueCommentEdits = null,
  observedBaseEpoch = null,
  priorDiagnosticSummaryCount = null,
  { deferIssueCommentCountMismatch = false } = {},
) {
  const headSha = config.expectedHeadSha;
  const baseSha = pullRequest.base.sha.toLowerCase();
  const seenReviewIds = new Set();
  const providerReviewIds = new Set();
  const previouslyObservedSummaryIds = rememberV2OfficialSummaryIds(
    observedIssueCommentEdits,
    [],
  );
  const issueCommentPromise = client.paginate(
    `${config.repoPath}/issues/${config.prNumber}/comments`, {
      budget,
      label: "pull-request issue comments",
      validate: requireV2IssueCommentShape,
      observe: (comment, id) => {
        if (isV2KnownOfficialSummary(comment)) return;
        rememberV2ObservedCarrierFingerprint(
          observedIssueCommentEdits,
          "rest",
          id,
          canonicalJson(fingerprintIssueComment(comment)),
        );
      },
      poison: (message) => poisonV2ObservedHistory(
        observedIssueCommentEdits,
        message,
      ),
    },
  );
  const reviewPromise = client.paginate(
    `${config.repoPath}/pulls/${config.prNumber}/reviews`, {
      budget,
      label: "pull-request reviews",
      validate: requireV2ReviewShape,
      observe: (review, id) => {
        const providerRelevant = hasAnyV2ProviderIdentitySignal(review);
        rememberV2ObservedCarrierFingerprint(
          observedIssueCommentEdits,
          "review-identity",
          id,
          canonicalJson(fingerprintReviewIdentity(review)),
        );
        if (
          seenReviewIds.has(id) &&
          (providerRelevant || providerReviewIds.has(id))
        ) {
          throw poisonV2ObservedHistory(
            observedIssueCommentEdits,
            `pull-request reviews repeated provider-relevant identity ${id}`,
          );
        }
        seenReviewIds.add(id);
        if (!providerRelevant) return;
        providerReviewIds.add(id);
        rememberV2ObservedReviewFingerprint(
          observedIssueCommentEdits,
          id,
          review,
        );
      },
    },
  ).then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason }),
  );
  const issueCommentRead = await issueCommentPromise.then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason }),
  );
  const previouslyObservedAndCurrentSummaryIds = rememberV2OfficialSummaryIds(
    observedIssueCommentEdits,
    issueCommentRead.status === "fulfilled" ? issueCommentRead.value : [],
  );
  const diagnosticSummaryIds = currentV2OfficialSummaryIds(
    issueCommentRead.status === "fulfilled" ? issueCommentRead.value : [],
    previouslyObservedAndCurrentSummaryIds,
    observedIssueCommentEdits,
  );
  // Resolve trusted REST identities before GraphQL history, which has no App provenance.
  const commentHistoryPromise = loadV2CommentHistory(
    client,
    config,
    budget,
    observedDeletedCommentEvents,
    observedIssueCommentEdits,
    { includeBaseEpoch: true, observedBaseEpoch, diagnosticSummaryIds },
  ).then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason }),
  );
  const [reviewRead, commentHistoryRead] = await Promise.all([
    reviewPromise,
    commentHistoryPromise,
  ]);
  const carrierReads = [issueCommentRead, reviewRead, commentHistoryRead];
  let latchError = null;
  let missingPendingReviews = [];
  if (issueCommentRead.status === "fulfilled") {
    try {
      retainV2ObservedCarrierFingerprints(
        observedIssueCommentEdits,
        "rest",
        issueCommentRead.value
          .filter((comment) => !isV2KnownOfficialSummary(comment))
          .map((comment) => [
            canonicalPositiveId(comment.id),
            canonicalJson(fingerprintIssueComment(comment)),
          ]),
      );
    } catch (error) {
      latchError ??= error;
    }
  }
  if (reviewRead.status === "fulfilled") {
    try {
      missingPendingReviews = retainV2ObservedReviewFingerprints(
        observedIssueCommentEdits,
        reviewRead.value
          .filter(hasAnyV2ProviderIdentitySignal)
          .map((review) => [
            canonicalPositiveId(review.id),
            review,
          ]),
      );
    } catch (error) {
      latchError ??= error;
    }
  }
  if (commentHistoryRead.status === "fulfilled") {
    const { deletedCommentEvents, issueCommentEdits } = commentHistoryRead.value;
    try {
      retainV2ObservedDeletedCommentEvents(
        deletedCommentEvents,
        observedDeletedCommentEvents,
      );
    } catch (error) {
      latchError ??= error;
    }
    try {
      retainV2ObservedIssueCommentEdits(
        issueCommentEdits,
        observedIssueCommentEdits,
      );
    } catch (error) {
      latchError ??= error;
    }
  }
  let issueCommentCountMatched = true;
  if (
    issueCommentRead.status === "fulfilled" &&
    commentHistoryRead.status === "fulfilled"
  ) {
    try {
      attachV2IssueCommentEditMetadata(
        issueCommentRead.value,
        commentHistoryRead.value.issueCommentEdits,
        observedIssueCommentEdits,
        diagnosticSummaryIds,
      );
    } catch (error) {
      latchError ??= error;
    }
    try {
      const summaryCount = issueCommentRead.value.filter((comment) =>
        isV2KnownOfficialSummary(comment)
      ).length;
      const expectedCommentCount =
        Number.isSafeInteger(pullRequest.comments) &&
        Number.isSafeInteger(priorDiagnosticSummaryCount)
        ? pullRequest.comments + summaryCount - priorDiagnosticSummaryCount
        : pullRequest.comments;
      issueCommentCountMatched = requireMatchingV2InventoryCount(
        expectedCommentCount,
        issueCommentRead.value,
        "issue comments",
        {
          allowMismatch: deferIssueCommentCountMismatch && summaryCount > 0,
        },
      );
    } catch (error) {
      latchError ??= error;
    }
  }
  if (latchError) throw latchError;
  const failedRead = carrierReads.find((read) => read.status === "rejected");
  if (failedRead) throw failedRead.reason;
  const issueComments = issueCommentRead.value;
  const reviews = reviewRead.value;
  const { baseEpoch, deletedCommentEvents, issueCommentEdits } =
    commentHistoryRead.value;
  const providerEvidence = await collectV2ProviderEvidence(
    client,
    config,
    budget,
    headSha,
    issueComments,
    reviews,
    diagnosticSummaryIds,
  );
  let nativeCompletion = null;
  const directCurrentHeadClean = selectV2DirectCurrentHeadClean({
    providerArtifacts: providerEvidence.artifacts,
    headSha,
    baseEpoch,
  });
  const directCurrentHeadCleanMs = directCurrentHeadClean === null
    ? null
    : Date.parse(directCurrentHeadClean.createdAt);
  const directlySupersededProviderArtifact = (artifact) => {
    if (
      !Number.isFinite(directCurrentHeadCleanMs) ||
      artifact?.source !== "issue-comment" ||
      artifact.edited === true ||
      artifact.orderingError ||
      artifact.resolutionError ||
      !isCanonicalUtcTimestamp(artifact.createdAt) ||
      directCurrentHeadCleanMs <= Date.parse(artifact.createdAt)
    ) {
      return false;
    }
    return artifact.kind === "provider-failure" || (
      artifact.kind === "malformed" &&
      artifact.recoveryProvenance === CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE
    );
  };
  const currentHeadFindings = providerEvidence.artifacts.some((artifact) =>
    artifact.kind === "finding" &&
    String(artifact.resolvedHeadSha || artifact.headSha || "").toLowerCase() === headSha
  );
  const requiresGenerationSupersession =
    currentHeadFindings ||
    providerEvidence.errors.length > 0 ||
    (deletedCommentEvents ?? []).length > 0 ||
    providerEvidence.artifacts.some((artifact) =>
      Boolean(artifact.orderingError) ||
      Boolean(artifact.resolutionError) ||
      ((artifact.kind === "provider-failure" || artifact.kind === "malformed") &&
        !directlySupersededProviderArtifact(artifact))
    );
  const useDirectCleanBasis = directCurrentHeadClean !== null &&
    !requiresGenerationSupersession;
  const requestAuthority = useDirectCleanBasis
    ? { authorized: [], boundaries: [], errors: [] }
    : await collectAuthorizedV2Requests(
        client,
        config,
        budget,
        issueComments,
      );
  await exactRefetchV2RelevantObjects(
    client,
    config,
    budget,
    issueComments,
    reviews,
    requestAuthority.authorized,
    observedIssueCommentEdits,
    diagnosticSummaryIds,
  );
  await exactRefetchV2MissingPendingReviews(
    client,
    config,
    budget,
    missingPendingReviews,
    observedIssueCommentEdits,
  );
  const physicalRequestBoundaries = [
    ...requestAuthority.boundaries,
    ...(deletedCommentEvents ?? []).map(v2DeletedCommentBoundary),
  ].filter((boundary) => isV2CurrentHeadPhysicalBoundary(boundary, headSha));
  const preliminaryHeadCleanRecovery = useDirectCleanBasis
    ? null
    : selectV2CurrentHeadCleanRecovery({
    authorized: requestAuthority.authorized,
    physicalBoundaries: physicalRequestBoundaries,
    baseEpoch,
    requestReactions: new Map(),
    providerArtifacts: providerEvidence.artifacts,
    opaqueTopLevelProviderActivities: providerEvidence.opaqueTopLevelProviderActivities,
    providerErrors: providerEvidence.errors,
    headSha,
    baseSha,
    baseRef: pullRequest.base.ref,
    baseRepositoryId: String(pullRequest.base.repo.id),
    repositoryId: String(config.repositoryId),
    prNumber: config.prNumber,
    verifierRunCreatedMs: config.verifierRunCreatedMs,
    deferHistoryProjectionForFindings: true,
    });
  forgetV2AttestedPriorRequestReactionHistory(
    observedIssueCommentEdits,
    preliminaryHeadCleanRecovery,
  );
  const reactionRequests = useDirectCleanBasis
    ? []
    : selectV2ReactionInventoryRequests({
    headSha,
    baseSha,
    baseRef: pullRequest.base.ref,
    baseRepositoryId: String(pullRequest.base.repo.id),
    baseEpoch,
    requests: requestAuthority.boundaries,
    authorizedRequests: requestAuthority.authorized,
    });
  const reactionInventories = useDirectCleanBasis
    ? new Map()
    : await loadV2RequestReactionInventories(
        client,
        config,
        budget,
        reactionRequests,
        observedIssueCommentEdits,
        preliminaryHeadCleanRecovery,
      );
  const requestReactions = new Map();
  for (const [id, reactions] of reactionInventories) {
    requestReactions.set(id, reactions);
  }
  const requestReactionInventoryErrors = findV2GlobalReactionInventoryErrors(
    requestReactions,
  );
  // `any` avoids a collaborator-permission lookup; it does not attest that
  // Codex accepted a user-authored request. Keep those comments in the
  // snapshot and reaction inventory, but let only an official direct reaction
  // or unedited terminal clean receipt promote them into the inputs below.
  const effectiveRequestAuthority = useDirectCleanBasis
    ? { ...requestAuthority, headCleanRecovery: null }
    : confirmV2DefaultAnyRequestCandidates({
    authorized: requestAuthority.authorized,
    boundaries: requestAuthority.boundaries,
    physicalBoundaries: physicalRequestBoundaries,
    baseEpoch,
    requestReactions,
    providerArtifacts: providerEvidence.artifacts,
    opaqueTopLevelProviderActivities: providerEvidence.opaqueTopLevelProviderActivities,
    providerErrors: providerEvidence.errors,
    headSha,
    baseSha,
    baseRef: pullRequest.base.ref,
    baseRepositoryId: String(pullRequest.base.repo.id),
    repositoryId: String(config.repositoryId),
    prNumber: config.prNumber,
    verifierRunCreatedMs: config.verifierRunCreatedMs,
    });
  const decisionInputs = {
    headSha,
    baseSha,
    baseRef: pullRequest.base.ref,
    baseRepositoryId: String(pullRequest.base.repo.id),
    baseEpoch,
    requests: effectiveRequestAuthority.authorized,
    requestBoundaries: effectiveRequestAuthority.boundaries,
    requestErrors: requestAuthority.errors,
    requestReactions: projectV2HeadRecoveryReactions(
      requestReactions,
      effectiveRequestAuthority.headCleanRecovery,
    ),
    requestReactionInventoryErrors,
    artifacts: providerEvidence.artifacts,
    providerErrors: providerEvidence.errors,
    deletedCommentEvents,
    headCleanRecovery: effectiveRequestAuthority.headCleanRecovery,
    verifierRunCreatedMs: config.verifierRunCreatedMs,
  };
  let codeDecisionEvidence = reduceV2Evidence(decisionInputs);
  const securityEvidence = reduceV2SecurityReviewEvidence({
    securityArtifacts: providerEvidence.securityArtifacts,
    securityErrors: providerEvidence.securityErrors,
    headSha,
    baseEpoch,
  });
  // An optional new basis must never downgrade independently valid legacy
  // evidence or require its additional API reads for an existing pass.
  if (
    codeDecisionEvidence.decision.gateOutcome !== "success" &&
    securityEvidence.status !== "blocked" &&
    providerEvidence.errors.length === 0 &&
    providerEvidence.opaqueTopLevelProviderActivities.length === 0 &&
    deletedCommentEvents.length === 0 &&
    !providerEvidence.artifacts.some((artifact) =>
      artifact.orderingError || artifact.resolutionError || artifact.edited === true ||
      ["malformed", "provider-failure"].includes(artifact.kind) ||
      (artifact.kind === "finding" && artifact.resolvedHeadSha === headSha)
    )
  ) {
    nativeCompletion = await loadV2NativeReviewCompletion(
      client, config, budget, issueComments, headSha, baseEpoch, observedIssueCommentEdits,
    );
    if (nativeCompletion) {
      const completedAt = nativeCompletion.completedAt;
      const completedAtIso = completedAt === null ? null : new Date(completedAt).toISOString();
      providerEvidence.artifacts.push({
        source: "native-review-state",
        id: nativeCompletion.id,
        kind: "clean",
        headSha,
        resolvedHeadSha: headSha,
        createdAt: completedAtIso ?? nativeCompletion.comment.created_at,
        carrierCreatedAt: nativeCompletion.comment.created_at,
        carrierUpdatedAt: nativeCompletion.comment.updated_at,
        revisionAt: completedAtIso ?? nativeCompletion.comment.updated_at,
        nativeCompletion: true,
        nativeCompletedAt: completedAt,
        htmlUrl: nativeCompletion.comment.html_url,
      });
      codeDecisionEvidence = reduceV2Evidence(decisionInputs);
    }
  }
  const decisionEvidence = aggregateV2ReviewLaneDecisions(
    codeDecisionEvidence,
    securityEvidence,
  );
  const carrierPayload = {
    headSha,
    baseSha,
    nativeReviewCompletion: nativeCompletion && {
      id: nativeCompletion.id,
      fingerprint: nativeCompletion.fingerprint,
      reaction: nativeCompletion.reaction ?? null,
    },
    baseRef: pullRequest.base.ref,
    baseRepositoryId: String(pullRequest.base.repo.id),
    issueComments: issueComments
      .filter((comment) =>
        !isV2KnownOfficialSummary(comment) &&
          isRelevantV2IssueComment(comment)
      )
      .sort(compareV2IssueCommentsOldestFirst)
      .map(fingerprintIssueComment),
    requestReactions: [...projectV2HeadRecoveryReactions(
      requestReactions,
      effectiveRequestAuthority.headCleanRecovery,
    )]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([requestId, reactions]) => ({
        requestId,
        reactions: reactions
          .filter(hasV2ProviderReactionIdentitySignal)
          .sort(compareV2CanonicalIdsAscending)
          .map(fingerprintReaction),
      })),
    reviews: reviews
      .filter((review) => review?.user?.login === OFFICIAL_CODEX_BOT_LOGIN)
      .sort(compareV2ProviderObjectsById)
      .map(fingerprintReview),
    requestAuthority: requestAuthority.authorized.map((request) => ({
      id: request.id,
      headBound: request.headBound,
      binding: request.binding,
      permission: request.permission,
      revisionAt: v2IssueCommentRevisionAt(request.comment),
    })),
    requestBoundaries: requestAuthority.boundaries.map((request) => ({
      id: request.id,
      headBound: request.headBound,
      binding: request.binding,
      authorized: request.authorized,
      permission: request.permission,
      physicalOnlyReason: request.physicalOnlyReason ?? null,
      revisionAt: v2IssueCommentRevisionAt(request.comment),
    })),
    requestErrors: requestAuthority.errors,
    baseEpoch,
    deletedCommentEvents,
    issueCommentEdits: issueCommentEdits.filter((edit) =>
      edit.diagnosticSummary !== true
    ),
    commitResolutions: providerEvidence.commitResolutions,
    providerErrors: providerEvidence.errors,
    exactRefetch: true,
    decision: decisionEvidence.decision,
    counts: decisionEvidence.counts,
  };
  return {
    fingerprint: fingerprintV2Snapshot(carrierPayload),
    issueComments,
    decisionEvidence,
    issueCommentCountMatched,
    diagnosticSummaryCount: issueComments.filter((comment) =>
      isV2KnownOfficialSummary(comment)
    ).length,
  };
}

async function loadV2RequestReactionInventories(
  client,
  config,
  budget,
  reactionRequests,
  observedIssueCommentEdits,
  headCleanRecovery = null,
) {
  const states = (reactionRequests ?? []).map(({ comment }) => {
    const id = canonicalPositiveId(comment?.id);
    if (!id || typeof comment?.node_id !== "string" || comment.node_id.trim() === "") {
      throw new V2RuntimeFailure(
        `Review request ${id || "<unknown>"} has no exact GraphQL node identity`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    return {
      id,
      nodeId: comment.node_id,
      reactions: [],
      reactionIds: new Set(),
      seenCursors: new Set(),
      expectedTotalCount: null,
      cursor: null,
    };
  });
  const reactionsByCommentId = new Map(
    states.map((state) => [state.id, state.reactions]),
  );
  const seenReactionIdentities = new Map();
  let officialActorIdentityPromise = null;
  let pending = states.map((state) => ({ state, cursor: null }));

  while (pending.length > 0) {
    const current = pending;
    pending = [];
    for (let offset = 0; offset < current.length; offset += V2_REACTION_BATCH_SIZE) {
      const batch = current.slice(offset, offset + V2_REACTION_BATCH_SIZE);
      const { query, variables } = buildV2RequestReactionQuery(batch);
      const { data } = await client.request(
        "POST",
        "/graphql",
        { query, variables },
        { budget, safeRead: true },
      );
      const label = "batched review-request reactions";
      let pageBudgetError = null;
      try {
        budget.consumePage(label);
      } catch (error) {
        if (budget.pages <= budget.maxPages) throw error;
        pageBudgetError = error;
      }

      const graphData = isPlainRecord(data?.data) ? data.data : null;
      let responseError = null;

      for (let index = 0; index < batch.length; index += 1) {
        const { state, cursor } = batch[index];
        const node = graphData?.[`comment${index}`];
        try {
          requireV2GraphQlReactionCommentBinding(node, state, config);
        } catch (error) {
          responseError ??= error;
          continue;
        }

        const connection = node.reactions;
        const nodes = Array.isArray(connection?.nodes)
          ? connection.nodes
          : null;
        if (nodes) {
          for (const rawReaction of nodes.slice(0, V2_REACTION_PAGE_SIZE)) {
            let reaction;
            try {
              reaction = await normalizeV2GraphQlReaction(
                rawReaction,
                () => {
                  officialActorIdentityPromise ??=
                    loadV2OfficialReactionActorIdentity(client, config, budget);
                  return officialActorIdentityPromise;
                },
              );
              observeV2BatchedReaction(
                reaction,
                state.id,
                seenReactionIdentities,
                observedIssueCommentEdits,
                {
                  ignoreAttestedPriorRequestHistory:
                    isV2AttestedPriorRequestReaction(
                      state.id,
                      reaction,
                      headCleanRecovery,
                    ),
                },
              );
              const reactionId = canonicalPositiveId(reaction.id);
              if (state.reactionIds.has(reactionId)) {
                throw new V2RuntimeFailure(
                  `Reactions for review request ${state.id} repeated identity ${reactionId}`,
                  { recoveryCode: "wait_then_reconcile" },
                );
              }
              state.reactionIds.add(reactionId);
              state.reactions.push(reaction);
            } catch (error) {
              responseError ??= error;
              break;
            }
          }
        }

        try {
          const pagination = validateV2GraphQlReactionPage(
            connection,
            nodes,
            state,
            cursor,
            observedIssueCommentEdits,
          );
          if (pagination.nextCursor !== null) {
            pending.push({ state, cursor: pagination.nextCursor });
          } else {
            retainV2ObservedCarrierFingerprints(
              observedIssueCommentEdits,
              `reaction-rest:${state.id}`,
              state.reactions
                .filter(hasV2ProviderReactionIdentitySignal)
                .filter((reaction) =>
                  !isV2AttestedPriorRequestReaction(
                    state.id,
                    reaction,
                    headCleanRecovery,
                  )
                )
                .map((reaction) => [
                  canonicalPositiveId(reaction.id),
                  canonicalJson(fingerprintReaction(reaction)),
                ]),
            );
          }
        } catch (error) {
          responseError ??= error;
        }
      }

      let visibleObjects = 0;
      if (graphData) {
        for (let index = 0; index < batch.length; index += 1) {
          const node = graphData[`comment${index}`];
          if (!isPlainRecord(node)) continue;
          visibleObjects += 3;
          if (isPlainRecord(node.reactions)) visibleObjects += 1;
          if (Array.isArray(node.reactions?.nodes)) {
            for (const reaction of node.reactions.nodes) {
              visibleObjects += 1;
              if (isPlainRecord(reaction?.user)) visibleObjects += 1;
            }
          }
        }
      }
      let objectBudgetError = null;
      try {
        budget.consumeObjects(visibleObjects, label);
      } catch (error) {
        objectBudgetError = error;
      }

      if (pageBudgetError) throw pageBudgetError;
      if (objectBudgetError) throw objectBudgetError;

      if (
        !isPlainRecord(data) ||
        (data.errors !== undefined &&
          (!Array.isArray(data.errors) || data.errors.length > 0)) ||
        !graphData
      ) {
        responseError ??= new V2RuntimeFailure(
          "GitHub GraphQL batched reaction response was incomplete or inconsistent",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      if (responseError) throw responseError;
    }
  }

  return [...reactionsByCommentId];
}

function buildV2RequestReactionQuery(batch) {
  const definitions = [];
  const variables = {};
  const selections = batch.map(({ state, cursor }, index) => {
    definitions.push(`$nodeId${index}: ID!`);
    definitions.push(`$reactionCursor${index}: String`);
    variables[`nodeId${index}`] = state.nodeId;
    variables[`reactionCursor${index}`] = cursor;
    return `
      comment${index}: node(id: $nodeId${index}) {
        __typename
        ... on IssueComment {
          id
          databaseId: fullDatabaseId
          pullRequest {
            number
            repository { databaseId nameWithOwner }
          }
          reactions(first: ${V2_REACTION_PAGE_SIZE}, after: $reactionCursor${index}) {
            totalCount
            nodes {
              databaseId
              content
              createdAt
              user { __typename databaseId login }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    `;
  });
  return {
    query: `query CodexReviewGateRequestReactions(${definitions.join(", ")}) {
      ${selections.join("\n")}
    }`,
    variables,
  };
}

function requireV2GraphQlReactionCommentBinding(node, state, config) {
  const repository = node?.pullRequest?.repository;
  if (
    !isPlainRecord(node) ||
    node.__typename !== "IssueComment" ||
    node.id !== state.nodeId ||
    canonicalPositiveId(node.databaseId) !== state.id ||
    !isPlainRecord(node.pullRequest) ||
    node.pullRequest.number !== config.prNumber ||
    !isPlainRecord(repository) ||
    canonicalPositiveId(repository.databaseId) !==
      canonicalPositiveId(config.repositoryId) ||
    !sameV2GraphQlRepositoryName(repository.nameWithOwner, config.repository)
  ) {
    throw new V2RuntimeFailure(
      `GraphQL reaction node for review request ${state.id} did not match its exact issue-comment, repository, and pull-request identity`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
}

async function normalizeV2GraphQlReaction(
  value,
  loadOfficialActorIdentity,
) {
  const contentByGraphQlValue = {
    CONFUSED: "confused",
    EYES: "eyes",
    HEART: "heart",
    HOORAY: "hooray",
    LAUGH: "laugh",
    ROCKET: "rocket",
    THUMBS_DOWN: "-1",
    THUMBS_UP: "+1",
  };
  const id = canonicalPositiveId(value?.databaseId);
  const content = contentByGraphQlValue[value?.content];
  const actor = value?.user;
  if (
    !isPlainRecord(value) ||
    !id ||
    !content ||
    !isCanonicalUtcTimestamp(value.createdAt) ||
    !isPlainRecord(actor) ||
    typeof actor.login !== "string" ||
    actor.login.trim() === "" ||
    (actor.__typename !== "User" && actor.__typename !== "Bot")
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL reaction node was incomplete or inconsistent",
      { recoveryCode: "wait_then_reconcile" },
    );
  }

  // GraphQL's `User` type can include bots, so only the independently bound
  // official account receives Bot provenance in the REST-shaped record.
  let actorType = "User";
  if (actor.login === OFFICIAL_CODEX_BOT_LOGIN) {
    const officialIdentity = await loadOfficialActorIdentity();
    if (canonicalPositiveId(actor.databaseId) !== officialIdentity.id) {
      throw new V2RuntimeFailure(
        "GraphQL Codex reaction author did not match the exact REST bot account identity",
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    actorType = officialIdentity.type;
  }

  return {
    id,
    content,
    created_at: value.createdAt,
    user: { login: actor.login, type: actorType },
  };
}

async function loadV2OfficialReactionActorIdentity(client, config, budget) {
  const { data } = await client.request(
    "GET",
    `/users/${encodeURIComponent(OFFICIAL_CODEX_BOT_LOGIN)}`,
    undefined,
    { budget, safeRead: true },
  );
  budget.consumeObjects(1, "official Codex reaction account identity");
  const id = canonicalPositiveId(data?.id);
  if (
    !isPlainRecord(data) ||
    !id ||
    data.login !== OFFICIAL_CODEX_BOT_LOGIN ||
    data.type !== "Bot"
  ) {
    throw new V2RuntimeFailure(
      "REST official Codex reaction account identity was incomplete or inconsistent",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return { id, login: data.login, type: data.type };
}

function observeV2BatchedReaction(
  reaction,
  requestId,
  seenReactionIdentities,
  observedIssueCommentEdits,
  { ignoreAttestedPriorRequestHistory = false } = {},
) {
  const reactionId = canonicalPositiveId(reaction.id);
  const officialIdentity = reaction?.user?.login === OFFICIAL_CODEX_BOT_LOGIN;
  const previousWasOfficial = seenReactionIdentities.get(reactionId);
  if (
    previousWasOfficial !== undefined &&
    (officialIdentity || previousWasOfficial)
  ) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      `review-request reactions repeated official Codex identity ${reactionId}`,
    );
  }
  seenReactionIdentities.set(
    reactionId,
    Boolean(previousWasOfficial) || officialIdentity,
  );
  if (ignoreAttestedPriorRequestHistory) return;
  rememberV2ObservedCarrierFingerprint(
    observedIssueCommentEdits,
    "reaction-identity",
    reactionId,
    canonicalJson({ requestId, reaction: fingerprintReaction(reaction) }),
  );
  if (!hasV2ProviderReactionIdentitySignal(reaction)) return;
  rememberV2ObservedCarrierFingerprint(
    observedIssueCommentEdits,
    `reaction-rest:${requestId}`,
    reactionId,
    canonicalJson(fingerprintReaction(reaction)),
  );
}

function validateV2GraphQlReactionPage(
  connection,
  nodes,
  state,
  cursor,
  observedIssueCommentEdits,
) {
  const pageInfo = connection?.pageInfo;
  if (
    !isPlainRecord(connection) ||
    !isNonNegativeSafeInteger(connection.totalCount) ||
    !Array.isArray(nodes) ||
    nodes.length > V2_REACTION_PAGE_SIZE ||
    !isPlainRecord(pageInfo) ||
    typeof pageInfo.hasNextPage !== "boolean" ||
    !(pageInfo.endCursor === null ||
      (typeof pageInfo.endCursor === "string" && pageInfo.endCursor.trim() !== ""))
  ) {
    throw new V2RuntimeFailure(
      `GraphQL reactions for review request ${state.id} were incomplete or inconsistent`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  if (state.expectedTotalCount === null) {
    state.expectedTotalCount = connection.totalCount;
  } else if (connection.totalCount !== state.expectedTotalCount) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      `GraphQL reaction total count changed while paging review request ${state.id}`,
    );
  }
  const previousCount = state.reactions.length - nodes.length;
  if (
    previousCount < 0 ||
    nodes.length > state.expectedTotalCount - previousCount
  ) {
    throw new V2RuntimeFailure(
      `GraphQL reaction page exceeded the total count for review request ${state.id}`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  const needsNextPage = state.reactions.length < state.expectedTotalCount;
  if (pageInfo.hasNextPage !== needsNextPage) {
    throw new V2RuntimeFailure(
      `GraphQL reaction pagination was incomplete for review request ${state.id}`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  if (!pageInfo.hasNextPage) {
    if (state.reactions.length !== state.expectedTotalCount) {
      throw new V2RuntimeFailure(
        `GraphQL reaction inventory was incomplete for review request ${state.id}`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    return { nextCursor: null };
  }
  const nextCursor = pageInfo.endCursor;
  if (nextCursor === cursor || state.seenCursors.has(nextCursor)) {
    throw new V2RuntimeFailure(
      `GraphQL reaction pagination repeated a cursor for review request ${state.id}`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  state.seenCursors.add(nextCursor);
  state.cursor = nextCursor;
  return { nextCursor };
}

function reduceV2Evidence({
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  baseEpoch,
  requests,
  requestBoundaries,
  requestErrors,
  requestReactions,
  requestReactionInventoryErrors = null,
  artifacts,
  providerErrors,
  deletedCommentEvents,
  headCleanRecovery,
  verifierRunCreatedMs,
}) {
  const deletedBoundaries = (deletedCommentEvents ?? []).map(v2DeletedCommentBoundary);
  const scopedErrors = [
    ...(requestErrors ?? []),
    ...(providerErrors ?? []),
    ...(deletedCommentEvents ?? []).map((event) => ({
      message:
        `Deleted comment event ${event.id} has no recoverable body history and may hide a ` +
        `provider-triggering review request`,
      createdAt: event.createdAt,
    })),
  ]
    .map(normalizeV2EvidenceError);
  const blockingErrors = [];
  let indeterminate = scopedErrors.length;
  const authorizedScope = selectCurrentV2RequestGenerations({
    headSha,
    baseSha,
    baseRef,
    baseRepositoryId,
    baseEpoch,
    requests,
    headCleanRecovery,
  });
  const {
    baseEpochMs,
    generationRequests,
  } = authorizedScope;
  const boundaryScope = selectV2PhysicalRequestBoundaries({
    headSha,
    baseEpoch,
    requests: [...(requestBoundaries ?? []), ...deletedBoundaries],
  });
  const requestEpoch = selectLatestV2RequestEpoch(generationRequests);
  const selectedHeadRecoveryRequest =
    headCleanRecovery?.kind === "current-head-attestation" &&
    requestEpoch.selected?.id === headCleanRecovery.requestId;
  if (requestEpoch.error) {
    blockingErrors.push(requestEpoch.error);
    indeterminate += 1;
  }
  const reactionEvidence = buildV2ReactionCleanArtifacts(
    requestEpoch.selected?.headBound === true ? [requestEpoch.selected] : [],
    requestReactions,
  );
  const allArtifacts = [...(artifacts ?? []), ...reactionEvidence.artifacts];
  const reactionErrors = [...new Set([
    ...reactionEvidence.errors,
    ...(requestReactionInventoryErrors ??
      findV2GlobalReactionInventoryErrors(requestReactions)),
  ])];
  blockingErrors.push(...reactionErrors);
  indeterminate += reactionErrors.length;

  const currentArtifacts = [];
  const currentHeadTerminalArtifacts = [];
  const historicalArtifacts = [];
  const progressArtifacts = [];
  const knownProviderFailures = [];
  const unboundProviderActivities = (deletedCommentEvents ?? []).map((event) => ({
    source: "comment-deleted-event",
    id: event.id,
    carrierCreatedAt: event.createdAt,
    revisionAt: event.createdAt,
    activityKind: "deleted-comment-unknown-history",
  })).concat(
    (providerErrors ?? [])
      .map((error) => error?.activity)
      .filter((activity) => isPlainRecord(activity)),
  );
  for (const artifact of allArtifacts) {
    const artifactHead = String(
      artifact.resolvedHeadSha || artifact.headSha || "",
    ).toLowerCase();
    if (
      artifact.source !== "request-reaction" &&
      (
        artifact.kind === "malformed" ||
        artifact.kind === "provider-failure" ||
        Boolean(artifact.orderingError) ||
        Boolean(artifact.resolutionError) ||
        (
          (artifact.kind === "clean" || artifact.kind === "finding") &&
          !FULL_SHA.test(artifactHead)
        ) ||
        (
          artifact.source === "issue-comment" &&
          artifact.edited === true &&
          (artifact.kind === "clean" || artifact.kind === "finding")
        )
      )
    ) {
      unboundProviderActivities.push({
        source: artifact.source,
        id: artifact.id,
        carrierCreatedAt: artifact.carrierCreatedAt || artifact.createdAt,
        revisionAt: artifact.revisionAt || artifact.createdAt,
        activityKind: artifact.kind === "provider-failure"
          ? "known-provider-service-failure"
          : "unbound-provider-carrier",
      });
    }
    if (
      artifact.source === "issue-comment" &&
      artifact.edited === true &&
      (artifact.kind === "clean" || artifact.kind === "finding")
    ) {
      scopedErrors.push(normalizeV2EvidenceError({
        message:
          `Edited Codex ${artifact.kind} issue-comment ${artifact.id} has unobservable prior ` +
          `body history and cannot provide positive terminal authority`,
        createdAt: artifact.createdAt,
      }));
      indeterminate += 1;
      continue;
    }
    if (artifact.kind === "malformed") {
      scopedErrors.push(normalizeV2EvidenceError({
        message: artifact.reason ||
          `Codex artifact ${artifact.source}:${artifact.id} is malformed`,
        createdAt: artifact.createdAt,
        recoveryProvenance:
          artifact.source === "issue-comment" &&
          artifact.edited !== true &&
          !artifact.orderingError &&
          !artifact.resolutionError
            ? artifact.recoveryProvenance
            : null,
      }));
      indeterminate += 1;
      continue;
    }
    if (artifact.kind === "provider-failure") {
      if (artifact.edited === true || artifact.orderingError || artifact.resolutionError) {
        const detail = artifact.orderingError || artifact.resolutionError ||
          "the comment was edited and its prior body is unobservable";
        blockingErrors.push(
          `Codex provider service failure issue-comment ${artifact.id} ${detail}; ` +
            "it cannot be used as a recovery witness",
        );
        indeterminate += 1;
      } else {
        knownProviderFailures.push(normalizeV2EvidenceError({
          message:
            `Recognized Codex provider service failure issue-comment ${artifact.id} ` +
            "requires a later eligible current-head request and trusted current-head clean",
          createdAt: artifact.createdAt,
        }));
      }
      continue;
    }
    if (artifact.orderingError) {
      scopedErrors.push(normalizeV2EvidenceError({
        message: artifact.orderingError,
        createdAt: artifact.createdAt,
      }));
      indeterminate += 1;
      continue;
    }
    if (artifact.kind === "pending" || artifact.auditOnly) {
      if (artifact.kind === "pending" && artifact.pendingKind === "progress") {
        progressArtifacts.push(artifact);
      }
      continue;
    }
    if (artifact.resolutionError) {
      scopedErrors.push(normalizeV2EvidenceError({
        message: artifact.resolutionError,
        createdAt: artifact.createdAt,
      }));
      indeterminate += 1;
      continue;
    }
    if (!FULL_SHA.test(artifactHead)) {
      scopedErrors.push(normalizeV2EvidenceError({
        message: artifact.resolutionError ||
          `Codex artifact ${artifact.source}:${artifact.id} has no unambiguous commit binding`,
        createdAt: artifact.createdAt,
      }));
      indeterminate += 1;
      continue;
    }
    if (artifactHead === headSha) {
      currentHeadTerminalArtifacts.push({ ...artifact, headSha: artifactHead });
      if (
        artifact.kind === "clean" &&
        (
          requestEpoch.error ||
          (
            requestEpoch.selected &&
            Date.parse(artifact.createdAt) <= requestEpoch.selected.revisionMs
          )
        )
      ) {
        continue;
      }
      currentArtifacts.push({ ...artifact, headSha: artifactHead });
    } else {
      historicalArtifacts.push({ ...artifact, headSha: artifactHead });
    }
  }

  currentArtifacts.sort(compareTerminalArtifactsNewestFirst);
  currentHeadTerminalArtifacts.sort(compareTerminalArtifactsNewestFirst);
  const directCurrentHeadClean = selectV2DirectCurrentHeadClean({
    providerArtifacts: currentHeadTerminalArtifacts,
    headSha,
    baseEpoch,
  });
  const scopedProgressArtifacts = scopeV2ProgressArtifactsToCurrentHead({
    headSha,
    progressArtifacts,
  });
  const hasPendingProviderReview = scopedProgressArtifacts.some((artifact) =>
    artifact.source === "pull-request-review" &&
    artifact.kind === "pending" &&
    artifact.pendingKind === "progress"
  );
  const providerActivityArtifacts = [
    ...scopedProgressArtifacts,
    ...unboundProviderActivities,
  ];
  const generationLineage = buildV2GenerationLineage({
    currentRequests: boundaryScope.currentRequests,
    // Mutable aggregate state is head authority only, never a request receipt.
    currentArtifacts: currentHeadTerminalArtifacts.filter((artifact) =>
      artifact.source !== "native-review-state"
    ),
    requestReactions,
    providerActivityArtifacts,
    livenessFloorMs: baseEpochMs,
    allowProviderTerminalFirstGapClosure: baseEpochMs === null,
  });
  generationLineage.headCleanRecovery = headCleanRecovery;
  const sameTimeConflicts = findCrossChannelTimestampConflicts(currentArtifacts);
  for (const conflict of sameTimeConflicts) {
    scopedErrors.push(normalizeV2EvidenceError(conflict));
    indeterminate += 1;
  }
  const hasPreRunCurrentHeadClean = currentHeadTerminalArtifacts.some((artifact) =>
    artifact.kind === "clean" &&
    artifact.source === "issue-comment" &&
    Number.isFinite(verifierRunCreatedMs) &&
    Date.parse(artifact.createdAt) <= verifierRunCreatedMs
  );
  const priorDirectCurrentHeadClean = baseEpochMs === null
    ? null
    : selectV2DirectCurrentHeadClean({
      providerArtifacts: currentHeadTerminalArtifacts,
      headSha,
      baseEpoch: null,
    });
  const hasPreEpochCurrentHeadClean = priorDirectCurrentHeadClean !== null &&
    Date.parse(priorDirectCurrentHeadClean.createdAt) <= baseEpochMs;
  const selectedHeadRecoveryClean = (artifact) =>
    selectedHeadRecoveryRequest &&
    artifact.source === "issue-comment" &&
    String(artifact.id) === String(headCleanRecovery.cleanId);
  const positiveCleans = currentArtifacts.filter((artifact) =>
    artifact.kind === "clean" &&
    artifact.source !== "native-review-state" &&
    (
      artifact.source !== "issue-comment" ||
      !Number.isFinite(verifierRunCreatedMs) ||
      Date.parse(artifact.createdAt) > verifierRunCreatedMs
    ) &&
    (
      artifact.source === "request-reaction" ||
      selectedHeadRecoveryClean(artifact) ||
      !hasPreRunCurrentHeadClean ||
      requestEpoch.selected?.revisionMs > verifierRunCreatedMs
    ) &&
    (
      baseEpochMs === null ||
      selectedHeadRecoveryClean(artifact) ||
      (
        artifact.source === "request-reaction" &&
        requestEpoch.selected?.headBound === true &&
        artifact.requestId === requestEpoch.selected.id
      )
    )
  );
  const hasUnattributableEpochTerminalClean = baseEpochMs !== null &&
    currentArtifacts.some((artifact) =>
      artifact.kind === "clean" && artifact.source !== "request-reaction" &&
      Date.parse(artifact.createdAt) > baseEpochMs &&
      !selectedHeadRecoveryClean(artifact) &&
      String(artifact.id) !== String(directCurrentHeadClean?.id)
    );
  const directSelectedGenerationClean = positiveCleans.find((artifact) =>
    artifact.source === "request-reaction" &&
    artifact.requestId === requestEpoch.selected?.id
  );
  const cleanCandidates = directSelectedGenerationClean
    ? [
        directSelectedGenerationClean,
        ...positiveCleans.filter((artifact) => artifact !== directSelectedGenerationClean),
      ]
    : positiveCleans;
  let selectedClean = directCurrentHeadClean;
  let cleanBlockedByLiveness = false;
  let firstCleanLineageError = null;
  for (const candidate of cleanCandidates) {
    if (selectedClean) break;
    const lineageError = requestEpoch.selected
      ? v2CleanLineageError({
          clean: candidate,
          generation: requestEpoch.selected,
          generationLineage,
        })
      : null;
    if (lineageError) {
      firstCleanLineageError ??= lineageError;
      continue;
    }
    const livenessBlocked = requestEpoch.selected
      ? !isV2QualifyingCleanForGeneration(
          candidate,
          requestEpoch.selected,
          requestReactions,
          generationLineage,
        )
      : false;
    if (livenessBlocked) {
      cleanBlockedByLiveness = true;
      continue;
    }
    selectedClean = candidate;
    break;
  }
  if (!selectedClean && firstCleanLineageError) {
    blockingErrors.push(firstCleanLineageError);
    indeterminate += 1;
  }
  if (cleanCandidates.length === 0) {
    cleanBlockedByLiveness = reactionEvidence.livenessVetoed;
  }
  const providerFindings = currentArtifacts.filter((artifact) => artifact.kind === "finding");
  for (const error of scopedErrors) {
    const directHashlessCleanSupersession =
      error.recoveryProvenance === CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE &&
      directCurrentHeadClean !== null &&
      Number.isFinite(error.createdMs) &&
      Date.parse(directCurrentHeadClean.createdAt) > error.createdMs;
    if (!directHashlessCleanSupersession && !findV2SupersedingGenerationClean({
      evidenceMs: error.createdMs,
      currentRequests: generationRequests,
      currentCleans: positiveCleans,
      requestReactions,
      generationLineage,
      allowHeadCleanRecovery:
        error.recoveryProvenance === CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE,
    })) {
      blockingErrors.push(error.message);
    }
  }
  let hasUnrecoveredKnownProviderFailure = false;
  for (const failure of knownProviderFailures) {
    const directCleanSupersession = directCurrentHeadClean !== null &&
      Number.isFinite(failure.createdMs) &&
      Date.parse(directCurrentHeadClean.createdAt) > failure.createdMs;
    if (!directCleanSupersession && !findV2SupersedingGenerationClean({
      evidenceMs: failure.createdMs,
      currentRequests: generationRequests,
      currentCleans: positiveCleans,
      requestReactions,
      generationLineage,
      allowHeadCleanRecovery: true,
    })) {
      blockingErrors.push(failure.message);
      indeterminate += 1;
      hasUnrecoveredKnownProviderFailure = true;
    }
  }
  const unresolvedFindings = [];
  const resolvedFindings = [];
  for (const finding of providerFindings) {
    const findingMs = Date.parse(finding.createdAt);
    const supersession = findV2SupersedingGenerationClean({
      evidenceMs: findingMs,
      evidenceHeadSha: finding.headSha,
      currentRequests: generationRequests,
      currentCleans: positiveCleans,
      requestReactions,
      generationLineage,
    });
    if (supersession) {
      resolvedFindings.push(finding);
    } else {
      unresolvedFindings.push(finding);
    }
  }
  const counts = {
    unresolved: unresolvedFindings.reduce(
        (total, artifact) => total + normalizedV2FindingCount(artifact),
        0,
      ),
    resolved: resolvedFindings.reduce(
      (total, artifact) => total + normalizedV2FindingCount(artifact),
      0,
    ),
    historical: historicalArtifacts
      .filter((artifact) => artifact.kind === "finding")
      .reduce((total, artifact) => total + normalizedV2FindingCount(artifact), 0),
    indeterminate,
  };
  const reviewThreads = { status: "not_read" };
  const latestPhysicalBoundary = generationLineage.generations.at(-1) ?? null;
  const latestBoundaryCannotBeContinued = latestPhysicalBoundary !== null &&
    latestPhysicalBoundary.authorized !== true &&
    latestPhysicalBoundary.physicalOnlyReason !== "post-run-unconfirmed-review-request";
  const headAttestedRecoveryActive = selectedHeadRecoveryRequest &&
    generationLineage.headCleanRecovery?.kind === "current-head-attestation";
  const hasUnrecoverableProviderHistory =
    (deletedCommentEvents ?? []).length > 0 ||
    (providerErrors ?? []).length > 0 ||
    (artifacts ?? []).some((artifact) =>
      artifact?.source === "issue-comment" &&
      artifact.edited === true &&
      ["clean", "finding", "provider-failure", "malformed"].includes(artifact.kind)
    );
  const requiresReplacementPr = hasUnrecoverableProviderHistory &&
    !headAttestedRecoveryActive && (
    generationLineage.gapClosures.some((closure) => closure === null) ||
    latestBoundaryCannotBeContinued
  );
  const waitingForPostRunClean =
    latestPhysicalBoundary?.physicalOnlyReason === "post-run-unconfirmed-review-request" &&
    generationLineage.gapClosures.every((closure) => closure !== null);

  let decision;
  if (counts.unresolved > 0) {
    const sample = unresolvedFindings[0]?.samples?.[0] || null;
    decision = {
      gateOutcome: "failure",
      reason:
        `Codex reported ${counts.unresolved} unresolved finding(s) on the current head` +
        (sample ? `; first: ${oneLine(sample, "finding")}` : "") +
        (blockingErrors.length > 0
          ? `; evidence warning: ${oneLine(blockingErrors[0], "invalid evidence")}`
          : ""),
      recoveryCode: "fix_findings",
    };
  } else if (blockingErrors.length > 0) {
    decision = {
      gateOutcome: "pending",
      reason:
        `Codex evidence is invalid or incomplete: ` +
        `${oneLine(blockingErrors[0], "unknown error")}`,
      recoveryCode: "request_clean_generation",
    };
  } else if (hasPendingProviderReview) {
    decision = {
      gateOutcome: "pending",
      reason: "An official Codex pull-request review remains pending",
      recoveryCode: "wait_provider",
    };
  } else if (hasUnattributableEpochTerminalClean) {
    decision = {
      gateOutcome: "pending",
      reason:
        "A current-head Codex terminal clean exists after the base epoch, but it cannot be " +
        "attributed to the latest exact head/base-bound canonical request; obtain a qualifying " +
        "Codex +1 reaction on that request, then run manual reconcile",
      recoveryCode: "request_clean_generation",
    };
  } else if (hasPreEpochCurrentHeadClean) {
    decision = {
      gateOutcome: "pending",
      reason:
        "The latest current-head Codex clean predates the latest base retarget epoch; " +
        "obtain a terminal clean strictly newer than base epoch, then reconcile",
      recoveryCode: "request_clean_generation",
    };
  } else if (cleanBlockedByLiveness) {
    decision = {
      gateOutcome: "pending",
      reason: "Codex activity at or after the latest clean evidence indicates review is still in progress",
      recoveryCode: "wait_provider",
    };
  } else if (
    selectedClean &&
    (directCurrentHeadClean || requestEpoch.selected)
  ) {
    decision = {
      gateOutcome: "success",
      reason:
        `Stable current-head Codex clean evidence from ${selectedClean.source} ${selectedClean.id}` +
        (selectedClean.nativeCompletedAt
          ? `; completed ${selectedClean.nativeCompletedAt}, corroborated by an official PR thumbs-up`
          : ""),
      recoveryCode: "none",
    };
  } else if (waitingForPostRunClean) {
    decision = {
      gateOutcome: "pending",
      reason:
        "A new @codex review request exists after this verifier run, but no qualifying " +
        "new current-head terminal clean follows it; wait for Codex, then reconcile",
      recoveryCode: "wait_provider",
    };
  } else if (hasPreRunCurrentHeadClean) {
    decision = {
      gateOutcome: "pending",
      reason:
        "The current-head Codex clean predates this verifier run; post a new independent " +
        "@codex review comment, wait for a new current-head terminal clean, then reconcile",
      recoveryCode: "request_clean_generation",
    };
  } else {
    decision = {
      gateOutcome: "pending",
      reason: "No complete Codex terminal result is bound to the current head",
      recoveryCode: "wait_provider",
    };
  }
  decision.requiresReplacementPr = requiresReplacementPr;
  // This changes recovery guidance, never the verdict. Request-only lineage
  // errors need not be rebuilt when a future exact-head clean can avoid them;
  // incomplete provider history and provider errors retain their strict paths.
  if (
    decision.gateOutcome !== "success" &&
    !hasUnrecoverableProviderHistory &&
    scopedErrors.length === 0 &&
    !hasUnrecoveredKnownProviderFailure
  ) {
    decision.requiresReplacementPr = false;
    if (["request_clean_generation", "wait_provider"].includes(decision.recoveryCode)) {
      decision.headCleanRecoveryAction = "current-head";
    } else if (decision.recoveryCode === "fix_findings") {
      decision.headCleanRecoveryAction = "current-head";
    }
  }
  // Keep the legacy request-bound guidance only for cases that still require
  // it after the preferred current-head recovery path above was considered.
  if (
    decision.gateOutcome === "pending" &&
    decision.requiresReplacementPr === true &&
    baseEpochMs === null &&
    Number.isFinite(verifierRunCreatedMs) &&
    scopedErrors.length === 0 &&
    reactionErrors.length === 0 &&
    !requestEpoch.error &&
    boundaryScope.currentRequests.every((boundary) =>
      Number.isFinite(boundary.revisionMs) &&
      boundary.comment !== null &&
      isCanonicalUtcTimestamp(boundary.comment?.created_at) &&
      boundary.comment.created_at === boundary.comment.updated_at &&
      !hasV2ObservedIssueCommentEdit(boundary.comment) &&
      (
        boundary.authorized === true ||
        boundary.physicalOnlyReason === "post-run-unconfirmed-review-request"
      )
    )
  ) {
    decision.requiresReplacementPr = false;
    const latestBoundaryHasTerminal = latestPhysicalBoundary !== null &&
      positiveCleans.some((clean) =>
        Date.parse(clean.createdAt) > latestPhysicalBoundary.revisionMs
      );
    decision.headCleanRecoveryAction =
      latestPhysicalBoundary?.revisionMs > verifierRunCreatedMs &&
        !latestBoundaryHasTerminal
        ? "wait"
        : "request";
  }
  if (
    decision.gateOutcome === "pending" &&
    decision.recoveryCode === "request_clean_generation" &&
    hasUnrecoveredKnownProviderFailure
  ) {
    decision.requiresReplacementPr = false;
    decision.headCleanRecoveryAction = "request";
  }
  const currentGeneration = requestEpoch.selected ?? null;
  const carrierDiagnostics = (artifacts ?? [])
    .filter((artifact) =>
      artifact?.source === "issue-comment" &&
      artifact.kind === "malformed" &&
      isPlainRecord(artifact.parseDiagnostics)
    )
    .map((artifact) => ({
      source: artifact.source,
      id: artifact.id,
      htmlUrl: artifact.htmlUrl,
      revisionAt: artifact.revisionAt || artifact.createdAt,
      parseDiagnostics: artifact.parseDiagnostics,
      resolvedHeadSha: artifact.resolvedHeadSha || artifact.headSha || null,
      resolutionError: Boolean(artifact.resolutionError),
      currentHeadSha: headSha,
      requestSelection: {
        currentGenerationCount: generationRequests.length,
        selectedRequestId: currentGeneration?.id || null,
        selected: Boolean(currentGeneration),
      },
    }));
  return { counts, reviewThreads, decision, carrierDiagnostics, baseEpoch };
}

function selectCurrentV2RequestGenerations({
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  baseEpoch,
  requests,
  headCleanRecovery,
}) {
  const baseEpochMs = baseEpoch?.event && isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  const currentRequests = (requests ?? []).filter((request) => {
    if (!Number.isFinite(request.revisionMs)) return false;
    if (baseEpochMs !== null && request.revisionMs <= baseEpochMs) return false;
    if (request.headBound !== true) return true;
    return request.binding.headSha === headSha &&
      request.binding.baseSha === baseSha &&
      request.binding.baseRef === baseRef &&
      request.binding.baseRepositoryId === baseRepositoryId;
  });
  const generationRequests = baseEpochMs === null
    ? currentRequests
    : currentRequests.filter((request) =>
        request.headBound === true ||
        (
          headCleanRecovery?.kind === "current-head-attestation" &&
          request.id === headCleanRecovery.requestId &&
          request.revisionMs > headCleanRecovery.recoveryFloorMs
        )
      );
  return { baseEpochMs, currentRequests, generationRequests };
}

function selectV2PhysicalRequestBoundaries({
  headSha,
  baseEpoch,
  requests,
}) {
  const baseEpochMs = baseEpoch?.event && isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  const currentRequests = (requests ?? []).filter((request) => {
    if (!Number.isFinite(request.revisionMs)) return false;
    if (baseEpochMs !== null && request.revisionMs < baseEpochMs) return false;
    return isV2CurrentHeadPhysicalBoundary(request, headSha);
  });
  return { baseEpochMs, currentRequests };
}

function isV2CurrentHeadPhysicalBoundary(request, headSha) {
  // A full canonical head binding establishes scope. Retain every unbound
  // boundary fail-closed, but a boundary explicitly bound to another full head
  // cannot compete in current-head lineage or terminal-receipt reduction.
  if (request?.headBound !== true) return true;
  return request.binding?.headSha === headSha;
}

function selectV2ReactionInventoryRequests({
  headSha,
  baseEpoch,
  requests,
  authorizedRequests,
}) {
  const authorizedIds = new Set((authorizedRequests ?? []).map((request) => request.id));
  const baseEpochMs = baseEpoch?.event && isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  return (requests ?? []).filter((request) => {
    if (!Number.isFinite(request.revisionMs)) return false;
    if (
      !authorizedIds.has(request.id) &&
      !(baseEpochMs !== null && request.revisionMs < baseEpochMs)
    ) {
      return false;
    }
    if (request.headBound !== true) return true;
    return request.binding?.headSha === headSha;
  });
}

function confirmV2DefaultAnyRequestCandidates({
  authorized,
  boundaries,
  physicalBoundaries,
  baseEpoch,
  requestReactions,
  providerArtifacts,
  opaqueTopLevelProviderActivities,
  providerErrors,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  repositoryId,
  prNumber,
  verifierRunCreatedMs,
}) {
  const confirmedIds = new Set();
  const receiptBoundaryIds = new Set();
  const suppressedBoundaryIds = new Set();
  const duplicateCohort = selectV2DefaultAnyDuplicateCohortClosure({
    physicalBoundaries,
    baseEpoch,
    requestReactions,
    providerArtifacts,
    opaqueTopLevelProviderActivities,
    providerErrors,
    headSha,
    baseSha,
    baseRef,
    baseRepositoryId,
  });
  if (duplicateCohort) {
    for (const id of duplicateCohort.confirmedIds) confirmedIds.add(id);
    for (const id of duplicateCohort.suppressedBoundaryIds) {
      suppressedBoundaryIds.add(id);
    }
  }
  for (const request of authorized ?? []) {
    if (request?.requiresProviderConfirmation !== true) {
      confirmedIds.add(request.id);
      continue;
    }
    if (!Number.isFinite(request.revisionMs)) continue;
    if (hasV2DirectProviderReactionAfterRequest(request, requestReactions)) {
      confirmedIds.add(request.id);
      continue;
    }
    const receipts = (providerArtifacts ?? []).filter((artifact) =>
      isV2TerminalCleanReceiptForDefaultAnyRequest(artifact, request, headSha)
    );
    if (receipts.length === 0) continue;
    receiptBoundaryIds.add(request.id);
    if (receipts.some((receipt) =>
      isV2UnambiguousTerminalCleanReceiptForDefaultAnyRequest({
        request,
        receipt,
        baseEpoch,
        physicalBoundaries,
      })
    )) {
      confirmedIds.add(request.id);
    }
  }
  const recoveryInputs = {
    authorized,
    physicalBoundaries,
    baseEpoch,
    requestReactions,
    providerArtifacts,
    providerErrors,
    opaqueTopLevelProviderActivities,
    confirmedIds,
    headSha,
    baseSha,
    baseRef,
    baseRepositoryId,
    repositoryId,
    prNumber,
    verifierRunCreatedMs,
  };
  const headCleanRecovery = selectV2CurrentHeadCleanRecovery(recoveryInputs);
  if (headCleanRecovery) confirmedIds.add(headCleanRecovery.requestId);
  const include = (request) =>
    request?.requiresProviderConfirmation !== true || confirmedIds.has(request.id);
  return {
    headCleanRecovery,
    authorized: (authorized ?? []).filter(include),
    boundaries: (boundaries ?? []).flatMap((request) => {
      if (suppressedBoundaryIds.has(request?.id)) return [];
      if (include(request)) return [request];
      if (
        !receiptBoundaryIds.has(request?.id) &&
        !isV2PostRunOrdinaryPhysicalBoundary(
          request,
          physicalBoundaries,
          baseEpoch,
          verifierRunCreatedMs,
        )
      ) return [];
      return [{
        ...request,
        authorized: false,
        permission: "physical-only",
        physicalOnlyReason: receiptBoundaryIds.has(request?.id)
          ? "ambiguous-terminal-clean-receipt"
          : "post-run-unconfirmed-review-request",
      }];
    }),
  };
}

function isV2PostRunOrdinaryPhysicalBoundary(
  request,
  physicalBoundaries,
  baseEpoch,
  verifierRunCreatedMs,
) {
  return Number.isFinite(verifierRunCreatedMs) &&
    (baseEpoch?.event === null || baseEpoch?.event === undefined) &&
    Number.isFinite(request?.revisionMs) &&
    request.revisionMs > verifierRunCreatedMs &&
    (physicalBoundaries ?? []).some((prior) =>
      prior.id !== request.id &&
      Number.isFinite(prior.revisionMs) &&
      prior.revisionMs < request.revisionMs
    ) &&
    request.headBound !== true &&
    isExactV2OrdinaryReviewRequestBody(request.comment?.body) &&
    !hasV2ObservedIssueCommentEdit(request.comment);
}

function selectV2PostRunHeadCleanRecovery({
  authorized,
  physicalBoundaries,
  baseEpoch,
  providerArtifacts,
  providerErrors,
  opaqueTopLevelProviderActivities,
  confirmedIds,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  verifierRunCreatedMs,
}) {
  // A pre-run terminal can settle the first generation, but must never pass
  // the newly created verifier by itself. The second ordinary request and its
  // separate post-request clean are a narrow recovery path, not proof that
  // Codex causally attributed the latter carrier to that specific request.
  if (
    !Number.isFinite(verifierRunCreatedMs) ||
    (baseEpoch?.event !== null && baseEpoch?.event !== undefined) ||
    (providerErrors ?? []).length > 0 ||
    (physicalBoundaries ?? []).some((boundary) => !Number.isFinite(boundary?.revisionMs))
  ) {
    return null;
  }
  const physical = [...(physicalBoundaries ?? [])]
    .sort((left, right) =>
      left.revisionMs - right.revisionMs ||
      compareV2LineageBoundaryIdsAscending(left, right)
    );
  if (physical.length !== 2) return null;
  const [prior, recovery] = physical;
  const authorizedIds = new Set((authorized ?? []).map((request) => request.id));
  const comment = recovery.comment;
  if (
    !authorizedIds.has(prior.id) ||
    !confirmedIds.has(prior.id) ||
    (
      prior.headBound === true &&
      (
        prior.binding?.headSha !== headSha ||
        prior.binding?.baseSha !== baseSha ||
        prior.binding?.baseRef !== baseRef ||
        prior.binding?.baseRepositoryId !== baseRepositoryId
      )
    ) ||
    !authorizedIds.has(recovery.id) ||
    recovery.authorized !== true ||
    recovery.headBound === true ||
    recovery.binding !== null ||
    !isExactV2OrdinaryReviewRequestBody(comment?.body) ||
    comment?.user?.type !== "User" ||
    typeof comment?.user?.login !== "string" ||
    comment.user.login.trim() === "" ||
    hasV2ObservedIssueCommentEdit(comment) ||
    !isCanonicalUtcTimestamp(comment?.created_at) ||
    !isCanonicalUtcTimestamp(comment?.updated_at) ||
    Date.parse(comment.created_at) !== recovery.revisionMs ||
    Date.parse(comment.updated_at) !== recovery.revisionMs ||
    prior.revisionMs >= verifierRunCreatedMs ||
    recovery.revisionMs <= verifierRunCreatedMs
  ) {
    return null;
  }
  const receipts = (providerArtifacts ?? [])
    .filter((artifact) =>
      isV2TopLevelTerminalCleanReceiptForDefaultAnyDuplicateCohort(artifact, headSha)
    )
    .map((artifact) => ({ artifact, window: v2ProviderActivityWindow(artifact) }));
  const priorCleans = receipts.filter(({ window }) =>
    window.carrierCreatedMs > prior.revisionMs &&
    window.carrierCreatedMs <= verifierRunCreatedMs
  );
  const recoveryCleans = receipts.filter(({ window }) =>
    window.carrierCreatedMs > recovery.revisionMs
  );
  if (priorCleans.length !== 1 || recoveryCleans.length !== 1) return null;
  const priorCleanMs = priorCleans[0].window.carrierCreatedMs;
  if ((opaqueTopLevelProviderActivities ?? []).some((activity) => {
    const window = v2ProviderActivityWindow(activity);
    return !window || window.revisionMs >= priorCleanMs;
  })) {
    return null;
  }
  return {
    priorRequestId: prior.id,
    priorCleanId: priorCleans[0].artifact.id,
    priorCleanMs,
    requestId: recovery.id,
    cleanId: recoveryCleans[0].artifact.id,
  };
}

function selectV2CurrentHeadCleanRecovery({
  authorized,
  physicalBoundaries,
  baseEpoch,
  requestReactions,
  providerArtifacts,
  opaqueTopLevelProviderActivities,
  providerErrors,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
  repositoryId,
  prNumber,
  verifierRunCreatedMs,
  deferHistoryProjectionForFindings = false,
}) {
  // This witness attests the current head, not which historical request caused
  // the clean. The latest eligible request is the only request boundary it
  // authorizes; all earlier request lineage remains auditable but cannot veto
  // this head-attested clean through attribution or request-reaction liveness.
  const hasBaseEpoch = baseEpoch?.event !== null && baseEpoch?.event !== undefined;
  const baseEpochMs = hasBaseEpoch &&
    isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  const recoveryFloorMs = hasBaseEpoch
    ? Math.max(verifierRunCreatedMs, baseEpochMs ?? Number.POSITIVE_INFINITY)
    : verifierRunCreatedMs;
  if (
    !Number.isFinite(verifierRunCreatedMs) ||
    (hasBaseEpoch && baseEpochMs === null) ||
    (providerErrors ?? []).length > 0 ||
    (providerArtifacts ?? []).some((artifact) =>
      artifact?.source === "issue-comment" && artifact.edited === true
    ) ||
    (physicalBoundaries ?? []).some((boundary) =>
      !Number.isFinite(boundary?.revisionMs)
    )
  ) {
    return null;
  }
  const authorizedById = new Map((authorized ?? []).map((request) => [
    request.id,
    request,
  ]));
  const physical = [...(physicalBoundaries ?? [])]
    .filter((boundary) => isV2CurrentHeadPhysicalBoundary(boundary, headSha))
    .sort((left, right) =>
      left.revisionMs - right.revisionMs ||
      compareV2LineageBoundaryIdsAscending(left, right)
    );
  if (physical.length === 0) return null;
  const requestBoundary = physical.at(-1);
  if (
    requestBoundary.revisionMs <= recoveryFloorMs ||
    physical.filter((boundary) =>
      boundary.revisionMs === requestBoundary.revisionMs
    ).length !== 1
  ) {
    return null;
  }
  const priorBoundaries = physical.slice(0, -1);
  if (priorBoundaries.some((boundary) =>
    boundary.comment === null ||
    boundary.physicalOnlyReason === "deleted-comment-unknown-history" ||
    hasV2ObservedIssueCommentEdit(boundary.comment)
  )) {
    return null;
  }

  const isAuthorizedOrdinaryBoundary = (boundary) => {
    const request = authorizedById.get(boundary?.id);
    const comment = request?.comment;
    // User-authored request markers remain unbound ordinary boundaries. Their
    // embedded target metadata does not veto an independent exact-head clean.
    return request !== undefined &&
      request.headBound !== true &&
      request.binding === null &&
      comment?.id !== undefined &&
      (
        isExactV2OrdinaryReviewRequestBody(comment.body) ||
        hasExactV2PhysicalReviewRequestShape(comment.body)
      ) &&
      comment.user?.type === "User" &&
      typeof comment.user?.login === "string" &&
      comment.user.login.trim() !== "" &&
      isCanonicalUtcTimestamp(comment.created_at) &&
      isCanonicalUtcTimestamp(comment.updated_at) &&
      Date.parse(comment.created_at) === boundary.revisionMs &&
      Date.parse(comment.updated_at) === boundary.revisionMs &&
      !hasV2ObservedIssueCommentEdit(comment);
  };
  const request = authorizedById.get(requestBoundary.id);
  if (!request || request.revisionMs !== requestBoundary.revisionMs) return null;
  const comment = request.comment;
  if (
    !isCanonicalUtcTimestamp(comment?.created_at) ||
    !isCanonicalUtcTimestamp(comment?.updated_at) ||
    Date.parse(comment.created_at) !== request.revisionMs ||
    Date.parse(comment.updated_at) !== request.revisionMs ||
    hasV2ObservedIssueCommentEdit(comment)
  ) {
    return null;
  }
  if (request.headBound === true) {
    const binding = parseCanonicalV2ReviewRequestBody(comment.body);
    if (
      request.permission !== "workflow" ||
      !binding ||
      binding.repositoryId !== String(repositoryId) ||
      binding.prNumber !== String(prNumber) ||
      binding.headSha !== headSha ||
      binding.baseSha !== baseSha ||
      binding.baseRef !== baseRef ||
      binding.baseRepositoryId !== baseRepositoryId ||
      canonicalJson(binding) !== canonicalJson(request.binding)
    ) {
      return null;
    }
  } else if (!isAuthorizedOrdinaryBoundary(requestBoundary)) {
    return null;
  }

  const hasCurrentHeadFinding = (providerArtifacts ?? []).some((artifact) =>
    artifact?.kind === "finding" &&
    String(artifact.resolvedHeadSha || artifact.headSha || "").toLowerCase() === headSha
  );
  if ((hasBaseEpoch || deferHistoryProjectionForFindings) && hasCurrentHeadFinding) {
    return null;
  }
  if (
    request.headBound === true &&
    hasCurrentHeadFinding &&
    hasV2DirectPlusOneAfterRequest(request, requestReactions)
  ) {
    // Preserve the existing no-epoch +1-based finding-supersession path.
    return null;
  }
  // Keep the head-attested clean available alongside a direct reaction: the
  // reaction retains its ordinary request-bound semantics, while this clean
  // is excluded from superseding findings and evidence errors.
  const cleans = (providerArtifacts ?? [])
    .filter((artifact) =>
      isV2TopLevelTerminalCleanReceiptForDefaultAnyDuplicateCohort(
        artifact,
        headSha,
      )
    )
    .map((artifact) => ({
      artifact,
      window: v2ProviderActivityWindow(artifact),
    }))
    .filter(({ artifact, window }) =>
      window !== null &&
      window.carrierCreatedMs > request.revisionMs &&
      window.carrierCreatedMs > recoveryFloorMs &&
      isCanonicalUtcTimestamp(artifact.createdAt) &&
      Date.parse(artifact.createdAt) === window.carrierCreatedMs
    )
    .sort((left, right) =>
      right.window.carrierCreatedMs - left.window.carrierCreatedMs ||
      compareV2CanonicalIdsAscending(left.artifact, right.artifact)
    );
  if (cleans.length === 0) return null;
  const selected = cleans[0];
  if ((opaqueTopLevelProviderActivities ?? []).some((activity) => {
    const window = v2ProviderActivityWindow(activity);
    return !window || window.revisionMs >= selected.window.carrierCreatedMs;
  })) {
    return null;
  }
  return {
    kind: "current-head-attestation",
    requestId: request.id,
    cleanId: selected.artifact.id,
    recoveryFloorMs,
    verifierRunCreatedMs,
    priorRequestBoundaries: priorBoundaries.map((boundary) => ({
      id: boundary.id,
      revisionMs: boundary.revisionMs,
    })),
  };
}

function isV2AttestedPriorRequestReaction(requestId, reaction, headCleanRecovery) {
  if (
    headCleanRecovery?.kind !== "current-head-attestation" ||
    !Array.isArray(headCleanRecovery.priorRequestBoundaries) ||
    !headCleanRecovery.priorRequestBoundaries.some((boundary) =>
      String(boundary?.id) === String(requestId)
    ) ||
    !canonicalPositiveId(reaction?.id) ||
    !V2_REACTION_CONTENTS.has(reaction?.content) ||
    reaction?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
    reaction?.user?.type !== "Bot" ||
    !isCanonicalUtcTimestamp(reaction?.created_at)
  ) {
    return false;
  }
  return true;
}

function forgetV2AttestedPriorRequestReactionHistory(observed, headCleanRecovery) {
  if (
    !(observed instanceof Map) ||
    headCleanRecovery?.kind !== "current-head-attestation"
  ) {
    return;
  }
  const priorIds = new Set(
    (headCleanRecovery.priorRequestBoundaries ?? []).map((boundary) =>
      String(boundary?.id)
    ),
  );
  if (priorIds.size === 0) return;
  const fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) return;
  for (const [key, value] of fingerprints) {
    let requestId = null;
    let reaction = null;
    if (key.startsWith("reaction-identity:")) {
      try {
        const parsed = JSON.parse(value);
        requestId = String(parsed?.requestId ?? "");
        reaction = parsed?.reaction;
      } catch {
        continue;
      }
    } else if (key.startsWith("reaction-rest:")) {
      const match = /^reaction-rest:([^:]+):[1-9][0-9]*$/u.exec(key);
      if (!match) continue;
      requestId = match[1];
      try {
        reaction = JSON.parse(value);
      } catch {
        continue;
      }
    }
    if (
      requestId !== null &&
      priorIds.has(requestId) &&
      isV2TrustedOfficialReactionFingerprint(reaction)
    ) {
      fingerprints.delete(key);
    }
  }
}

function isV2TrustedOfficialReactionFingerprint(reaction) {
  const actor = reaction?.user ?? reaction?.author;
  const createdAt = reaction?.created_at ?? reaction?.createdAt;
  return canonicalPositiveId(reaction?.id) !== null &&
    V2_REACTION_CONTENTS.has(reaction?.content) &&
    actor?.login === OFFICIAL_CODEX_BOT_LOGIN &&
    actor?.type === "Bot" &&
    isCanonicalUtcTimestamp(createdAt);
}

function projectV2HeadRecoveryReactions(requestReactions, headCleanRecovery) {
  if (headCleanRecovery?.kind !== "current-head-attestation") {
    return requestReactions;
  }
  const priorIds = new Set(
    (headCleanRecovery.priorRequestBoundaries ?? []).map((boundary) =>
      String(boundary?.id)
    ),
  );
  return new Map([...(requestReactions ?? [])].map(([requestId, reactions]) => [
    requestId,
    priorIds.has(String(requestId))
      ? (reactions ?? []).filter((reaction) =>
          !isV2AttestedPriorRequestReaction(requestId, reaction, headCleanRecovery)
        )
      : reactions,
  ]));
}

function selectV2DefaultAnyDuplicateCohortClosure({
  physicalBoundaries,
  baseEpoch,
  requestReactions,
  providerArtifacts,
  opaqueTopLevelProviderActivities,
  providerErrors,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
}) {
  // This is deliberately a recovery-only exception for one legacy shape. It
  // coalesces exactly two otherwise indistinguishable ordinary requests from
  // one user only after an unedited, exact-head top-level clean proves that
  // both requests were observed before the terminal result. It does not make
  // later canonical generations accept an unbound terminal carrier.
  if (baseEpoch?.event !== null && baseEpoch?.event !== undefined) return null;
  if ((providerErrors ?? []).length > 0) return null;

  const boundaries = [...(physicalBoundaries ?? [])]
    .filter((boundary) => Number.isFinite(boundary?.revisionMs))
    .sort((left, right) =>
      left.revisionMs - right.revisionMs ||
      compareV2LineageBoundaryIdsAscending(left, right)
    );
  const receipts = [...(providerArtifacts ?? [])]
    .filter((artifact) =>
      isV2TopLevelTerminalCleanReceiptForDefaultAnyDuplicateCohort(artifact, headSha)
    )
    .sort((left, right) => {
      const leftWindow = v2ProviderActivityWindow(left);
      const rightWindow = v2ProviderActivityWindow(right);
      return leftWindow.carrierCreatedMs - rightWindow.carrierCreatedMs ||
        compareV2CanonicalIdsAscending(left, right);
    });

  for (const receipt of receipts) {
    const receiptWindow = v2ProviderActivityWindow(receipt);
    const beforeReceipt = boundaries.filter((boundary) =>
      boundary.revisionMs < receiptWindow.carrierCreatedMs
    );
    if (beforeReceipt.length !== 2) continue;
    const [first, second] = beforeReceipt;
    if (
      first.revisionMs >= second.revisionMs ||
      !isV2DefaultAnyDuplicateCohortMember(first) ||
      !isV2DefaultAnyDuplicateCohortMember(second) ||
      !sameV2RequestAuthor(first, second) ||
      hasV2DirectProviderReactionAtOrAfterRequest(first, requestReactions) ||
      hasV2DirectProviderReactionAtOrAfterRequest(second, requestReactions)
    ) {
      continue;
    }
    // A later clean cannot be attributed to the raw pair while an earlier
    // top-level provider carrier may still own it. Only a safely classified,
    // fully bound historical terminal can be excluded from that ambiguity.
    if (hasV2PreCohortUnsafeTopLevelProviderActivity({
      providerArtifacts,
      opaqueTopLevelProviderActivities,
      firstRequest: first,
    })) {
      continue;
    }

    const afterReceipt = boundaries.filter((boundary) =>
      boundary.revisionMs >= receiptWindow.carrierCreatedMs
    );
    const successor = afterReceipt[0] ?? null;
    if (
      afterReceipt.length > 1 ||
      (successor && (
        successor.revisionMs <= receiptWindow.carrierCreatedMs ||
        !isV2CurrentCanonicalDuplicateCohortSuccessor({
          request: successor,
          headSha,
          baseSha,
          baseRef,
          baseRepositoryId,
        })
      ))
    ) {
      continue;
    }
    const cohortEndMs = successor?.revisionMs ?? receiptWindow.carrierCreatedMs;
    if (!hasV2ExclusiveDuplicateCohortProviderWindow({
      providerArtifacts,
      opaqueTopLevelProviderActivities,
      firstRequest: first,
      closure: receipt,
      endMs: cohortEndMs,
    })) {
      continue;
    }
    // Keep the later duplicate as the confirmed generation even when a
    // canonical successor follows it. That preserves the settled cohort as a
    // physical predecessor, so a delayed unbound terminal carrier cannot be
    // attributed to the successor generation.
    return {
      confirmedIds: [second.id],
      suppressedBoundaryIds: [first.id],
    };
  }
  return null;
}

function isV2TopLevelTerminalCleanReceiptForDefaultAnyDuplicateCohort(
  artifact,
  headSha,
) {
  const resolvedHeadSha = String(artifact?.resolvedHeadSha || "").toLowerCase();
  if (
    artifact?.kind !== "clean" ||
    artifact?.source !== "issue-comment" ||
    artifact?.edited === true ||
    artifact?.orderingError ||
    artifact?.resolutionError ||
    !FULL_SHA.test(resolvedHeadSha) ||
    resolvedHeadSha !== headSha
  ) {
    return false;
  }
  const window = v2ProviderActivityWindow(artifact);
  return window !== null && window.carrierCreatedMs === window.revisionMs;
}

function selectV2DirectCurrentHeadClean({ providerArtifacts, headSha, baseEpoch }) {
  const hasBaseEpoch = baseEpoch?.event !== null && baseEpoch?.event !== undefined;
  const baseEpochMs = hasBaseEpoch &&
    isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  if (hasBaseEpoch && baseEpochMs === null) return null;
  const candidates = (providerArtifacts ?? [])
    .filter((artifact) =>
      isV2TopLevelTerminalCleanReceiptForDefaultAnyDuplicateCohort(artifact, headSha) ||
      (artifact.source === "native-review-state" && artifact.nativeCompletion === true &&
        artifact.kind === "clean" && artifact.resolvedHeadSha === headSha)
    )
    .filter((artifact) =>
      baseEpochMs === null || Date.parse(artifact.createdAt) > baseEpochMs
    )
    .sort(compareTerminalArtifactsNewestFirst);
  return candidates[0] ?? null;
}

function isV2DefaultAnyDuplicateCohortMember(request) {
  const comment = request?.comment;
  return request?.authorized === true &&
    request?.requiresProviderConfirmation === true &&
    request?.headBound !== true &&
    request?.binding === null &&
    request?.permission === "any" &&
    Number.isFinite(request?.revisionMs) &&
    isExactV2OrdinaryReviewRequestBody(comment?.body) &&
    comment?.user?.type === "User" &&
    typeof comment?.user?.login === "string" &&
    comment.user.login.trim() !== "" &&
    !hasV2ObservedIssueCommentEdit(comment) &&
    isCanonicalUtcTimestamp(comment?.created_at) &&
    isCanonicalUtcTimestamp(comment?.updated_at) &&
    Date.parse(comment.created_at) === request.revisionMs;
}

function sameV2RequestAuthor(left, right) {
  return String(left?.comment?.user?.login || "").toLowerCase() ===
    String(right?.comment?.user?.login || "").toLowerCase();
}

function isV2CurrentCanonicalDuplicateCohortSuccessor({
  request,
  headSha,
  baseSha,
  baseRef,
  baseRepositoryId,
}) {
  return request?.authorized === true &&
    request?.permission === "workflow" &&
    request?.requiresProviderConfirmation !== true &&
    request?.headBound === true &&
    request.binding?.headSha === headSha &&
    request.binding?.baseSha === baseSha &&
    request.binding?.baseRef === baseRef &&
    request.binding?.baseRepositoryId === baseRepositoryId;
}

function hasV2ExclusiveDuplicateCohortProviderWindow({
  providerArtifacts,
  opaqueTopLevelProviderActivities,
  firstRequest,
  closure,
  endMs,
}) {
  for (const artifact of [
    ...(providerArtifacts ?? []),
    ...(opaqueTopLevelProviderActivities ?? []),
  ]) {
    const window = v2ProviderActivityWindow(artifact);
    if (!window) return false;
    if (window.revisionMs < firstRequest.revisionMs || window.carrierCreatedMs > endMs) {
      continue;
    }
    if (
      artifact?.source === closure.source &&
      String(artifact?.id) === String(closure.id)
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function hasV2PreCohortUnsafeTopLevelProviderActivity({
  providerArtifacts,
  opaqueTopLevelProviderActivities,
  firstRequest,
}) {
  return [
    ...(providerArtifacts ?? []),
    ...(opaqueTopLevelProviderActivities ?? []),
  ].some((artifact) => {
    if (artifact?.source !== "issue-comment") return false;
    const window = v2ProviderActivityWindow(artifact);
    if (!window || window.carrierCreatedMs >= firstRequest.revisionMs) return false;
    return !isV2SafeHistoricalTopLevelProviderTerminal(artifact);
  });
}

function isV2SafeHistoricalTopLevelProviderTerminal(artifact) {
  return artifact?.source === "issue-comment" &&
    (artifact?.kind === "clean" || artifact?.kind === "finding") &&
    artifact?.edited !== true &&
    !artifact?.orderingError &&
    !artifact?.resolutionError &&
    hasV2FullUnambiguousProviderArtifactHeadBinding(artifact);
}

function hasV2FullUnambiguousProviderArtifactHeadBinding(artifact) {
  const bindings = new Set(
    [artifact?.resolvedHeadSha, artifact?.headSha]
      .map((value) => String(value || "").toLowerCase())
      .filter((value) => FULL_SHA.test(value)),
  );
  return bindings.size === 1;
}

function hasV2DirectProviderReactionAfterRequest(request, requestReactions) {
  return hasV2DirectProviderReactionAtOrAfterRequest(
    request,
    requestReactions,
    { strictlyAfter: true },
  );
}

function hasV2DirectPlusOneAfterRequest(request, requestReactions) {
  return (requestReactions?.get(String(request.id)) ?? []).some((reaction) =>
    reaction?.content === "+1" &&
    reaction?.user?.login === OFFICIAL_CODEX_BOT_LOGIN &&
    reaction?.user?.type === "Bot" &&
    canonicalPositiveId(reaction?.id) &&
    isCanonicalUtcTimestamp(reaction?.created_at) &&
    Date.parse(reaction.created_at) > request.revisionMs
  );
}

function hasV2DirectProviderReactionAtOrAfterRequest(
  request,
  requestReactions,
  { strictlyAfter = false } = {},
) {
  return (requestReactions?.get(String(request.id)) ?? []).some((reaction) => {
    if (
      (reaction?.content !== "eyes" && reaction?.content !== "+1") ||
      reaction?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
      reaction?.user?.type !== "Bot" ||
      !canonicalPositiveId(reaction?.id) ||
      !isCanonicalUtcTimestamp(reaction?.created_at)
    ) {
      return false;
    }
    const reactionMs = Date.parse(reaction.created_at);
    return strictlyAfter
      ? reactionMs > request.revisionMs
      : reactionMs >= request.revisionMs;
  });
}

function isV2TerminalCleanReceiptForDefaultAnyRequest(artifact, request, headSha) {
  const resolvedHeadSha = String(artifact?.resolvedHeadSha || "").toLowerCase();
  const acceptedCarrier = artifact?.source === "issue-comment"
    ? artifact?.edited !== true
    : artifact?.source === "pull-request-review" &&
      artifact?.inlineParentReceipt === true;
  if (
    artifact?.kind !== "clean" ||
    !acceptedCarrier ||
    artifact?.orderingError ||
    artifact?.resolutionError ||
    !FULL_SHA.test(resolvedHeadSha) ||
    resolvedHeadSha !== headSha
  ) {
    return false;
  }
  const window = v2ProviderActivityWindow(artifact);
  return window !== null &&
    window.carrierCreatedMs === window.revisionMs &&
    window.carrierCreatedMs > request.revisionMs;
}

function isV2UnambiguousTerminalCleanReceiptForDefaultAnyRequest({
  request,
  receipt,
  baseEpoch,
  physicalBoundaries,
}) {
  if (baseEpoch?.event !== null && baseEpoch?.event !== undefined) return false;
  const receiptWindow = v2ProviderActivityWindow(receipt);
  if (receiptWindow === null) return false;
  const contenders = [];
  for (const boundary of physicalBoundaries ?? []) {
    if (
      typeof boundary?.id !== "string" ||
      boundary.id.trim() === "" ||
      !Number.isFinite(boundary.revisionMs)
    ) {
      return false;
    }
    if (boundary.revisionMs <= receiptWindow.carrierCreatedMs) {
      contenders.push(boundary);
    }
  }
  return contenders.length === 1 &&
    contenders[0].id === request.id;
}

function normalizeV2EvidenceError(value) {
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

function findV2SupersedingGenerationClean({
  evidenceMs,
  evidenceHeadSha = null,
  currentRequests,
  currentCleans,
  requestReactions,
  generationLineage,
  allowHeadCleanRecovery = false,
}) {
  if (!Number.isFinite(evidenceMs)) return null;
  const generations = currentRequests
    .filter((request) => request.revisionMs > evidenceMs)
    .sort(compareV2RequestEpochNewestFirst);
  for (const generation of generations) {
    const clean = currentCleans.find((candidate) =>
      (!(
        candidate.source === "issue-comment" &&
        candidate.id === generationLineage.headCleanRecovery?.cleanId
      ) || (
        allowHeadCleanRecovery === true &&
        generationLineage.headCleanRecovery?.kind === "current-head-attestation" &&
        generationLineage.headCleanRecovery.requestId === generation.id
      )) &&
      (!evidenceHeadSha || candidate.headSha === evidenceHeadSha) &&
      Date.parse(candidate.createdAt) > generation.revisionMs &&
      isV2QualifyingCleanForGeneration(
        candidate,
        generation,
        requestReactions,
        generationLineage,
      )
    );
    if (clean) return { generation, clean };
  }
  return null;
}

function isV2QualifyingCleanForGeneration(
  clean,
  generation,
  requestReactions,
  generationLineage,
) {
  const cleanMs = Date.parse(clean.createdAt);
  if (!Number.isFinite(cleanMs) || cleanMs <= generation.revisionMs) return false;
  if (
    clean.source === "request-reaction" &&
    (clean.requestId !== generation.id || generation.headBound !== true)
  ) {
    return false;
  }
  if (v2CleanLineageError({
    clean,
    generation,
    generationLineage,
  })) {
    return false;
  }
  const laterEyes = hasV2AnyOfficialEyesInClosedWindow({
    requestReactions,
    startMs: cleanMs,
    endMs: Number.POSITIVE_INFINITY,
  });
  const unsettledEarlierRequestEyes = hasV2UnsettledOfficialEyesOnOtherRequests({
    requestReactions,
    generationId: generation.id,
    beforeMs: cleanMs,
    floorMs: generationLineage.livenessFloorMs,
    settledPriorEyes:
      clean.source === "issue-comment" &&
      clean.id === generationLineage.headCleanRecovery?.cleanId &&
      generation.id === generationLineage.headCleanRecovery?.requestId
        ? {
            requestId: generationLineage.headCleanRecovery.priorRequestId,
            beforeMs: generationLineage.headCleanRecovery.priorCleanMs,
          }
        : null,
  });
  const laterProviderActivity = hasV2ProviderActivityInClosedWindow({
    activities: generationLineage.providerActivities,
    startMs: cleanMs,
    endMs: Number.POSITIVE_INFINITY,
    ignoredTerminal: clean.source === "request-reaction" ? null : clean,
  });
  return !laterEyes && !unsettledEarlierRequestEyes && !laterProviderActivity;
}

function v2CleanLineageError({
  clean,
  generation,
  generationLineage,
}) {
  const generationIndex = generationLineage?.indexById?.get(generation.id);
  if (!Number.isSafeInteger(generationIndex)) {
    return `Terminal clean ${clean.source}:${clean.id} is not bound to a known review generation`;
  }
  const cleanMs = Date.parse(clean.createdAt);
  if (clean.source !== "request-reaction") {
    const activityWindow = v2ProviderActivityWindow(clean);
    if (
      !activityWindow ||
      activityWindow.carrierCreatedMs <= generation.revisionMs
    ) {
      return (
        `Terminal clean ${clean.source}:${clean.id} has an unknown activity interval that ` +
        `starts at or before review request ${generation.id}`
      );
    }
  }
  if (isV2CurrentHeadCleanRecoveryWitness(clean, generation, generationLineage)) {
    return null;
  }
  const nextGeneration = generationLineage.generations[generationIndex + 1];
  if (clean.source === "request-reaction") {
    if (nextGeneration) {
      return (
        `Direct clean ${clean.source}:${clean.id} cannot be attributed to earlier review request ` +
        `${generation.id}: newer request ${nextGeneration.id} already existed`
      );
    }
  } else if (nextGeneration) {
    if (cleanMs >= nextGeneration.revisionMs) {
      return (
        `Terminal clean ${clean.source}:${clean.id} cannot be attributed to earlier review request ` +
        `${generation.id}: newer request ${nextGeneration.id} already existed`
      );
    }
    return (
      `Terminal clean ${clean.source}:${clean.id} predates newer physical review request ` +
      `${nextGeneration.id} and cannot satisfy the latest review generation`
    );
  }
  const unclosedIndex = generationLineage.firstUnclosedGapByGeneration[generationIndex];
  if (Number.isSafeInteger(unclosedIndex)) {
    const predecessor = generationLineage.generations[unclosedIndex];
    const successor = generationLineage.generations[unclosedIndex + 1];
    return (
      `Terminal clean ${clean.source}:${clean.id} cannot be attributed to review request ` +
      `${generation.id}: earlier request ${predecessor.id} had no qualifying settled closure ` +
      `before newer request ${successor.id}`
    );
  }
  if (clean.source !== "request-reaction" && generationIndex > 0) {
    const predecessor = generationLineage.generations[generationIndex - 1];
    const recovery = generationLineage.headCleanRecovery;
    const closure = generationLineage.gapClosures[generationIndex - 1];
    if (
      generationIndex === 1 &&
      generationLineage.generations.length === 2 &&
      recovery?.priorRequestId === predecessor.id &&
      recovery.requestId === generation.id &&
      recovery.cleanId === clean.id &&
      clean.source === "issue-comment" &&
      closure?.kind === "provider-terminal" &&
      closure.source === "issue-comment" &&
      closure.id === recovery.priorCleanId
    ) {
      return null;
    }
    return (
      `Terminal clean ${clean.source}:${clean.id} cannot be uniquely attributed to review request ` +
      `${generation.id}: earlier physical request ${predecessor.id} can emit delayed or duplicate ` +
      `terminal carriers; obtain a qualifying Codex +1 directly on request ${generation.id}`
    );
  }
  return null;
}

function isV2CurrentHeadCleanRecoveryWitness(
  clean,
  generation,
  generationLineage,
) {
  const recovery = generationLineage?.headCleanRecovery;
  if (
    recovery?.kind !== "current-head-attestation" ||
    clean?.source !== "issue-comment" ||
    String(clean?.id) !== String(recovery.cleanId) ||
    String(generation?.id) !== String(recovery.requestId)
  ) {
    return false;
  }
  const generations = generationLineage.generations ?? [];
  const generationIndex = generationLineage.indexById?.get(generation.id);
  if (
    !Number.isSafeInteger(generationIndex) ||
    generationIndex !== generations.length - 1
  ) {
    return false;
  }
  const allowedPriorIds = new Set(
    (recovery.priorRequestBoundaries ?? []).map((boundary) => String(boundary?.id)),
  );
  return generations.slice(0, generationIndex).every((prior) =>
    allowedPriorIds.has(String(prior.id))
  );
}

function buildV2GenerationLineage({
  currentRequests,
  currentArtifacts,
  requestReactions,
  providerActivityArtifacts,
  livenessFloorMs = null,
  allowProviderTerminalFirstGapClosure = true,
}) {
  const generations = [...(currentRequests ?? [])]
    .filter((request) => Number.isFinite(request?.revisionMs))
    .sort((left, right) =>
      left.revisionMs - right.revisionMs ||
      compareV2LineageBoundaryIdsAscending(left, right)
    );
  const indexById = new Map(generations.map((request, index) => [request.id, index]));
  const providerTerminals = (currentArtifacts ?? [])
    .filter((artifact) =>
      artifact.source !== "request-reaction" &&
      (artifact.kind === "clean" || artifact.kind === "finding")
    )
    .map((artifact) => ({
      source: artifact.source,
      id: artifact.id,
      kind: artifact.kind,
      createdAt: artifact.createdAt,
      createdMs: Date.parse(artifact.createdAt),
      carrierCreatedAt: artifact.carrierCreatedAt || artifact.createdAt,
      revisionAt: artifact.revisionAt || artifact.createdAt,
    }))
    .filter((artifact) => Number.isFinite(artifact.createdMs))
    .sort((left, right) =>
      left.createdMs - right.createdMs ||
      left.source.localeCompare(right.source) ||
      compareV2CanonicalIdsAscending(left, right)
    );
  const providerActivities = mergeV2ProviderActivities(
    providerTerminals,
    providerActivityArtifacts,
  );
  const canonicalReactionIdCounts = new Map();
  for (const inventory of requestReactions?.values() ?? []) {
    for (const reaction of inventory) {
      const id = canonicalPositiveId(reaction?.id);
      if (id) canonicalReactionIdCounts.set(id, (canonicalReactionIdCounts.get(id) || 0) + 1);
    }
  }
  const firstUnclosedGapByGeneration = Array(generations.length).fill(null);
  const gapClosures = Array(Math.max(0, generations.length - 1)).fill(null);
  let firstUnclosedGap = null;
  for (let index = 0; index + 1 < generations.length; index += 1) {
    const predecessor = generations[index];
    const successor = generations[index + 1];
    const providerClosure =
      allowProviderTerminalFirstGapClosure &&
      index === 0 &&
      requestReactions?.has(predecessor.id)
      ? providerTerminals.find((terminal) =>
          v2ProviderActivityWindow(terminal)?.carrierCreatedMs > predecessor.revisionMs &&
          terminal.createdMs > predecessor.revisionMs &&
          terminal.createdMs < successor.revisionMs &&
          !hasV2AnyOfficialEyesInClosedWindow({
            requestReactions,
            startMs: terminal.createdMs,
            endMs: successor.revisionMs,
          }) &&
          !hasV2ProviderActivityInClosedWindow({
            activities: providerActivities,
            startMs: terminal.createdMs,
            endMs: successor.revisionMs,
            ignoredTerminal: terminal,
          })
        ) ?? null
      : null;
    const reactionClosed = predecessor.headBound === true &&
      hasV2DirectReactionClosureBefore({
        request: predecessor,
        beforeMs: successor.revisionMs,
        requestReactions,
        canonicalReactionIdCounts,
        providerActivities,
      });
    if (providerClosure) {
      gapClosures[index] = {
        kind: "provider-terminal",
        source: providerClosure.source,
        id: providerClosure.id,
      };
    } else if (reactionClosed) {
      gapClosures[index] = {
        kind: "request-reaction",
        requestId: predecessor.id,
      };
    } else if (firstUnclosedGap === null) {
      firstUnclosedGap = index;
    }
    firstUnclosedGapByGeneration[index + 1] = firstUnclosedGap;
  }
  return {
    generations,
    indexById,
    firstUnclosedGapByGeneration,
    gapClosures,
    providerActivities,
    livenessFloorMs: Number.isFinite(livenessFloorMs) ? livenessFloorMs : null,
  };
}

function v2ProviderActivityWindow(artifact) {
  const carrierCreatedAt = artifact?.carrierCreatedAt;
  const revisionAt = artifact?.revisionAt || artifact?.createdAt;
  if (
    !isCanonicalUtcTimestamp(carrierCreatedAt) ||
    !isCanonicalUtcTimestamp(revisionAt)
  ) {
    return null;
  }
  const carrierCreatedMs = Date.parse(carrierCreatedAt);
  const revisionMs = Date.parse(revisionAt);
  if (
    !Number.isFinite(carrierCreatedMs) ||
    !Number.isFinite(revisionMs) ||
    revisionMs < carrierCreatedMs
  ) {
    return null;
  }
  return { carrierCreatedMs, revisionMs };
}

function scopeV2ProgressArtifactsToCurrentHead({
  headSha,
  progressArtifacts,
}) {
  return (progressArtifacts ?? []).filter((artifact) => {
    if (artifact?.resolutionError) return true;

    const explicitHead = String(
      artifact?.resolvedHeadSha || artifact?.headSha || "",
    ).toLowerCase();
    return !FULL_SHA.test(explicitHead) || explicitHead === headSha;
  });
}

function mergeV2ProviderActivities(providerTerminals, providerActivityArtifacts) {
  const byIdentity = new Map();
  for (const artifact of [
    ...(providerTerminals ?? []),
    ...(providerActivityArtifacts ?? []),
  ]) {
    const key = `${artifact?.source || "unknown"}:${artifact?.id || "unknown"}`;
    const existing = byIdentity.get(key);
    if (!existing) {
      byIdentity.set(key, artifact);
      continue;
    }
    const existingWindow = v2ProviderActivityWindow(existing);
    const candidateWindow = v2ProviderActivityWindow(artifact);
    if (
      candidateWindow &&
      (!existingWindow ||
        candidateWindow.carrierCreatedMs < existingWindow.carrierCreatedMs ||
        candidateWindow.revisionMs > existingWindow.revisionMs)
    ) {
      byIdentity.set(key, artifact);
    }
  }
  return [...byIdentity.values()];
}

function hasV2AnyOfficialEyesInClosedWindow({
  requestReactions,
  startMs,
  endMs,
}) {
  for (const reactions of requestReactions?.values() ?? []) {
    if ((reactions ?? []).some((reaction) =>
      reaction?.content === "eyes" &&
      reaction?.user?.login === OFFICIAL_CODEX_BOT_LOGIN &&
      reaction?.user?.type === "Bot" &&
      isCanonicalUtcTimestamp(reaction.created_at) &&
      Date.parse(reaction.created_at) >= startMs &&
      Date.parse(reaction.created_at) <= endMs
    )) {
      return true;
    }
  }
  return false;
}

function findV2GlobalReactionInventoryErrors(requestReactions) {
  const identities = new Map();
  const errors = [];
  for (const reactions of requestReactions?.values() ?? []) {
    for (const reaction of reactions ?? []) {
      const id = canonicalPositiveId(reaction?.id);
      if (!id) continue;
      const identity = identities.get(id) || { count: 0, officialSignal: null };
      identity.count += 1;
      if (hasV2ProviderReactionIdentitySignal(reaction)) {
        identity.officialSignal ||= reaction.content;
        if (reaction?.user?.type !== "Bot") {
          errors.push(v2InvalidProviderReactionProvenanceError(reaction));
        }
      }
      identities.set(id, identity);
    }
  }
  return errors.concat([...identities]
    .filter(([, identity]) => identity.count !== 1 && identity.officialSignal)
    .sort(([left], [right]) => BigInt(left) < BigInt(right) ? -1 : 1)
    .map(([id, identity]) =>
      `Codex ${identity.officialSignal} reaction identity ${id} appears more than once`
    ));
}

function hasV2UnsettledOfficialEyesOnOtherRequests({
  requestReactions,
  generationId,
  beforeMs,
  floorMs = null,
  settledPriorEyes = null,
}) {
  const canonicalReactionIdCounts = new Map();
  for (const reactions of requestReactions?.values() ?? []) {
    for (const reaction of reactions ?? []) {
      const id = canonicalPositiveId(reaction?.id);
      if (id) {
        canonicalReactionIdCounts.set(
          id,
          (canonicalReactionIdCounts.get(id) || 0) + 1,
        );
      }
    }
  }
  const lowerBoundMs = Number.isFinite(floorMs)
    ? floorMs
    : Number.NEGATIVE_INFINITY;
  for (const [requestId, reactions] of requestReactions?.entries() ?? []) {
    if (String(requestId) === String(generationId)) continue;
    const officialSignals = (reactions ?? []).flatMap((reaction) => {
      const id = canonicalPositiveId(reaction?.id);
      if (
        !id ||
        canonicalReactionIdCounts.get(id) !== 1 ||
        (reaction?.content !== "+1" && reaction?.content !== "eyes") ||
        reaction?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
        reaction?.user?.type !== "Bot" ||
        !isCanonicalUtcTimestamp(reaction.created_at)
      ) {
        return [];
      }
      return [{ content: reaction.content, createdMs: Date.parse(reaction.created_at) }];
    });
    const plusOneTimes = officialSignals
      .filter(({ content, createdMs }) =>
        content === "+1" && createdMs < beforeMs
      )
      .map(({ createdMs }) => createdMs);
    const hasUnsettledEyes = officialSignals.some(({ content, createdMs }) =>
      content === "eyes" &&
      createdMs >= lowerBoundMs &&
      createdMs < beforeMs &&
      !(
        String(requestId) === settledPriorEyes?.requestId &&
        createdMs < settledPriorEyes.beforeMs
      ) &&
      !plusOneTimes.some((plusOneMs) => plusOneMs > createdMs)
    );
    if (hasUnsettledEyes) return true;
  }
  return false;
}

function hasV2ProviderActivityInClosedWindow({
  activities,
  startMs,
  endMs,
  ignoredTerminal = null,
}) {
  return (activities ?? []).some((artifact) => {
    const window = v2ProviderActivityWindow(artifact);
    if (!window) return true;
    if (window.revisionMs < startMs || window.carrierCreatedMs > endMs) {
      return false;
    }
    const sameCarrier =
      ignoredTerminal &&
      artifact.source === ignoredTerminal.source &&
      String(artifact.id) === String(ignoredTerminal.id);
    if (
      sameCarrier &&
      window.revisionMs === startMs &&
      window.carrierCreatedMs <= startMs
    ) {
      return false;
    }
    return true;
  });
}

function hasV2DirectReactionClosureBefore({
  request,
  beforeMs,
  requestReactions,
  canonicalReactionIdCounts,
  providerActivities,
}) {
  const reactions = requestReactions?.get(request.id) ?? [];
  return reactions.some((reaction) => {
    const id = canonicalPositiveId(reaction?.id);
    if (
      !id ||
      canonicalReactionIdCounts.get(id) !== 1 ||
      reaction?.content !== "+1" ||
      reaction?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
      reaction?.user?.type !== "Bot" ||
      !isCanonicalUtcTimestamp(reaction.created_at)
    ) {
      return false;
    }
    const plusOneMs = Date.parse(reaction.created_at);
    return plusOneMs > request.revisionMs &&
      plusOneMs < beforeMs &&
      !hasV2AnyOfficialEyesInClosedWindow({
        requestReactions,
        startMs: plusOneMs,
        endMs: beforeMs,
      }) &&
      !hasV2ProviderActivityInClosedWindow({
        activities: providerActivities,
        startMs: plusOneMs,
        endMs: beforeMs,
      });
  });
}

function assertV2ExpectedSnapshotScope(pullRequest, config) {
  const headSha = String(pullRequest?.head?.sha || "").toLowerCase();
  if (headSha !== config.expectedHeadSha) {
    throw new V2HeadChangedFailure(
      `Pull-request head changed from ${config.expectedHeadSha} to ${headSha || "unknown"}`,
    );
  }
  if (!isOpenV2PullRequest(pullRequest)) {
    throw new V2StaleFailure("Pull request closed or merged while loading review evidence");
  }
  if (pullRequest.draft) {
    throw new V2RuntimeFailure("Pull request became draft while loading review evidence", {
      gateOutcome: "not_applicable",
      recoveryCode: "unsupported_target",
    });
  }
  const testMergeSha = String(pullRequest?.merge_commit_sha || "").toLowerCase();
  if (!FULL_SHA.test(testMergeSha) || testMergeSha !== config.testMergeSha) {
    throw new V2StaleFailure(
      `Pull-request test-merge commit changed from ${config.testMergeSha || "unknown"} ` +
        `to ${testMergeSha || "unknown"}`,
    );
  }
}

function assertV2FixedSnapshotScope(repository, pullRequest, config) {
  const expected = config.snapshotScope;
  if (!isPlainRecord(expected)) {
    throw new V2RuntimeFailure("The initial default-branch snapshot scope is unavailable", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  if (
    repository.id !== expected.repositoryId ||
    repository.full_name !== expected.repositoryFullName ||
    repository.default_branch !== expected.defaultBranch ||
    pullRequest.head?.ref !== expected.headRef ||
    pullRequest.head?.repo?.id !== expected.headRepositoryId ||
    pullRequest.head?.repo?.full_name !== expected.headRepositoryFullName ||
    String(pullRequest.base?.sha || "").toLowerCase() !== expected.baseSha ||
    pullRequest.base?.ref !== expected.baseRef ||
    pullRequest.base?.repo?.id !== expected.baseRepositoryId ||
    pullRequest.base?.repo?.full_name !== expected.baseRepositoryFullName ||
    String(pullRequest.merge_commit_sha || "").toLowerCase() !== expected.testMergeSha
  ) {
    throw new V2RuntimeFailure(
      "Pull-request default-branch or base-ref scope changed while loading review evidence",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  assertV2NativeStackSnapshotScope(pullRequest, config);
}

async function exactRefetchV2RelevantObjects(
  client,
  config,
  budget,
  issueComments,
  reviews,
  authorizedRequests,
  observedIssueCommentEdits = null,
  diagnosticSummaryIds = new Set(),
) {
  const authorizedRequestIds = new Set(
    (authorizedRequests ?? []).map((request) =>
      String(request.id ?? request.comment?.id),
    ),
  );
  const commentsById = new Map();
  for (const comment of issueComments) {
    const id = canonicalPositiveId(comment?.id);
    if (!id) continue;
    if (isV2KnownOfficialSummary(comment)) continue;
    const providerCandidate = hasAnyV2ProviderIdentitySignal(comment);
    if (
      providerCandidate ||
      authorizedRequestIds.has(id)
    ) {
      commentsById.set(id, comment);
    }
  }
  const comments = [...commentsById.values()];
  const relevantReviews = reviews.filter((review) =>
    hasAnyV2ProviderIdentitySignal(review)
  );
  await mapV2Bounded(comments, V2_REACTION_FETCH_CONCURRENCY, async (comment) => {
    const id = canonicalPositiveId(comment.id);
    const { data } = await client.request(
      "GET",
      `${config.repoPath}/issues/comments/${id}`,
      undefined,
      { budget, safeRead: true },
    );
    budget.consumeObjects(1, `exact issue-comment refetch ${id}`);
    requireV2IssueCommentShape(data, `exact issue-comment refetch ${id}`);
    rememberV2ObservedCarrierFingerprint(
      observedIssueCommentEdits,
      "rest",
      id,
      canonicalJson(fingerprintIssueComment(data)),
    );
    if (canonicalJson(fingerprintIssueComment(data)) !== canonicalJson(fingerprintIssueComment(comment))) {
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `Issue comment ${id} changed during exact refetch`,
      );
    }
  });
  await mapV2Bounded(relevantReviews, V2_REACTION_FETCH_CONCURRENCY, async (review) => {
    const id = canonicalPositiveId(review.id);
    const { data } = await client.request(
      "GET",
      `${config.repoPath}/pulls/${config.prNumber}/reviews/${id}`,
      undefined,
      { budget, safeRead: true },
    );
    budget.consumeObjects(1, `exact review refetch ${id}`);
    requireV2ReviewShape(data, `exact review refetch ${id}`);
    const listedFingerprint = fingerprintReview(review);
    const refetchedFingerprint = fingerprintReview(data);
    // The review's actor/App provenance is immutable across list and exact
    // reads, including the permitted draft lifecycle transitions. Check it
    // before the lifecycle branch so a PENDING change cannot conceal identity
    // drift.
    rememberV2ObservedCarrierFingerprint(
      observedIssueCommentEdits,
      "review-identity",
      id,
      canonicalJson(fingerprintReviewIdentity(data)),
    );
    if (canonicalJson(refetchedFingerprint) !== canonicalJson(listedFingerprint)) {
      if (isV2AdmittedPendingReviewTransition(listedFingerprint, refetchedFingerprint)) {
        // Do not persist an exact-only draft update or terminal value yet.
        // GitHub's list and exact-object endpoints can converge at different
        // times; retaining it would turn a later list response into a false
        // lifecycle conflict. The next complete snapshot must observe the
        // changed review through the normal list path.
        const transition = refetchedFingerprint.state === "PENDING"
          ? "changed while pending"
          : "submitted";
        throw new V2RuntimeFailure(
          `Pull-request review ${id} ${transition} during exact refetch`,
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      rememberV2ObservedReviewFingerprint(
        observedIssueCommentEdits,
        id,
        data,
      );
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `Pull-request review ${id} changed during exact refetch`,
      );
    }
    rememberV2ObservedReviewFingerprint(
      observedIssueCommentEdits,
      id,
      data,
    );
  });
}

async function exactRefetchV2MissingPendingReviews(
  client,
  config,
  budget,
  missingPendingReviews,
  observedIssueCommentEdits,
) {
  for (const { id, fingerprint: listedFingerprint } of missingPendingReviews ?? []) {
    let data;
    try {
      ({ data } = await client.request(
        "GET",
        `${config.repoPath}/pulls/${config.prNumber}/reviews/${id}`,
        undefined,
        { budget, safeRead: true },
      ));
    } catch (error) {
      if (error?.httpStatus !== 404) throw error;
      // A missing list entry can be endpoint lag, not deletion. Require two
      // exact 404 observations on separate complete-snapshot attempts before
      // allowing a deleted unsubmitted draft to stop vetoing a prior clean.
      // Submitted reviews cannot be deleted. If the draft subsequently
      // reappears, its immutable identity/App/commit binding must still match
      // and it resumes its ordinary PENDING liveness lock.
      if (!recordV2PendingReviewDeletionConfirmation(
        observedIssueCommentEdits,
        id,
      )) {
        throw new V2RuntimeFailure(
          `Pull-request review ${id} is absent from the list and awaiting a second exact deletion confirmation`,
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      confirmV2PendingReviewDeletion(
        observedIssueCommentEdits,
        id,
        listedFingerprint,
      );
      throw new V2RuntimeFailure(
        `Pull-request review ${id} deletion was confirmed; retry from a fresh complete snapshot`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    budget.consumeObjects(1, `exact missing pending review ${id}`);
    requireV2ReviewShape(data, `exact missing pending review ${id}`);
    const refetchedFingerprint = fingerprintReview(data);
    rememberV2ObservedCarrierFingerprint(
      observedIssueCommentEdits,
      "review-identity",
      id,
      canonicalJson(fingerprintReviewIdentity(data)),
    );
    clearV2PendingReviewDeletionConfirmation(observedIssueCommentEdits, id);
    if (isV2PendingReviewDraftTransition(listedFingerprint, refetchedFingerprint)) {
      throw new V2RuntimeFailure(
        `Pull-request review ${id} remains pending but is absent from the review list`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    if (isV2PendingReviewSubmissionTransition(listedFingerprint, refetchedFingerprint)) {
      throw new V2RuntimeFailure(
        `Pull-request review ${id} submitted while absent from the review list`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    rememberV2ObservedReviewFingerprint(observedIssueCommentEdits, id, data);
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      `Previously observed pending pull-request review ${id} changed while absent from the review list`,
    );
  }
}

async function collectAuthorizedV2Requests(client, config, budget, issueComments) {
  const authorized = [];
  const boundaries = [];
  const errors = [];
  const ordinaryCandidates = [];
  const permissionByLogin = new Map();
  for (const comment of issueComments) {
    if (
      isV2OfficialPullRequestReviewSummary(comment) ||
      hasExactProviderIdentity(comment)
    ) continue;
    if (isV2CanonicalActionsSticky(comment, config)) continue;
    if (isV2StickyCommentBody(comment?.body)) {
      boundaries.push(v2PhysicalOnlyRequestBoundary(
        comment,
        "invalid-sticky-diagnostic",
      ));
      errors.push({
        message:
          `Sticky-looking comment ${comment.id} lacks immutable canonical Actions provenance`,
        createdAt: v2IssueCommentRevisionAt(comment),
      });
      continue;
    }
    const canonical = parseCanonicalV2ReviewRequestBody(comment?.body);
    if (canonical) {
      if (
        comment.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
        comment.user?.type === "Bot"
      ) {
        if (
          hasV2ObservedIssueCommentEdit(comment) ||
          canonical.repositoryId !== config.repositoryId ||
          canonical.prNumber !== String(config.prNumber)
        ) {
          boundaries.push(v2PhysicalOnlyRequestBoundary(comment, "canonical-invalid-binding"));
          errors.push({
            message: `Workflow-authored review request ${comment.id} has an invalid binding`,
            createdAt: v2IssueCommentRevisionAt(comment),
          });
          continue;
        }
        const request = {
          comment,
          binding: canonical,
          id: String(comment.id),
          revisionMs: Date.parse(v2IssueCommentRevisionAt(comment)),
          headBound: true,
          permission: "workflow",
        };
        authorized.push(request);
        boundaries.push({ ...request, authorized: true });
        continue;
      }
      if (
        comment.user?.type === "User" &&
        typeof comment.user?.login === "string" &&
        comment.user.login.trim() !== "" &&
        !hasV2ObservedIssueCommentEdit(comment) &&
        hasExactV2PhysicalReviewRequestShape(comment.body)
      ) {
        // A user-authored marker is an ordinary request, not a head-bound workflow request.
        ordinaryCandidates.push(comment);
        continue;
      }
      boundaries.push(v2PhysicalOnlyRequestBoundary(comment, "canonical-wrong-author"));
      continue;
    }
    if (!hasExactV2PhysicalReviewRequestShape(comment?.body)) {
      if (isV2EditedUnknownRequestBoundary(comment)) {
        boundaries.push(v2PhysicalOnlyRequestBoundary(
          comment,
          "edited-unknown-request-history",
        ));
        errors.push({
          message:
            `Edited comment ${comment.id} by a potential review-request author has ` +
            `unobservable prior body history`,
          createdAt: v2IssueCommentRevisionAt(comment),
        });
      }
      continue;
    }
    if (
      !isExactV2OrdinaryReviewRequestBody(comment?.body) ||
      hasV2ObservedIssueCommentEdit(comment) ||
      comment.user?.type !== "User" ||
      typeof comment.user?.login !== "string" ||
      comment.user.login.trim() === ""
    ) {
      boundaries.push(v2PhysicalOnlyRequestBoundary(
        comment,
        isExactV2OrdinaryReviewRequestBody(comment?.body)
          ? "bare-invalid-authority"
          : "malformed-canonical",
      ));
      continue;
    }
    ordinaryCandidates.push(comment);
  }
  for (const comment of ordinaryCandidates) {
    let permission = "any";
    let isAuthorized = true;
    if (config.requestAuthorPermission === "write") {
      const loginKey = comment.user.login.toLowerCase();
      if (!permissionByLogin.has(loginKey)) {
        let data;
        try {
          ({ data } = await client.request(
            "GET",
            `${config.repoPath}/collaborators/${encodeURIComponent(comment.user.login)}/permission`,
            undefined,
            { budget, safeRead: true },
          ));
        } catch (error) {
          if (error?.httpStatus === 404) {
            permissionByLogin.set(loginKey, null);
          } else {
            throw error;
          }
        }
        if (data !== undefined) {
          budget.consumeObjects(1, `request-author permission ${comment.user.login}`);
          permissionByLogin.set(loginKey, String(data?.permission || ""));
        }
      }
      permission = permissionByLogin.get(loginKey);
      isAuthorized = ["write", "maintain", "admin"].includes(permission);
    }
    const request = {
      comment,
      binding: null,
      id: String(comment.id),
      revisionMs: Date.parse(v2IssueCommentRevisionAt(comment)),
      headBound: false,
      permission,
      requiresProviderConfirmation: config.requestAuthorPermission === "any",
    };
    boundaries.push({ ...request, authorized: isAuthorized });
    if (isAuthorized) authorized.push(request);
  }
  authorized.sort(compareV2RequestEpochNewestFirst);
  boundaries.sort(compareV2RequestEpochNewestFirst);
  return { authorized, boundaries, errors };
}

function hasExactV2PhysicalReviewRequestShape(body) {
  if (typeof body !== "string") return false;
  const withoutClosedComments = body.replace(/<!--[\s\S]*?-->/gu, "");
  const unclosedComment = withoutClosedComments.indexOf("<!--");
  const visible = unclosedComment === -1
    ? withoutClosedComments
    : withoutClosedComments.slice(0, unclosedComment);
  return /^@codex review(?:\s|$)/u.test(visible.trim());
}

function isExactV2OrdinaryReviewRequestBody(body) {
  return body === "@codex review" ||
    body === "@codex review\n" ||
    body === "@codex review\r\n";
}

function isV2EditedUnknownRequestBoundary(comment) {
  if (
    !isCanonicalUtcTimestamp(comment?.created_at) ||
    !isCanonicalUtcTimestamp(comment?.updated_at) ||
    !hasV2ObservedIssueCommentEdit(comment) ||
    hasExactV2PhysicalReviewRequestShape(comment?.body) ||
    hasExactProviderIdentity(comment)
  ) {
    return false;
  }
  return (comment.user?.type === "User" || comment.user?.type === "Bot") &&
    typeof comment.user?.login === "string" &&
    comment.user.login.trim() !== "";
}

function isV2CanonicalActionsSticky(comment, config) {
  const binding = parseCanonicalV2StickyCommentBody(comment?.body);
  return binding?.prNumber === config.prNumber &&
    comment?.user?.login === GITHUB_ACTIONS_BOT_LOGIN &&
    comment?.user?.type === "Bot" &&
    isCanonicalUtcTimestamp(comment?.created_at) &&
    isCanonicalUtcTimestamp(comment?.updated_at);
}

function isV2ImmutableStickyDiagnostic(comment, config) {
  return isV2CanonicalActionsSticky(comment, config) &&
    !hasV2ObservedIssueCommentEdit(comment);
}

function hasV2ObservedIssueCommentEdit(comment) {
  return isCanonicalUtcTimestamp(comment?._v2LastEditedAt) ||
    (
      isCanonicalUtcTimestamp(comment?._v2GraphQlUpdatedAt) &&
      isCanonicalUtcTimestamp(comment?.created_at) &&
      Date.parse(comment._v2GraphQlUpdatedAt) > Date.parse(comment.created_at)
    ) ||
    comment?.created_at !== comment?.updated_at;
}

function v2IssueCommentRevisionAt(comment) {
  const revisions = [
    comment?._v2LastEditedAt,
    comment?._v2GraphQlUpdatedAt,
    comment?.updated_at,
  ].filter(isCanonicalUtcTimestamp);
  return revisions.sort((left, right) => Date.parse(right) - Date.parse(left))[0];
}

function v2PhysicalOnlyRequestBoundary(comment, reason) {
  return {
    comment,
    binding: null,
    id: String(comment.id),
    revisionMs: Date.parse(v2IssueCommentRevisionAt(comment)),
    headBound: false,
    permission: "physical-only",
    authorized: false,
    physicalOnlyReason: reason,
  };
}

async function collectV2ProviderEvidence(
  client,
  config,
  budget,
  headSha,
  issueComments,
  reviews,
  diagnosticSummaryIds = new Set(),
) {
  const artifacts = [];
  const securityArtifacts = [];
  const opaqueTopLevelProviderActivities = [];
  const errors = [];
  const securityErrors = [];
  for (const comment of issueComments) {
    if (isV2KnownOfficialSummary(comment)) continue;
    if (!hasAnyV2ProviderIdentitySignal(comment)) continue;
    const revisionAt = v2IssueCommentRevisionAt(comment);
    const securityBody = isCodexSecurityReviewBody(comment?.body, {
      allowKnownReceiptEnvelope: true,
      allowBoundaryComments: true,
    });
    if (!hasExactProviderIdentity(comment)) {
      const provenanceError = {
        message: securityBody
          ? `Codex Security Review issue comment ${comment.id || "<unknown>"} has invalid Bot/App provenance`
          : `Codex issue comment ${comment.id || "<unknown>"} has invalid Bot/App provenance`,
        createdAt: revisionAt,
        activity: {
          source: "issue-comment",
          id: String(comment.id),
          carrierCreatedAt: comment.created_at,
          revisionAt,
          activityKind: "invalid-provider-provenance",
        },
      };
      if (securityBody) {
        securityErrors.push(provenanceError);
      } else {
        errors.push(provenanceError);
      }
      continue;
    }
    const observedEdit = hasV2ObservedIssueCommentEdit(comment);
    const providerComment = observedEdit
      ? { ...comment, updated_at: revisionAt }
      : comment;
    if (securityBody) {
      const securityArtifact = parseCodexSecurityIssueCommentArtifact(providerComment, {
        botLogins: EXACT_CODEX_LOGINS,
        allowShortCommitRefs: true,
        allowKnownReceiptEnvelope: true,
        allowBoundaryComments: true,
      });
      if (securityArtifact) {
        securityArtifact.htmlUrl = comment.html_url;
        if (observedEdit) {
          securityArtifact.edited = true;
          securityArtifact.carrierUpdatedAt = revisionAt;
          securityArtifact.revisionAt = revisionAt;
          securityArtifact.kind = "malformed";
          securityArtifact.reason =
            `Edited Codex Security Review issue comment ${comment.id} has unobservable prior body history`;
        }
        securityArtifacts.push(securityArtifact);
      }
      continue;
    }
    const artifact = parseCodexIssueCommentArtifact(providerComment, {
      owner: config.owner,
      repo: config.repo,
      botLogins: EXACT_CODEX_LOGINS,
      allowShortCommitRefs: true,
      classifyV2HashlessCleanRecovery: !observedEdit,
      allowKnownServiceFailure: true,
      allowKnownReceiptEnvelope: true,
      allowBoundaryComments: true,
    });
    if (artifact) {
      artifact.htmlUrl = comment.html_url;
      if (observedEdit) {
        artifact.edited = true;
        artifact.carrierUpdatedAt = revisionAt;
        artifact.revisionAt = revisionAt;
        if (
          artifact.kind === "pending" &&
          artifact.pendingKind === "progress"
        ) {
          errors.push({
            message:
              `Edited Codex progress issue-comment ${comment.id} has unobservable prior ` +
              "body history and may hide decision-relevant provider evidence",
            createdAt: revisionAt,
            activity: {
              source: "issue-comment",
              id: String(comment.id),
              carrierCreatedAt: comment.created_at,
              revisionAt,
              activityKind: "edited-provider-progress",
            },
          });
        }
      }
      artifacts.push(artifact);
      if (artifact.kind === "provider-failure") {
        opaqueTopLevelProviderActivities.push({
          source: "issue-comment",
          id: String(comment.id),
          carrierCreatedAt: artifact.carrierCreatedAt,
          revisionAt: artifact.revisionAt,
        });
      }
    } else if (observedEdit || hasExactV2PhysicalReviewRequestShape(comment?.body)) {
      artifacts.push({
        source: "issue-comment",
        id: String(comment.id),
        kind: "malformed",
        reason: observedEdit
          ? `Edited official Codex comment ${comment.id} has unobservable prior body history`
          : `Official Codex comment ${comment.id} has request-like malformed provider content`,
        createdAt: revisionAt,
        carrierCreatedAt: comment.created_at,
        carrierUpdatedAt: revisionAt,
        revisionAt,
        edited: observedEdit,
      });
    } else {
      // Keep unrecognized official activity out of the general reducer: it
      // cannot be positive terminal evidence or generic liveness. The narrow
      // duplicate-cohort and post-run clean recovery paths inspect its window
      // before attributing a later clean to a request generation.
      opaqueTopLevelProviderActivities.push({
        source: "issue-comment",
        id: String(comment.id),
        carrierCreatedAt: comment.created_at,
        revisionAt,
      });
    }
  }
  for (const review of reviews) {
    if (!hasAnyV2ProviderIdentitySignal(review)) continue;
    const securityBody = isCodexSecurityReviewBody(review?.body, {
      allowKnownReceiptEnvelope: true,
      allowBoundaryComments: true,
    });
    if (!hasExactProviderIdentity(review, { allowMissingApp: true })) {
      const revisionAt = review.submitted_at || review.created_at;
      const provenanceError = {
        message: securityBody
          ? `Codex Security Review pull-request review ${review.id || "<unknown>"} has invalid Bot/App provenance`
          : `Codex review ${review.id || "<unknown>"} has invalid Bot/App provenance`,
        createdAt: revisionAt,
        headSha: FULL_SHA.test(String(review.commit_id || ""))
          ? review.commit_id.toLowerCase()
          : null,
        activity: {
          source: "pull-request-review",
          id: String(review.id),
          carrierCreatedAt: review.created_at || revisionAt,
          revisionAt,
          activityKind: "invalid-provider-provenance",
        },
      };
      if (securityBody) {
        securityErrors.push(provenanceError);
      } else {
        errors.push(provenanceError);
      }
      continue;
    }
    // GitHub exposes PENDING reviews as unsubmitted drafts. Keep their identity
    // and exact-refetch observations, and treat their presence as liveness that
    // blocks a prior clean, but never reduce a draft body into a terminal
    // finding or clean before GitHub publishes its terminal review state.
    if (review.state === "PENDING") {
      artifacts.push({
        source: "pull-request-review",
        id: String(review.id),
        kind: "pending",
        pendingKind: "progress",
        auditOnly: true,
        reason: "Codex pull-request review is still pending",
      });
      continue;
    }
    if (securityBody) {
      const securityArtifact = parseCodexSecurityReviewArtifact(review, {
        botLogins: EXACT_CODEX_LOGINS,
        allowShortCommitRefs: true,
        allowKnownReceiptEnvelope: true,
        allowBoundaryComments: true,
      });
      if (securityArtifact) {
        securityArtifacts.push(securityArtifact);
      }
      continue;
    }
    if (codexInlineParentReviewBodyHasClosedGrammar(review, {
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
      allowBoundaryComments: true,
    })) {
      // This closed parent wrapper carries no non-inline finding payload. Its
      // children remain entirely outside this REST-only reducer: the required
      // ruleset owns whether every conversation is resolved. Treating the
      // exact, submitted parent as a narrow terminal clean receipt preserves
      // that split without querying or interpreting review threads here.
      artifacts.push(v2InlineParentReviewCleanArtifact(review));
      continue;
    }
    const artifact = parseCodexReviewArtifact(review, {
      owner: config.owner,
      repo: config.repo,
      botLogins: EXACT_CODEX_LOGINS,
      allowShortCommitRefs: true,
      allowKnownReceiptEnvelope: true,
      allowBoundaryComments: true,
    });
    if (artifact) {
      if (
        artifact.kind === "malformed" &&
        FULL_SHA.test(String(review.commit_id || ""))
      ) {
        artifact.headSha = review.commit_id.toLowerCase();
      }
      if (artifact.kind === "clean" && review.state === "APPROVED") {
        artifact.commitRefs = approvedReviewCommitReferences(review.body);
      }
      artifacts.push(artifact);
    }
  }

  const commitResolutions = {};
  const needsSecuritySupersessionResolution = securityArtifacts.some((artifact) =>
    artifact.kind === "malformed" && artifact.edited !== true && !artifact.orderingError
  );
  const securitySupersessionShortRefs = needsSecuritySupersessionResolution
    ? securityArtifacts
      .filter((artifact) =>
        artifact.kind === "clean" &&
        artifact.edited !== true &&
        !artifact.orderingError &&
        typeof artifact.commitRef === "string" &&
        artifact.commitRef.length < 40 &&
        headSha.startsWith(artifact.commitRef.toLowerCase())
      )
      .map((artifact) => artifact.commitRef.toLowerCase())
    : [];
  const shortRefs = [...new Set([
    ...artifacts
      .flatMap((artifact) => artifactCommitReferences(artifact))
      .filter((ref) => typeof ref === "string" && ref.length < 40),
    ...securitySupersessionShortRefs,
  ])].sort();
  for (const ref of shortRefs) {
    try {
      const { data } = await client.request(
        "GET",
        `${config.repoPath}/commits/${encodeURIComponent(ref)}`,
        undefined,
        { budget, safeRead: true },
      );
      budget.consumeObjects(1, `reviewed commit resolution ${ref}`);
      const resolvedSha = String(data?.sha || "");
      if (!FULL_SHA.test(resolvedSha)) {
        throw new V2RuntimeFailure(`GitHub returned an invalid commit resolution for ${ref}`);
      }
      if (!resolvedSha.startsWith(ref)) {
        commitResolutions[ref] = {
          error: `Reviewed commit ${ref} is unresolved or ambiguous`,
        };
        continue;
      }
      commitResolutions[ref] = { sha: resolvedSha };
    } catch (error) {
      if (error?.httpStatus === 404 || error?.httpStatus === 422) {
        commitResolutions[ref] = { error: `Reviewed commit ${ref} is unresolved or ambiguous` };
      } else {
        throw error;
      }
    }
  }
  for (const artifact of artifacts) {
    const commitRefs = artifactCommitReferences(artifact);
    if (commitRefs.length > 0) {
      const resolved = [];
      for (const ref of commitRefs) {
        if (ref.length === 40) {
          resolved.push(ref);
        } else if (commitResolutions[ref]?.sha) {
          resolved.push(commitResolutions[ref].sha);
        } else {
          artifact.resolutionError = commitResolutions[ref]?.error ||
            `Reviewed commit ${ref} could not be resolved`;
          break;
        }
      }
      const uniqueResolved = [...new Set(resolved)];
      if (!artifact.resolutionError && uniqueResolved.length === 1) {
        artifact.resolvedHeadSha = uniqueResolved[0];
      } else if (!artifact.resolutionError) {
        artifact.resolutionError =
          `Codex artifact ${artifact.source}:${artifact.id} has conflicting commit references`;
      }
    } else if (FULL_SHA.test(String(artifact.headSha || ""))) {
      artifact.resolvedHeadSha = artifact.headSha.toLowerCase();
    }
    if (
      artifact.source === "pull-request-review" &&
      FULL_SHA.test(String(artifact.resolvedHeadSha || "")) &&
      artifact.resolvedHeadSha !== String(artifact.nativeCommitId || artifact.headSha || "").toLowerCase()
    ) {
      artifact.resolutionError =
        `Pull-request review ${artifact.id} commit binding conflicts with native commit_id`;
      delete artifact.resolvedHeadSha;
    }
  }
  for (const artifact of securityArtifacts) {
    if (artifact.kind !== "clean" || typeof artifact.commitRef !== "string") continue;
    const ref = artifact.commitRef.toLowerCase();
    if (FULL_SHA.test(ref)) {
      artifact.resolvedHeadSha = ref;
    } else if (commitResolutions[ref]?.sha) {
      artifact.resolvedHeadSha = commitResolutions[ref].sha.toLowerCase();
    } else if (commitResolutions[ref]?.error) {
      artifact.resolutionError = commitResolutions[ref].error;
    }
  }
  return {
    artifacts,
    securityArtifacts,
    errors,
    securityErrors,
    opaqueTopLevelProviderActivities,
    commitResolutions,
  };
}

function v2InlineParentReviewCleanArtifact(review) {
  const createdAt = String(review.submitted_at || review.created_at || "");
  const headSha = String(review.commit_id || "").toLowerCase();
  return {
    source: "pull-request-review",
    id: String(review.id),
    kind: "clean",
    // This marker is intentionally narrower than an ordinary APPROVED review:
    // only the exact closed Codex inline-parent grammar may promote the one
    // default-any, single-flight request through terminal-receipt authority.
    inlineParentReceipt: true,
    headSha,
    nativeCommitId: headSha,
    createdAt,
    carrierCreatedAt: createdAt,
    carrierUpdatedAt: createdAt,
    revisionAt: createdAt,
    edited: false,
    url: review.html_url,
  };
}

function approvedReviewCommitReferences(body) {
  const projectedBody = projectCodexBodyForGrammar(body, {
    allowBoundaryComments: true,
  });
  return [...new Set(
    [...projectedBody.matchAll(/`([0-9a-f]{7,40})`/giu)]
      .map((match) => match[1].toLowerCase()),
  )].sort();
}

function artifactCommitReferences(artifact) {
  if (Array.isArray(artifact?.commitRefs)) return artifact.commitRefs;
  return typeof artifact?.commitRef === "string" ? [artifact.commitRef] : [];
}

async function loadV2CommentHistory(
  client,
  config,
  budget,
  observedDeletedCommentEvents = null,
  observedIssueCommentEdits = null,
  {
    includeBaseEpoch = false,
    observedBaseEpoch = null,
    diagnosticSummaryIds = new Set(),
  } = {},
) {
  assertV2ObservedHistoryNotPoisoned(observedDeletedCommentEvents);
  assertV2ObservedHistoryNotPoisoned(observedIssueCommentEdits);
  assertV2ObservedHistoryNotPoisoned(observedBaseEpoch);
  const events = [];
  const eventIds = new Set();
  const rawEventIds = new Map();
  const edits = [];
  const editIds = new Set();
  const rawEditIds = new Map();
  const editFingerprints = new Map();
  const deletedCursors = new Set();
  const commentCursors = new Set();
  let cursor = null;
  let commentCursor = null;
  let includeDeleted = true;
  let includeComments = true;
  let includeBaseEpochOnNextPage = includeBaseEpoch;
  let baseEpoch = null;
  let expectedTimelineCount = null;
  let expectedDeletedCount = null;
  let expectedCommentCount = null;
  while (includeDeleted || includeComments) {
    const includeBaseEpochOnPage = includeBaseEpochOnNextPage;
    const { data } = await client.request(
      "POST",
      "/graphql",
      {
        query: V2_DELETED_COMMENTS_QUERY,
        variables: {
          owner: config.owner,
          repo: config.repo,
          number: config.prNumber,
          cursor,
          commentCursor,
          includeDeleted,
          includeComments,
          ...(includeBaseEpochOnPage ? { includeBaseEpoch: true } : {}),
        },
      },
      { budget, safeRead: true },
    );
    budget.consumePage("pull-request comment history");
    const partialPullRequest = data?.data?.repository?.pullRequest;
    const latchedPage = latchV2VisibleCommentHistoryNodes({
      pullRequest: partialPullRequest,
      includeDeleted,
      includeComments,
      observedDeletedCommentEvents,
      observedIssueCommentEdits,
      diagnosticSummaryIds,
      deletedEventsSeen: events.length,
      rawEventIds,
      rawEditIds,
    });
    const fingerprintError = rememberV2PageIssueCommentFingerprints(
      latchedPage.pageEdits,
      editFingerprints,
      observedIssueCommentEdits,
    );
    latchedPage.error ??= fingerprintError;
    const baseEpochRead = includeBaseEpochOnPage
      ? inspectV2BaseEpochConnection(
          partialPullRequest?.baseEpochTimelineItems,
          observedBaseEpoch,
        )
      : null;
    const observationError = latchedPage.error ?? baseEpochRead?.error ?? null;
    if (
      !isPlainRecord(data) ||
      (data.errors !== undefined &&
        (!Array.isArray(data.errors) || data.errors.length > 0)) ||
      !isPlainRecord(data.data) ||
      !isPlainRecord(data.data.repository) ||
      data.data.repository.nameWithOwner !== config.repository ||
      !isPlainRecord(data.data.repository.pullRequest) ||
      data.data.repository.pullRequest.number !== config.prNumber
    ) {
      const message =
        "GitHub GraphQL comment-history response was incomplete or inconsistent";
      if (observationError) throw observationError;
      throw new V2RuntimeFailure(message, {
        recoveryCode: "wait_then_reconcile",
      });
    }
    if (observationError) throw observationError;
    const pullRequest = data.data.repository.pullRequest;
    const { pageEvents, pageEdits } = latchedPage;
    let pageObjects = 2 + (baseEpochRead?.nodeCount ?? 0);
    if (baseEpochRead) baseEpoch = baseEpochRead.value;
    if (includeDeleted) {
      const connection = pullRequest.timelineItems;
      const pageInfo = connection?.pageInfo;
      const expectedRemainingDeleted = expectedDeletedCount === null
        ? connection?.filteredCount
        : expectedDeletedCount - events.length;
      if (
        !isPlainRecord(connection) ||
        !isNonNegativeSafeInteger(connection.totalCount) ||
        !isNonNegativeSafeInteger(connection.filteredCount) ||
        !isNonNegativeSafeInteger(connection.pageCount) ||
        !Array.isArray(connection.nodes) ||
        connection.nodes.length > V2_DELETED_COMMENTS_PAGE_SIZE ||
        connection.pageCount !== connection.nodes.length ||
        connection.totalCount < events.length + connection.filteredCount ||
        connection.filteredCount !== expectedRemainingDeleted ||
        connection.nodes.length > connection.filteredCount ||
        !isValidV2GraphQlPageInfo(pageInfo, connection.nodes.length) ||
        pageInfo.hasNextPage !==
          (connection.nodes.length < connection.filteredCount)
      ) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL deleted-comment connection was incomplete or inconsistent",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      if (expectedDeletedCount === null) {
        expectedTimelineCount = connection.totalCount;
        expectedDeletedCount = connection.filteredCount;
      } else if (connection.totalCount !== expectedTimelineCount) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL timeline total count changed during deleted-comment pagination",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      pageObjects += connection.nodes.length;
      for (const event of pageEvents) {
        if (eventIds.has(event.id)) {
          throw poisonV2ObservedHistory(
            observedDeletedCommentEvents,
            `GitHub GraphQL deleted-comment event ${event.id} appeared more than once`,
          );
        }
        eventIds.add(event.id);
        events.push(event);
      }
      if (pageInfo.hasNextPage) {
        if (deletedCursors.has(pageInfo.endCursor)) {
          throw new V2RuntimeFailure(
            "GitHub GraphQL deleted-comment pagination repeated a cursor",
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        deletedCursors.add(pageInfo.endCursor);
        cursor = pageInfo.endCursor;
      } else {
        if (events.length !== expectedDeletedCount) {
          throw new V2RuntimeFailure(
            `GitHub GraphQL deleted-comment inventory was incomplete: ` +
              `${events.length} of ${expectedDeletedCount}`,
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        includeDeleted = false;
      }
    }
    if (includeComments) {
      const connection = pullRequest.comments;
      const pageInfo = connection?.pageInfo;
      if (
        !isPlainRecord(connection) ||
        !isNonNegativeSafeInteger(connection.totalCount) ||
        !Array.isArray(connection.nodes) ||
        connection.nodes.length > V2_DELETED_COMMENTS_PAGE_SIZE ||
        connection.nodes.length > connection.totalCount - edits.length ||
        !isValidV2GraphQlPageInfo(pageInfo, connection.nodes.length) ||
        pageInfo.hasNextPage !==
          (connection.nodes.length < connection.totalCount - edits.length)
      ) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL issue-comment edit connection was incomplete or inconsistent",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      if (expectedCommentCount === null) {
        expectedCommentCount = connection.totalCount;
      } else if (connection.totalCount !== expectedCommentCount) {
        throw new V2RuntimeFailure(
          "GitHub GraphQL issue-comment total count changed during pagination",
          { recoveryCode: "wait_then_reconcile" },
        );
      }
      pageObjects += connection.nodes.length;
      for (const edit of pageEdits) {
        const fingerprint = canonicalJson(edit);
        if (editIds.has(edit.id)) {
          throw poisonV2ObservedHistory(
            observedIssueCommentEdits,
            `GitHub GraphQL issue-comment ${edit.id} appeared more than once`,
          );
        }
        editIds.add(edit.id);
        editFingerprints.set(edit.id, fingerprint);
        edits.push(edit);
      }
      if (pageInfo.hasNextPage) {
        if (commentCursors.has(pageInfo.endCursor)) {
          throw new V2RuntimeFailure(
            "GitHub GraphQL issue-comment pagination repeated a cursor",
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        commentCursors.add(pageInfo.endCursor);
        commentCursor = pageInfo.endCursor;
      } else {
        if (edits.length !== expectedCommentCount) {
          throw new V2RuntimeFailure(
            `GitHub GraphQL issue-comment inventory was incomplete: ` +
              `${edits.length} of ${expectedCommentCount}`,
            { recoveryCode: "wait_then_reconcile" },
          );
        }
        includeComments = false;
      }
    }
    budget.consumeObjects(pageObjects, "pull-request comment history");
    includeBaseEpochOnNextPage = false;
  }
  retainV2ObservedHistoryRawIdentities(
    observedDeletedCommentEvents,
    events.map((event) => event.id),
    "deleted-comment event",
  );
  retainV2ObservedHistoryRawIdentities(
    observedIssueCommentEdits,
    edits
      .filter((edit) => edit.diagnosticSummary !== true)
      .map((edit) => edit.id),
    "issue-comment",
  );
  retainV2ObservedCarrierFingerprints(
    observedIssueCommentEdits,
    "graphql",
    edits
      .filter((edit) => edit.diagnosticSummary !== true)
      .map((edit) => [edit.id, canonicalJson(edit)]),
  );
  rememberV2ObservedHistoryCount(
    observedIssueCommentEdits,
    expectedCommentCount - edits.filter((edit) => edit.diagnosticSummary === true).length,
    "issue-comment",
  );
  return {
    baseEpoch,
    deletedCommentEvents: events.sort((left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
      compareV2OpaqueStringsAscending(left.id, right.id)
    ),
    issueCommentEdits: edits.sort((left, right) =>
      BigInt(left.id) < BigInt(right.id) ? -1 : BigInt(left.id) > BigInt(right.id) ? 1 : 0
    ),
  };
}

async function loadV2LatestBaseEpoch(client, config, budget, observedBaseEpoch) {
  const { data } = await client.request(
    "POST",
    "/graphql",
    {
      query: V2_DELETED_COMMENTS_QUERY,
      variables: {
        owner: config.owner,
        repo: config.repo,
        number: config.prNumber,
        cursor: null,
        commentCursor: null,
        includeDeleted: false,
        includeComments: false,
        includeBaseEpoch: true,
      },
    },
    { budget, safeRead: true },
  );
  budget.consumePage("pull-request latest base epoch");
  const pullRequest = data?.data?.repository?.pullRequest;
  const epochRead = inspectV2BaseEpochConnection(
    pullRequest?.baseEpochTimelineItems,
    observedBaseEpoch,
  );
  if (epochRead.error) throw epochRead.error;
  if (
    !isPlainRecord(data) ||
    (data.errors !== undefined &&
      (!Array.isArray(data.errors) || data.errors.length > 0)) ||
    !isPlainRecord(data.data) ||
    !isPlainRecord(data.data.repository) ||
    data.data.repository.nameWithOwner !== config.repository ||
    !isPlainRecord(pullRequest) ||
    pullRequest.number !== config.prNumber
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL latest base-epoch response was incomplete or inconsistent",
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
  budget.consumeObjects(2 + epochRead.nodeCount, "pull-request latest base epoch");
  return epochRead.value;
}

function assertV2BaseEpochUnchanged(expected, observed, boundary) {
  if (canonicalJson(expected) !== canonicalJson(observed)) {
    throw new V2RuntimeFailure(
      `The latest base epoch changed ${boundary}; refusing to reuse or duplicate a review request`,
      { gateOutcome: "pending", recoveryCode: "wait_then_reconcile", retrySafe: false },
    );
  }
}

function isV2ReviewRequestAfterBaseEpoch(comment, baseEpoch) {
  if (baseEpoch?.event === null || baseEpoch?.event === undefined) return "newer";
  const requestAt = isCanonicalUtcTimestamp(comment?.created_at)
    ? Date.parse(comment.created_at)
    : null;
  const epochAt = isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  if (requestAt === null || epochAt === null) return "ambiguous";
  if (requestAt > epochAt) return "newer";
  if (requestAt < epochAt) return "older";
  return "ambiguous";
}

function latchV2VisibleCommentHistoryNodes({
  pullRequest,
  includeDeleted,
  includeComments,
  observedDeletedCommentEvents,
  observedIssueCommentEdits,
  diagnosticSummaryIds,
  deletedEventsSeen,
  rawEventIds,
  rawEditIds,
}) {
  let pageEvents = [];
  let pageEdits = [];
  let error = null;
  if (includeDeleted) {
    try {
      const remaining = pullRequest?.timelineItems?.filteredCount;
      rememberV2ObservedHistoryCount(
        observedDeletedCommentEvents,
        isNonNegativeSafeInteger(remaining) &&
            isNonNegativeSafeInteger(deletedEventsSeen)
          ? deletedEventsSeen + remaining
          : null,
        "deleted-comment inventory",
        "lower bound",
      );
    } catch (caught) {
      error ??= caught;
    }
    try {
      const normalizedPage = normalizeAndRememberV2HistoryNodes(
        Array.isArray(pullRequest?.timelineItems?.nodes)
          ? pullRequest.timelineItems.nodes
          : [],
        normalizeV2DeletedCommentEvent,
        rememberV2ObservedDeletedCommentEvent,
        observedDeletedCommentEvents,
        (node) =>
          typeof node?.id === "string" && node.id.trim() !== ""
            ? node.id
            : null,
        rawEventIds,
        "deleted-comment event",
        v2DeletedCommentPartialFacts,
        true,
      );
      pageEvents = normalizedPage.normalized;
      error ??= normalizedPage.error;
    } catch (caught) {
      error ??= caught;
    }
  }
  if (includeComments) {
    try {
      const totalCount = pullRequest?.comments?.totalCount;
      const diagnosticSummaryCount = diagnosticSummaryIds instanceof Set
        ? diagnosticSummaryIds.size
        : 0;
      const adjustedCount = isNonNegativeSafeInteger(totalCount) &&
          totalCount >= diagnosticSummaryCount
        ? totalCount - diagnosticSummaryCount
        : null;
      if (diagnosticSummaryCount > 0) {
        // This adjusted page count may subtract a summary that GraphQL already
        // omitted, so it is only a lower bound; the completed inventory below
        // remains the exact fail-closed count check.
        rememberV2ObservedHistoryCountLowerBound(
          observedIssueCommentEdits,
          adjustedCount,
        );
      } else {
        rememberV2ObservedHistoryCount(
          observedIssueCommentEdits,
          totalCount,
          "issue-comment",
        );
      }
    } catch (caught) {
      error ??= caught;
    }
    try {
      const normalizedPage = normalizeAndRememberV2HistoryNodes(
        Array.isArray(pullRequest?.comments?.nodes)
          ? pullRequest.comments.nodes
          : [],
        (node) => normalizeV2IssueCommentHistoryEdit(node, diagnosticSummaryIds),
        (edit, observed) => {
          if (edit.diagnosticSummary === true) return;
          rememberV2ObservedIssueCommentEdit(edit, observed);
        },
        observedIssueCommentEdits,
        (node) => canonicalPositiveId(node?.databaseId),
        rawEditIds,
        "issue-comment",
        (node) => v2IssueCommentHistoryPartialFacts(node, diagnosticSummaryIds),
        false,
      );
      pageEdits = normalizedPage.normalized;
      error ??= normalizedPage.error;
    } catch (caught) {
      error ??= caught;
    }
  }
  return { pageEvents, pageEdits, error };
}

function rememberV2PageIssueCommentFingerprints(edits, fingerprints, observed) {
  let error = null;
  for (const edit of edits ?? []) {
    if (edit.diagnosticSummary === true) continue;
    const fingerprint = canonicalJson(edit);
    const previous = fingerprints.get(edit.id);
    if (previous !== undefined) {
      error ??= poisonV2ObservedHistory(
        observed,
        previous === fingerprint
          ? `GitHub GraphQL issue-comment ${edit.id} appeared more than once`
          : `GitHub GraphQL issue-comment ${edit.id} changed across paginated inventory`,
      );
      continue;
    }
    fingerprints.set(edit.id, fingerprint);
    try {
      rememberV2ObservedCarrierFingerprint(
        observed,
        "graphql",
        edit.id,
        fingerprint,
      );
    } catch (caught) {
      error ??= caught;
    }
  }
  return error;
}

function rememberV2ObservedCarrierFingerprint(
  observed,
  source,
  id,
  fingerprint,
) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const key = `${source}:${id}`;
  const previous = fingerprints.get(key);
  if (previous !== undefined && previous !== fingerprint) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed ${source} issue-comment ${id} changed`,
    );
  }
  fingerprints.set(key, fingerprint);
}

function isV2PendingReviewSubmissionTransition(previous, current) {
  const terminalStates = new Set([
    "COMMENTED",
    "APPROVED",
    "CHANGES_REQUESTED",
  ]);
  return isPlainRecord(previous) &&
    isPlainRecord(current) &&
    previous.state === "PENDING" &&
    previous.submittedAtAbsent === true &&
    terminalStates.has(current.state) &&
    current.submittedAtAbsent === false &&
    isCanonicalUtcTimestamp(current.submittedAt) &&
    hasV2SamePendingReviewBinding(previous, current);
}

function isV2PendingReviewDraftTransition(previous, current) {
  return isPlainRecord(previous) &&
    isPlainRecord(current) &&
    previous.state === "PENDING" &&
    current.state === "PENDING" &&
    previous.submittedAtAbsent === true &&
    current.submittedAtAbsent === true &&
    hasV2SamePendingReviewBinding(previous, current);
}

function isV2AdmittedPendingReviewTransition(previous, current) {
  return isV2PendingReviewDraftTransition(previous, current) ||
    isV2PendingReviewSubmissionTransition(previous, current);
}

function hasV2SameReviewIdentityAndProvenance(previous, current) {
  return previous.id === current.id &&
    canonicalJson(previous.author) === canonicalJson(current.author) &&
    canonicalJson(previous.appSlugs) === canonicalJson(current.appSlugs);
}

function hasV2SamePendingReviewBinding(previous, current) {
  return hasV2SameReviewIdentityAndProvenance(previous, current) &&
    previous.commitId === current.commitId;
}

function rememberV2ObservedReviewFingerprint(observed, id, review) {
  const current = fingerprintReview(review);
  const fingerprint = canonicalJson(current);
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  restoreV2PendingReviewAfterConfirmedDeletion(observed, id, current);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const key = `review-rest:${id}`;
  const previous = fingerprints.get(key);
  if (previous !== undefined && previous !== fingerprint) {
    let parsedPrevious;
    try {
      parsedPrevious = JSON.parse(previous);
    } catch {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed review-rest issue-comment ${id} changed`,
      );
    }
    // The protected property is the provider review's immutable identity and
    // provenance. An untimestamped PENDING review is an unsubmitted draft, so
    // GitHub can update its body before submission, then add terminal state,
    // body, commit binding, and submission time together. Those monotonic
    // draft transitions are snapshot churn; every terminal value remains
    // immutable and any identity/provenance drift still fails closed.
    if (!isV2AdmittedPendingReviewTransition(parsedPrevious, current)) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed review-rest issue-comment ${id} changed`,
      );
    }
  }
  clearV2PendingReviewDeletionConfirmation(observed, id);
  fingerprints.set(key, fingerprint);
}

function retainV2ObservedReviewFingerprints(observed, entries) {
  if (!(observed instanceof Map)) return [];
  assertV2ObservedHistoryNotPoisoned(observed);
  const current = new Map(entries ?? []);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const prefix = "review-rest:";
  const missingPendingReviews = [];
  for (const key of fingerprints.keys()) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (!current.has(id)) {
      const previous = parseV2ObservedReviewFingerprint(
        fingerprints.get(key),
        observed,
        id,
      );
      if (previous.state === "PENDING" && previous.submittedAtAbsent === true) {
        missingPendingReviews.push({ id, fingerprint: previous });
        continue;
      }
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed review-rest issue-comment ${id} disappeared`,
      );
    }
  }
  for (const [id, review] of current) {
    rememberV2ObservedReviewFingerprint(observed, id, review);
  }
  return missingPendingReviews;
}

function parseV2ObservedReviewFingerprint(value, observed, id) {
  try {
    const parsed = JSON.parse(value);
    if (
      !isPlainRecord(parsed) ||
      parsed.id !== String(id) ||
      typeof parsed.state !== "string" ||
      typeof parsed.submittedAtAbsent !== "boolean" ||
      !Array.isArray(parsed.appSlugs)
    ) {
      throw new Error("invalid review fingerprint");
    }
    return parsed;
  } catch {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed review-rest issue-comment ${id} has an invalid fingerprint`,
    );
  }
}

function recordV2PendingReviewDeletionConfirmation(observed, id) {
  if (!(observed instanceof Map)) return false;
  assertV2ObservedHistoryNotPoisoned(observed);
  let confirmations = observed.get(V2_PENDING_REVIEW_DELETION_CONFIRMATIONS);
  if (!(confirmations instanceof Map)) {
    confirmations = new Map();
    observed.set(V2_PENDING_REVIEW_DELETION_CONFIRMATIONS, confirmations);
  }
  const next = (confirmations.get(String(id)) || 0) + 1;
  confirmations.set(String(id), next);
  return next >= 2;
}

function clearV2PendingReviewDeletionConfirmation(observed, id) {
  if (!(observed instanceof Map)) return;
  const confirmations = observed.get(V2_PENDING_REVIEW_DELETION_CONFIRMATIONS);
  confirmations?.delete(String(id));
}

function confirmV2PendingReviewDeletion(observed, id, fingerprint) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed pending pull-request review ${id} lost its fingerprint before deletion confirmation`,
    );
  }
  const key = `review-rest:${id}`;
  if (fingerprints.get(key) !== canonicalJson(fingerprint)) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed pending pull-request review ${id} changed before deletion confirmation`,
    );
  }
  let deleted = observed.get(V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS);
  if (!(deleted instanceof Map)) {
    deleted = new Map();
    observed.set(V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS, deleted);
  }
  deleted.set(String(id), canonicalJson(fingerprint));
  fingerprints.delete(key);
  clearV2PendingReviewDeletionConfirmation(observed, id);
}

function restoreV2PendingReviewAfterConfirmedDeletion(observed, id, current) {
  if (!(observed instanceof Map)) return;
  const deleted = observed.get(V2_CONFIRMED_DELETED_PENDING_REVIEW_FINGERPRINTS);
  if (!(deleted instanceof Map)) return;
  const previous = deleted.get(String(id));
  if (previous === undefined) return;
  const parsedPrevious = parseV2ObservedReviewFingerprint(previous, observed, id);
  if (!isV2PendingReviewDraftTransition(parsedPrevious, current)) {
    throw poisonV2ObservedHistory(
      observed,
      `Confirmed-deleted pending pull-request review ${id} reappeared with a changed binding`,
    );
  }
  deleted.delete(String(id));
}

function retainV2ObservedCarrierFingerprints(observed, source, entries) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const current = new Map(entries ?? []);
  let fingerprints = observed.get(V2_OBSERVED_CARRIER_FINGERPRINTS);
  if (!(fingerprints instanceof Map)) {
    fingerprints = new Map();
    observed.set(V2_OBSERVED_CARRIER_FINGERPRINTS, fingerprints);
  }
  const prefix = `${source}:`;
  for (const [key, previous] of fingerprints) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length);
    if (!current.has(id)) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${source} issue-comment ${id} disappeared`,
      );
    }
    if (current.get(id) !== previous) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${source} issue-comment ${id} changed`,
      );
    }
  }
  for (const [id, fingerprint] of current) {
    rememberV2ObservedCarrierFingerprint(
      observed,
      source,
      id,
      fingerprint,
    );
  }
}

function rememberV2ObservedHistoryCount(
  observed,
  count,
  label,
  countField = "totalCount",
) {
  if (!(observed instanceof Map) || !isNonNegativeSafeInteger(count)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const previous = observed.get(V2_OBSERVED_HISTORY_COUNT_FLOOR);
  if (isNonNegativeSafeInteger(previous) && count < previous) {
    throw poisonV2ObservedHistory(
      observed,
      `Previously observed ${label} ${countField} decreased from ${previous} to ${count}`,
    );
  }
  observed.set(
    V2_OBSERVED_HISTORY_COUNT_FLOOR,
    isNonNegativeSafeInteger(previous) ? Math.max(previous, count) : count,
  );
}

function rememberV2ObservedHistoryCountLowerBound(observed, count) {
  if (!(observed instanceof Map) || !isNonNegativeSafeInteger(count)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const previous = observed.get(V2_OBSERVED_HISTORY_COUNT_FLOOR);
  observed.set(
    V2_OBSERVED_HISTORY_COUNT_FLOOR,
    isNonNegativeSafeInteger(previous) ? Math.max(previous, count) : count,
  );
}

function normalizeAndRememberV2HistoryNodes(
  nodes,
  normalize,
  remember,
  observed,
  rawIdentity,
  rawIdentitiesSeen,
  identityLabel,
  partialFacts,
  poisonValidDuplicates,
) {
  const normalized = [];
  let firstError = null;
  for (const node of nodes) {
    const identity = rawIdentity?.(node) ?? null;
    const previousIdentityState = identity === null
      ? undefined
      : rawIdentitiesSeen?.get(identity);
    let value;
    try {
      value = normalize(node);
      normalized.push(value);
    } catch (error) {
      const message = error?.message || String(error);
      if (identity !== null) {
        rememberV2ObservedHistoryRawIdentity(observed, identity);
        rawIdentitiesSeen?.set(identity, "malformed");
        if (previousIdentityState !== undefined) {
          const duplicateError = poisonV2ObservedHistory(
            observed,
            `GitHub GraphQL ${identityLabel} ${identity} appeared more than once`,
          );
          firstError ??= duplicateError;
        } else {
          try {
            rememberV2ObservedHistoryPartialFacts(
              observed,
              identity,
              partialFacts?.(node),
              identityLabel,
            );
          } catch (caught) {
            firstError ??= caught;
          }
        }
      }
      firstError ??= new V2RuntimeFailure(message, {
        recoveryCode: "wait_then_reconcile",
      });
      continue;
    }
    if (identity !== null) {
      rawIdentitiesSeen?.set(identity, "valid");
      if (
        previousIdentityState !== undefined &&
        (poisonValidDuplicates || previousIdentityState === "malformed")
      ) {
        const duplicateError = poisonV2ObservedHistory(
          observed,
          `GitHub GraphQL ${identityLabel} ${identity} appeared more than once`,
        );
        firstError ??= duplicateError;
      } else if (previousIdentityState === undefined) {
        try {
          rememberV2ObservedHistoryPartialFacts(
            observed,
            identity,
            partialFacts?.(node),
            identityLabel,
          );
        } catch (caught) {
          firstError ??= caught;
        }
      }
    }
    try {
      remember(value, observed);
    } catch (error) {
      firstError ??= error;
    }
  }
  return { normalized, error: firstError };
}

function rememberV2ObservedHistoryRawIdentity(observed, identity) {
  if (!(observed instanceof Map)) return;
  let identities = observed.get(V2_OBSERVED_HISTORY_RAW_IDENTITIES);
  if (!(identities instanceof Set)) {
    identities = new Set();
    observed.set(V2_OBSERVED_HISTORY_RAW_IDENTITIES, identities);
  }
  identities.add(identity);
}

function rememberV2ObservedHistoryPartialFacts(
  observed,
  identity,
  facts,
  identityLabel,
) {
  if (!(observed instanceof Map) || !isPlainRecord(facts)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  let identities = observed.get(V2_OBSERVED_HISTORY_PARTIAL_FACTS);
  if (!(identities instanceof Map)) {
    identities = new Map();
    observed.set(V2_OBSERVED_HISTORY_PARTIAL_FACTS, identities);
  }
  let remembered = identities.get(identity);
  if (!(remembered instanceof Map)) {
    remembered = new Map();
    identities.set(identity, remembered);
  }
  for (const [field, value] of Object.entries(facts)) {
    const fingerprint = canonicalJson(value);
    const previous = remembered.get(field);
    if (previous !== undefined && previous !== fingerprint) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${identityLabel} ${identity} ${field} changed`,
      );
    }
    remembered.set(field, fingerprint);
  }
}

function v2IssueCommentPartialFacts(value) {
  if (!isPlainRecord(value)) return {};
  const facts = {};
  if (typeof value.body === "string") facts.body = value.body;
  if (isCanonicalUtcTimestamp(value.createdAt)) facts.createdAt = value.createdAt;
  if (isCanonicalUtcTimestamp(value.updatedAt)) facts.updatedAt = value.updatedAt;
  if (
    Object.prototype.hasOwnProperty.call(value, "lastEditedAt") &&
    (value.lastEditedAt === null || isCanonicalUtcTimestamp(value.lastEditedAt))
  ) {
    facts.lastEditedAt = value.lastEditedAt;
  }
  return facts;
}

function v2IssueCommentHistoryPartialFacts(value, diagnosticSummaryIds) {
  const id = canonicalPositiveId(value?.databaseId);
  return id && diagnosticSummaryIds?.has(id) &&
      hasV2OfficialSummaryMarkerBody(value?.body)
    ? {}
    : v2IssueCommentPartialFacts(value);
}

function v2DeletedCommentPartialFacts(value) {
  if (!isPlainRecord(value)) return {};
  const facts = {};
  if (typeof value.__typename === "string" && value.__typename.trim() !== "") {
    facts.typename = value.__typename;
  }
  if (isCanonicalUtcTimestamp(value.createdAt)) facts.createdAt = value.createdAt;
  for (const field of ["actor", "deletedCommentAuthor"]) {
    const actor = v2DeletedCommentActorPartialFact(value[field]);
    if (actor !== undefined) facts[field] = actor;
  }
  return facts;
}

function v2DeletedCommentActorPartialFact(actor) {
  if (actor === null) return null;
  if (
    !isPlainRecord(actor) ||
    typeof actor.__typename !== "string" ||
    actor.__typename.trim() === "" ||
    typeof actor.login !== "string" ||
    actor.login.trim() === ""
  ) {
    return undefined;
  }
  return { typename: actor.__typename, login: actor.login };
}

function retainV2ObservedHistoryRawIdentities(
  observed,
  currentIdentities,
  identityLabel,
) {
  if (!(observed instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observed);
  const identities = observed.get(V2_OBSERVED_HISTORY_RAW_IDENTITIES);
  if (!(identities instanceof Set)) return;
  const current = new Set(currentIdentities ?? []);
  for (const identity of identities) {
    if (!current.has(identity)) {
      throw poisonV2ObservedHistory(
        observed,
        `Previously observed ${identityLabel} raw identity ${identity} disappeared`,
      );
    }
  }
}

function isValidV2GraphQlPageInfo(pageInfo, nodeCount) {
  return isPlainRecord(pageInfo) &&
    typeof pageInfo.hasNextPage === "boolean" &&
    (
      pageInfo.endCursor === null ||
      (typeof pageInfo.endCursor === "string" && pageInfo.endCursor.trim() !== "")
    ) &&
    !(pageInfo.hasNextPage && nodeCount === 0) &&
    !(pageInfo.hasNextPage && pageInfo.endCursor === null);
}

function retainV2ObservedDeletedCommentEvents(events, observedEvents) {
  if (!(observedEvents instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEvents);
  const current = new Map((events ?? []).map((event) => [
    event.id,
    canonicalJson(event),
  ]));
  for (const [id, fingerprint] of observedEvents) {
    if (typeof id === "symbol") continue;
    if (!current.has(id)) {
      throw new V2RuntimeFailure(
        `Previously observed deleted-comment event ${id} disappeared from later inventory`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    if (current.get(id) !== fingerprint) {
      throw poisonV2ObservedHistory(
        observedEvents,
        `Previously observed deleted-comment event ${id} changed in later inventory`,
      );
    }
  }
  for (const [id, fingerprint] of current) {
    observedEvents.set(id, fingerprint);
  }
}

function rememberV2ObservedDeletedCommentEvent(event, observedEvents) {
  if (!(observedEvents instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEvents);
  const fingerprint = canonicalJson(event);
  const previous = observedEvents.get(event.id);
  if (previous !== undefined && previous !== fingerprint) {
    throw poisonV2ObservedHistory(
      observedEvents,
      `Previously observed deleted-comment event ${event.id} changed in later inventory`,
    );
  }
  observedEvents.set(event.id, fingerprint);
}

function retainV2ObservedIssueCommentEdits(edits, observedEdits) {
  if (!(observedEdits instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEdits);
  const current = new Map((edits ?? []).map((edit) => [edit.id, edit]));
  for (const [id] of observedEdits) {
    if (typeof id === "symbol") continue;
    const edit = current.get(id);
    if (!edit || v2IssueCommentEditProof(edit) === null) {
      throw new V2RuntimeFailure(
        `Previously observed edit metadata for issue comment ${id} disappeared`,
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    rememberV2ObservedIssueCommentEdit(edit, observedEdits);
  }
  for (const edit of edits ?? []) {
    rememberV2ObservedIssueCommentEdit(edit, observedEdits);
  }
}

function rememberV2ObservedIssueCommentEdit(edit, observedEdits) {
  if (!(observedEdits instanceof Map)) return;
  assertV2ObservedHistoryNotPoisoned(observedEdits);
  const proof = v2IssueCommentEditProof(edit);
  const previous = observedEdits.get(edit.id);
  if (previous === undefined) {
    if (proof !== null) observedEdits.set(edit.id, proof);
    return;
  }
  if (
    proof === null ||
    proof.createdAt !== previous.createdAt ||
    Date.parse(proof.updatedAt) < Date.parse(previous.updatedAt) ||
    (
      previous.lastEditedAt !== null &&
      (
        proof.lastEditedAt === null ||
        Date.parse(proof.lastEditedAt) < Date.parse(previous.lastEditedAt)
      )
    )
  ) {
    throw poisonV2ObservedHistory(
      observedEdits,
      `Previously observed edit metadata for issue comment ${edit.id} moved backwards`,
    );
  }
  observedEdits.set(edit.id, proof);
}

function v2IssueCommentEditProof(edit) {
  const editedAt = isCanonicalUtcTimestamp(edit?.lastEditedAt)
    ? edit.lastEditedAt
    : null;
  if (
    !isCanonicalUtcTimestamp(edit?.createdAt) ||
    !isCanonicalUtcTimestamp(edit?.updatedAt) ||
    (editedAt === null && Date.parse(edit.updatedAt) <= Date.parse(edit.createdAt))
  ) {
    return null;
  }
  return {
    createdAt: edit.createdAt,
    updatedAt: edit.updatedAt,
    lastEditedAt: editedAt,
  };
}

function assertV2ObservedHistoryNotPoisoned(observed) {
  if (!(observed instanceof Map)) return;
  const message = observed.get(V2_OBSERVED_HISTORY_POISON);
  if (typeof message === "string") {
    throw new V2RuntimeFailure(message, { recoveryCode: "wait_then_reconcile" });
  }
}

function poisonV2ObservedHistory(observed, message) {
  if (observed instanceof Map) {
    observed.set(
      V2_OBSERVED_HISTORY_POISON,
      observed.get(V2_OBSERVED_HISTORY_POISON) || message,
    );
  }
  return new V2RuntimeFailure(message, { recoveryCode: "wait_then_reconcile" });
}

function normalizeV2DeletedCommentEvent(value) {
  // GitHub omits the deleted comment id, body, App provenance, and marker;
  // preserve the event as unknown rather than waiving it as a summary.
  if (
    !isPlainRecord(value) ||
    value.__typename !== "CommentDeletedEvent" ||
    typeof value.id !== "string" ||
    value.id.trim() === "" ||
    !isCanonicalUtcTimestamp(value.createdAt)
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL deleted-comment event was incomplete or inconsistent",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return {
    typename: value.__typename,
    id: value.id,
    createdAt: value.createdAt,
    actor: normalizeV2DeletedCommentActor(value.actor, "actor"),
    deletedCommentAuthor: normalizeV2DeletedCommentActor(
      value.deletedCommentAuthor,
      "deleted comment author",
    ),
  };
}

function normalizeV2IssueCommentEdit(value) {
  const id = canonicalPositiveId(value?.databaseId);
  if (
    !isPlainRecord(value) ||
    !id ||
    typeof value.body !== "string" ||
    !isCanonicalUtcTimestamp(value.createdAt) ||
    !isCanonicalUtcTimestamp(value.updatedAt) ||
    !(
      value.lastEditedAt === null ||
      isCanonicalUtcTimestamp(value.lastEditedAt)
    ) ||
    Date.parse(value.updatedAt) < Date.parse(value.createdAt) ||
    (
      value.lastEditedAt !== null &&
      (
        Date.parse(value.lastEditedAt) < Date.parse(value.createdAt) ||
        Date.parse(value.lastEditedAt) > Date.parse(value.updatedAt)
      )
    )
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL issue-comment edit metadata was incomplete or inconsistent",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return {
    id,
    body: value.body,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    lastEditedAt: value.lastEditedAt,
  };
}

function normalizeV2IssueCommentHistoryEdit(value, diagnosticSummaryIds) {
  const id = canonicalPositiveId(value?.databaseId);
  if (
    id &&
    diagnosticSummaryIds?.has(id) &&
    hasV2OfficialSummaryMarkerBody(value?.body)
  ) {
    return { id, diagnosticSummary: true };
  }
  return normalizeV2IssueCommentEdit(value);
}

function attachV2IssueCommentEditMetadata(
  issueComments,
  edits,
  observedIssueCommentEdits = null,
  diagnosticSummaryIds = new Set(),
) {
  if (!Array.isArray(issueComments) || !Array.isArray(edits)) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "REST and GraphQL issue-comment inventories were incomplete",
    );
  }
  const editsById = new Map(edits.map((edit) => [edit.id, edit]));
  if (editsById.size !== edits.length) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "GitHub GraphQL issue-comment inventory contained duplicate ids",
    );
  }
  const commentIds = new Set();
  const commentsById = new Map();
  for (const comment of issueComments) {
    const id = canonicalPositiveId(comment?.id);
    if (!id || commentIds.has(id)) {
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `REST issue-comment inventory contained duplicate or invalid id ${id || "unknown"}`,
      );
    }
    commentIds.add(id);
    commentsById.set(id, comment);
    const diagnosticSummary = isV2KnownOfficialSummary(comment);
    if (id && !diagnosticSummary) {
      rememberV2ObservedCarrierFingerprint(
        observedIssueCommentEdits,
        "rest",
        id,
        canonicalJson(fingerprintIssueComment(comment)),
      );
    }
    const edit = id ? editsById.get(id) : null;
    if (diagnosticSummary && (!edit || edit.diagnosticSummary === true)) continue;
    if (
      !edit ||
      edit.body !== comment.body ||
      Math.floor(Date.parse(edit.createdAt) / 1_000) !==
        Math.floor(Date.parse(comment.created_at) / 1_000) ||
      Math.floor(Date.parse(edit.updatedAt) / 1_000) !==
        Math.floor(Date.parse(comment.updated_at) / 1_000)
    ) {
      throw poisonV2ObservedHistory(
        observedIssueCommentEdits,
        `REST and GraphQL issue-comment metadata did not match for ${id || "unknown"}`,
      );
    }
    comment._v2LastEditedAt = edit.lastEditedAt;
    comment._v2GraphQlUpdatedAt = edit.updatedAt;
  }
  const unmatchedHistoryIds = [...editsById.keys()]
    .filter((id) => !commentIds.has(id));
  if (unmatchedHistoryIds.some((id) =>
    editsById.get(id)?.diagnosticSummary !== true
  )) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "REST and GraphQL issue-comment inventories have different id sets",
    );
  }
  const unmatchedRestIds = [...commentIds]
    .filter((id) => !editsById.has(id));
  if (unmatchedRestIds.some((id) =>
    !isV2OfficialPullRequestReviewSummary(commentsById.get(id))
  )) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      "REST and GraphQL issue-comment inventories have different id sets",
    );
  }
}

function normalizeV2DeletedCommentActor(actor, label) {
  if (actor === null) return null;
  if (
    !isPlainRecord(actor) ||
    typeof actor.__typename !== "string" ||
    actor.__typename.trim() === "" ||
    typeof actor.login !== "string" ||
    actor.login.trim() === ""
  ) {
    throw new V2RuntimeFailure(
      `GitHub GraphQL deleted-comment ${label} was incomplete or inconsistent`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return { typename: actor.__typename, login: actor.login };
}

function v2DeletedCommentBoundary(event) {
  return {
    comment: null,
    binding: null,
    id: `deleted:${event.id}`,
    revisionMs: Date.parse(event.createdAt),
    revisionAt: event.createdAt,
    headBound: false,
    permission: "physical-only",
    authorized: false,
    physicalOnlyReason: "deleted-comment-unknown-history",
  };
}

function inspectV2BaseEpochConnection(connection, observedBaseEpoch) {
  const latched = latchV2VisibleBaseEpoch(connection, observedBaseEpoch);
  if (
    !isPlainRecord(connection) ||
    !isNonNegativeSafeInteger(connection.filteredCount) ||
    !isNonNegativeSafeInteger(connection.pageCount) ||
    !Array.isArray(connection.nodes) ||
    connection.nodes.length > 1 ||
    connection.pageCount !== connection.nodes.length ||
    connection.nodes.length > connection.filteredCount ||
    (connection.filteredCount === 0) !== (connection.nodes.length === 0)
  ) {
    return {
      value: null,
      nodeCount: Array.isArray(connection?.nodes) ? connection.nodes.length : 0,
      error: latched.error ?? new V2RuntimeFailure(
        "GitHub GraphQL base-epoch connection was incomplete or inconsistent",
        { recoveryCode: "wait_then_reconcile" },
      ),
    };
  }
  return {
    value: {
      filteredCount: connection.filteredCount,
      event: latched.eventAvailable ? latched.event : null,
    },
    nodeCount: connection.nodes.length,
    error: latched.error,
  };
}

function latchV2VisibleBaseEpoch(connection, observedBaseEpoch) {
  const filteredCount = isNonNegativeSafeInteger(connection?.filteredCount)
    ? connection.filteredCount
    : null;
  let event;
  let eventAvailable = false;
  let error = null;
  if (Array.isArray(connection?.nodes)) {
    if (connection.nodes.length === 0 && filteredCount === 0) {
      event = null;
      eventAvailable = true;
    } else if (connection.nodes.length === 1) {
      try {
        event = normalizeV2BaseEpochEvent(connection.nodes[0]);
        eventAvailable = true;
      } catch (caught) {
        error = caught;
      }
    }
  }
  try {
    const observationError = rememberV2ObservedBaseEpoch(
      observedBaseEpoch,
      filteredCount,
      eventAvailable ? event : undefined,
    );
    error ??= observationError;
  } catch (caught) {
    error ??= caught;
  }
  return { event, eventAvailable, error };
}

function rememberV2ObservedBaseEpoch(observed, filteredCount, event) {
  if (!(observed instanceof Map)) return null;
  assertV2ObservedHistoryNotPoisoned(observed);
  let error = null;
  if (isNonNegativeSafeInteger(filteredCount)) {
    const previousCount = observed.get(V2_OBSERVED_BASE_EPOCH_COUNT_FLOOR);
    if (
      isNonNegativeSafeInteger(previousCount) &&
      filteredCount < previousCount
    ) {
      error = new V2RuntimeFailure(
        `Previously observed base-epoch filteredCount decreased from ` +
          `${previousCount} to ${filteredCount}`,
        { recoveryCode: "wait_then_reconcile" },
      );
    } else {
      observed.set(
        V2_OBSERVED_BASE_EPOCH_COUNT_FLOOR,
        isNonNegativeSafeInteger(previousCount)
          ? Math.max(previousCount, filteredCount)
          : filteredCount,
      );
    }
  }
  if (event === undefined) return error;
  const previous = observed.get(V2_OBSERVED_BASE_EPOCH_LATEST);
  if (event === null) {
    if (isPlainRecord(previous)) {
      error ??= new V2RuntimeFailure(
        `Previously observed base-epoch event ${previous.event.id} ` +
          "disappeared from the latest-event inventory",
        { recoveryCode: "wait_then_reconcile" },
      );
    }
    return error;
  }
  const fingerprint = canonicalJson(event);
  if (!isPlainRecord(previous)) {
    observed.set(V2_OBSERVED_BASE_EPOCH_LATEST, { event, fingerprint });
    return error;
  }
  if (event.id === previous.event.id) {
    if (fingerprint !== previous.fingerprint) {
      return poisonV2ObservedHistory(
        observed,
        `Previously observed base-epoch event ${event.id} changed`,
      );
    }
    return error;
  }
  const order = Date.parse(event.createdAt) - Date.parse(previous.event.createdAt);
  if (order > 0) {
    observed.set(V2_OBSERVED_BASE_EPOCH_LATEST, { event, fingerprint });
    return error;
  }
  if (order === 0) {
    return poisonV2ObservedHistory(
      observed,
      `Base-epoch events ${previous.event.id} and ${event.id} have ambiguous ordering`,
    );
  }
  error ??= new V2RuntimeFailure(
    `Latest base-epoch event moved backwards from ${previous.event.id} ` +
      `to ${event.id}`,
    { recoveryCode: "wait_then_reconcile" },
  );
  return error;
}

function normalizeV2BaseEpochEvent(value) {
  if (
    !isPlainRecord(value) ||
    typeof value.id !== "string" ||
    value.id.trim() === "" ||
    !isCanonicalUtcTimestamp(value.createdAt)
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL base-epoch event was incomplete or inconsistent",
    );
  }
  const actor = normalizeV2BaseEpochActor(value.actor);
  if (value.__typename === "BaseRefChangedEvent") {
    if (
      typeof value.previousRefName !== "string" ||
      value.previousRefName.trim() === "" ||
      typeof value.currentRefName !== "string" ||
      value.currentRefName.trim() === ""
    ) {
      throw new V2RuntimeFailure(
        "GitHub GraphQL base-ref-change event was incomplete or inconsistent",
      );
    }
    return {
      typename: value.__typename,
      id: value.id,
      createdAt: value.createdAt,
      previousRefName: value.previousRefName,
      currentRefName: value.currentRefName,
      actor,
    };
  }
  if (value.__typename === "BaseRefForcePushedEvent") {
    const beforeSha = normalizeV2OptionalGraphQlCommit(value.beforeCommit, "before");
    const afterSha = normalizeV2OptionalGraphQlCommit(value.afterCommit, "after");
    const refName = value.ref === null
      ? null
      : isPlainRecord(value.ref) &&
          typeof value.ref.name === "string" &&
          value.ref.name.trim() !== ""
        ? value.ref.name
        : undefined;
    if (refName === undefined) {
      throw new V2RuntimeFailure(
        "GitHub GraphQL base-ref-force-push ref was incomplete or inconsistent",
      );
    }
    return {
      typename: value.__typename,
      id: value.id,
      createdAt: value.createdAt,
      beforeSha,
      afterSha,
      refName,
      actor,
    };
  }
  throw new V2RuntimeFailure(
    "GitHub GraphQL base-epoch response returned an unexpected timeline event",
  );
}

function normalizeV2BaseEpochActor(actor) {
  if (actor === null) return null;
  if (
    !isPlainRecord(actor) ||
    typeof actor.__typename !== "string" ||
    actor.__typename.trim() === "" ||
    typeof actor.login !== "string" ||
    actor.login.trim() === ""
  ) {
    throw new V2RuntimeFailure(
      "GitHub GraphQL base-epoch actor was incomplete or inconsistent",
    );
  }
  return { typename: actor.__typename, login: actor.login };
}

function normalizeV2OptionalGraphQlCommit(commit, position) {
  if (commit === null) return null;
  const oid = String(commit?.oid || "");
  if (!isPlainRecord(commit) || !FULL_SHA.test(oid) || oid !== oid.toLowerCase()) {
    throw new V2RuntimeFailure(
      `GitHub GraphQL base-ref-force-push ${position} commit was incomplete or inconsistent`,
    );
  }
  return oid;
}

async function loadV2PullRequest(client, config, budget) {
  const { data } = await client.request(
    "GET",
    `${config.repoPath}/pulls/${config.prNumber}`,
    undefined,
    { budget, safeRead: true },
  );
  budget?.consumeObjects(1, "pull-request metadata");
  if (
    !isPlainRecord(data) ||
    data.number !== config.prNumber ||
    !FULL_SHA.test(String(data.head?.sha || "")) ||
    !FULL_SHA.test(String(data.base?.sha || "")) ||
    !(
      data.merge_commit_sha === null ||
      FULL_SHA.test(String(data.merge_commit_sha || ""))
    ) ||
    !Number.isSafeInteger(data.base?.repo?.id) ||
    data.base.repo.id <= 0 ||
    data.base.repo.full_name !== config.repository ||
    typeof data.base?.ref !== "string" ||
    data.base.ref.trim() === "" ||
    !Number.isSafeInteger(data.head?.repo?.id) ||
    data.head.repo.id <= 0 ||
    typeof data.head.repo.full_name !== "string" ||
    typeof data.head?.ref !== "string" ||
    data.head.ref.trim() === "" ||
    !isPlainRecord(data.head?.user) ||
    typeof data.head.user.type !== "string" ||
    !isPlainRecord(data.user) ||
    typeof data.user.type !== "string" ||
    (data.state !== "open" && data.state !== "closed") ||
    typeof data.draft !== "boolean" ||
    typeof data.merged !== "boolean" ||
    !(data.merged_at === null || isCanonicalUtcTimestamp(data.merged_at)) ||
    data.merged !== (data.merged_at !== null) ||
    (data.state === "open" && data.merged) ||
    !isNonNegativeSafeInteger(data.comments) ||
    !isNonNegativeSafeInteger(data.commits)
  ) {
    throw new V2RuntimeFailure("GitHub pull-request response was incomplete or inconsistent");
  }
  return data;
}

function requireV2ActorShape(actor, label) {
  if (
    !isPlainRecord(actor) ||
    typeof actor.login !== "string" ||
    actor.login.trim() === "" ||
    typeof actor.type !== "string" ||
    actor.type.trim() === ""
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete author identity`);
  }
}

function requireV2OptionalAppShape(value, label) {
  for (const [field, app] of [
    ["app", value.app],
    ["performed_via_github_app", value.performed_via_github_app],
  ]) {
    if (app == null) continue;
    if (!isPlainRecord(app) || typeof app.slug !== "string" || app.slug.trim() === "") {
      throw new V2RuntimeFailure(`${label} has an incomplete ${field} identity`);
    }
  }
}

function requireV2IssueCommentShape(comment, label) {
  const id = canonicalPositiveId(comment?.id);
  if (
    !isPlainRecord(comment) ||
    !id ||
    typeof comment.body !== "string" ||
    typeof comment.html_url !== "string" ||
    comment.html_url.trim() === "" ||
    !isCanonicalUtcTimestamp(comment.created_at) ||
    !isCanonicalUtcTimestamp(comment.updated_at) ||
    Date.parse(comment.updated_at) < Date.parse(comment.created_at)
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent comment shape`);
  }
  requireV2ActorShape(comment.user, label);
  requireV2OptionalAppShape(comment, label);
}

function requireV2ReviewShape(review, label) {
  const reviewStates = new Set([
    "PENDING",
    "COMMENTED",
    "APPROVED",
    "CHANGES_REQUESTED",
    "DISMISSED",
  ]);
  // GitHub's REST API can represent an in-progress review by omitting
  // `submitted_at` rather than returning null. Preserve the existing handling
  // of a present timestamp, but recognize either absent form only for PENDING.
  const submittedAtIsValid =
    review?.submitted_at === null || review?.submitted_at === undefined
      ? review?.state === "PENDING"
      : isCanonicalUtcTimestamp(review?.submitted_at);
  if (
    !isPlainRecord(review) ||
    !canonicalPositiveId(review.id) ||
    !reviewStates.has(review.state) ||
    typeof review.body !== "string" ||
    !FULL_SHA.test(String(review.commit_id || "")) ||
    typeof review.html_url !== "string" ||
    review.html_url.trim() === "" ||
    !submittedAtIsValid
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent review shape`);
  }
  requireV2ActorShape(review.user, label);
  requireV2OptionalAppShape(review, label);
}

function requireV2ReactionShape(reactionValue, label) {
  const reactionContents = new Set([
    "+1",
    "-1",
    "laugh",
    "confused",
    "heart",
    "hooray",
    "rocket",
    "eyes",
  ]);
  if (
    !isPlainRecord(reactionValue) ||
    !canonicalPositiveId(reactionValue.id) ||
    !reactionContents.has(reactionValue.content) ||
    !isCanonicalUtcTimestamp(reactionValue.created_at)
  ) {
    throw new V2RuntimeFailure(`${label} has an incomplete or inconsistent reaction shape`);
  }
  requireV2ActorShape(reactionValue.user, label);
}

function isOpenV2PullRequest(pullRequest) {
  return pullRequest.state === "open" &&
    pullRequest.merged === false &&
    pullRequest.merged_at === null;
}

async function writeV2StickyBestEffort(client, config, context, report, {
  allowUpdate = false,
  beforeWrite = null,
} = {}) {
  try {
    const budget = new V2SnapshotBudget(config);
    const comments = await client.paginate(
      `${config.repoPath}/issues/${config.prNumber}/comments`,
      {
        budget,
        label: "sticky-comment lookup",
        validate: requireV2IssueCommentShape,
      },
    );
    const stickyCandidates = comments
      .filter((comment) =>
        canonicalPositiveId(comment?.id) && isV2CanonicalActionsSticky(comment, config)
      )
      .sort(compareV2CanonicalIdsAscending);
    const stickyMarkers = comments.filter((comment) =>
      isV2StickyCommentBody(comment?.body)
    );
    if (stickyCandidates.length > 1) {
      console.warn(
        `Found ${stickyCandidates.length} canonical v2 sticky diagnostics; ` +
          "preserving them without mutation",
      );
      return;
    }
    if (stickyCandidates.length === 0 && stickyMarkers.length > 0) {
      console.warn(
        "Found sticky-looking diagnostics without canonical Actions binding; preserving them without mutation",
      );
      return;
    }
    if (stickyCandidates.length === 1 && !allowUpdate) return;
    const body = buildV2StickyCommentBody(report, context);
    if (typeof beforeWrite === "function") await beforeWrite();
    if (stickyCandidates.length === 1) {
      await client.request(
        "PATCH",
        `${config.repoPath}/issues/comments/${stickyCandidates[0].id}`,
        { body },
        { safeRead: false },
      );
    } else {
      await client.request(
        "POST",
        `${config.repoPath}/issues/${config.prNumber}/comments`,
        { body },
        { safeRead: false },
      );
    }
  } catch (error) {
    if (error instanceof V2StaleFailure) throw error;
    console.warn(`best-effort sticky report was not persisted: ${error.message}`);
  }
}

function normalizedV2FindingCount(artifact) {
  if (Number.isSafeInteger(artifact?.findingCount) && artifact.findingCount > 0) {
    return artifact.findingCount;
  }
  return Array.isArray(artifact?.samples) && artifact.samples.length > 0
    ? artifact.samples.length
    : 1;
}

function selectLatestV2RequestEpoch(requests) {
  const candidates = [];
  for (const request of requests ?? []) {
    const comment = request?.comment;
    const id = canonicalPositiveId(comment?.id);
    if (
      !id ||
      !isCanonicalUtcTimestamp(comment?.created_at) ||
      !isCanonicalUtcTimestamp(comment?.updated_at) ||
      Date.parse(comment.updated_at) < Date.parse(comment.created_at)
    ) {
      return {
        selected: null,
        error: `Review request ${id || "<unknown>"} has invalid ordering metadata`,
      };
    }
    candidates.push({
      ...request,
      id,
      revisionMs: Date.parse(comment.updated_at),
    });
  }
  candidates.sort(compareV2RequestEpochNewestFirst);
  return { selected: candidates[0] || null, error: null };
}

function compareV2RequestEpochNewestFirst(left, right) {
  const byRevision = right.revisionMs - left.revisionMs;
  if (byRevision !== 0) return byRevision;
  const leftId = BigInt(left.id);
  const rightId = BigInt(right.id);
  return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
}

function compareV2ProviderObjectsById(left, right) {
  const leftId = BigInt(canonicalPositiveId(left?.id));
  const rightId = BigInt(canonicalPositiveId(right?.id));
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function compareV2ReactionSignalsNewestFirst(left, right) {
  const byTime = right.createdMs - left.createdMs;
  if (byTime !== 0) return byTime;
  const leftId = BigInt(left.id);
  const rightId = BigInt(right.id);
  return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
}

function compareTerminalArtifactsNewestFirst(left, right) {
  const byTime = Date.parse(right.createdAt) - Date.parse(left.createdAt);
  if (byTime !== 0) return byTime;
  if (left.source !== right.source) return 0;
  const leftId = BigInt(String(left.id));
  const rightId = BigInt(String(right.id));
  return rightId > leftId ? 1 : rightId < leftId ? -1 : 0;
}

function findCrossChannelTimestampConflicts(artifacts) {
  const groups = new Map();
  for (const artifact of artifacts) {
    const headSha = String(artifact.headSha || "").toLowerCase();
    const second = Math.floor(Date.parse(artifact.createdAt) / 1_000);
    const key = `${headSha}\u0000${second}`;
    const group = groups.get(key) || [];
    group.push(artifact);
    groups.set(key, group);
  }
  const conflicts = [];
  for (const group of groups.values()) {
    if (new Set(group.map((artifact) => artifact.source)).size > 1) {
      const newestCreatedAt = group.reduce((newest, artifact) =>
        Date.parse(artifact.createdAt) > Date.parse(newest)
          ? artifact.createdAt
          : newest,
      group[0].createdAt);
      const second = Math.floor(Date.parse(newestCreatedAt) / 1_000);
      conflicts.push({
        message:
          `Cross-channel Codex terminal artifacts share ambiguous second ` +
          `${new Date(second * 1_000).toISOString()} on commit ${group[0].headSha}`,
        createdAt: newestCreatedAt,
        headSha: group[0].headSha,
      });
    }
  }
  return conflicts;
}

function compareV2IssueCommentsOldestFirst(left, right) {
  const leftTime = isCanonicalUtcTimestamp(left?.created_at)
    ? Date.parse(left.created_at)
    : null;
  const rightTime = isCanonicalUtcTimestamp(right?.created_at)
    ? Date.parse(right.created_at)
    : null;
  if (leftTime !== null && rightTime !== null && leftTime !== rightTime) {
    return leftTime - rightTime;
  }
  const leftId = BigInt(canonicalPositiveId(left?.id));
  const rightId = BigInt(canonicalPositiveId(right?.id));
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function compareV2CanonicalIdsAscending(left, right) {
  const leftId = BigInt(canonicalPositiveId(left?.id));
  const rightId = BigInt(canonicalPositiveId(right?.id));
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function compareV2LineageBoundaryIdsAscending(left, right) {
  const leftNumeric = canonicalPositiveId(left?.id);
  const rightNumeric = canonicalPositiveId(right?.id);
  if (leftNumeric && rightNumeric) {
    const leftId = BigInt(leftNumeric);
    const rightId = BigInt(rightNumeric);
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return compareV2OpaqueStringsAscending(left?.id, right?.id);
}

function compareV2OpaqueStringsAscending(left, right) {
  const leftValue = String(left ?? "");
  const rightValue = String(right ?? "");
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

function hasExactProviderIdentity(value, { allowMissingApp = false } = {}) {
  if (
    value?.user?.login !== OFFICIAL_CODEX_BOT_LOGIN ||
    value?.user?.type !== "Bot"
  ) {
    return false;
  }
  const apps = [value?.app, value?.performed_via_github_app]
    .filter((app) => app != null);
  return apps.every((app) => app?.slug === OFFICIAL_CODEX_APP_SLUG) &&
    (allowMissingApp || apps.length > 0);
}

function hasV2OfficialSummaryMarkerBody(body) {
  if (typeof body !== "string") return false;
  const marker = V2_CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER;
  return body === marker ||
    body.startsWith(`${marker}\n`) ||
    body.startsWith(`${marker}\r\n`);
}

function isV2OfficialPullRequestReviewSummary(comment) {
  return hasExactProviderIdentity(comment) &&
    hasV2OfficialSummaryMarkerBody(comment?.body);
}

function reduceV2SecurityReviewEvidence({
  securityArtifacts = [],
  securityErrors = [],
  headSha = "",
  baseEpoch = null,
} = {}) {
  // Security Review is an optional lane evaluated with its own closed
  // templates. Its absence never blocks, and its clean/inline-parent artifacts
  // never satisfy the required Code Review lane on their own. An unedited
  // malformed/non-clean Security Review artifact can be superseded only by a
  // strictly newer unedited official clean Security Review receipt whose
  // commit resolves unambiguously to the exact current head (and after any
  // observed base retarget epoch). Edited comments and provenance/ordering
  // errors are never superseded.
  const normalizedHeadSha = String(headSha || "").toLowerCase();
  const artifacts = securityArtifacts ?? [];
  const errors = (securityErrors ?? []).map(normalizeV2EvidenceError);
  if (artifacts.length === 0 && errors.length === 0) {
    return {
      status: "absent",
      blockingErrors: [],
      indeterminate: 0,
      hasEditedArtifact: false,
      hasUnrecoverableError: false,
      currentHeadClean: null,
      inlineParentCount: 0,
    };
  }
  const hasBaseEpoch = baseEpoch?.event !== null && baseEpoch?.event !== undefined;
  const baseEpochMs = hasBaseEpoch &&
    isCanonicalUtcTimestamp(baseEpoch.event.createdAt)
    ? Date.parse(baseEpoch.event.createdAt)
    : null;
  const persistentErrors = errors.map((error) => error.message);
  const recoverableErrors = [];
  let hasEditedArtifact = false;
  let currentHeadClean = null;
  let latestCurrentHeadCleanMs = null;
  let inlineParentCount = 0;

  for (const artifact of artifacts) {
    if (artifact.edited === true) {
      hasEditedArtifact = true;
      persistentErrors.push(
        artifact.reason ||
          `Edited Codex Security Review ${artifact.source} ${artifact.id} has unobservable prior body history`,
      );
      continue;
    }
    if (artifact.orderingError) {
      persistentErrors.push(artifact.orderingError);
      continue;
    }
    if (artifact.kind === "malformed") {
      const createdMs = isCanonicalUtcTimestamp(artifact.createdAt)
        ? Date.parse(artifact.createdAt)
        : Number.NaN;
      const message = artifact.reason ||
        `Codex Security Review ${artifact.source}:${artifact.id} has invalid format`;
      if (Number.isFinite(createdMs)) {
        recoverableErrors.push({ message, createdMs });
      } else {
        persistentErrors.push(message);
      }
      continue;
    }
    if (artifact.kind === "inline-parent") {
      inlineParentCount += 1;
      continue;
    }
    if (artifact.kind === "clean") {
      const createdMs = isCanonicalUtcTimestamp(artifact.createdAt)
        ? Date.parse(artifact.createdAt)
        : Number.NaN;
      const resolvedHeadSha = String(artifact.resolvedHeadSha || "").toLowerCase();
      if (
        !artifact.resolutionError &&
        FULL_SHA.test(normalizedHeadSha) &&
        resolvedHeadSha === normalizedHeadSha &&
        Number.isFinite(createdMs) &&
        (!hasBaseEpoch || (baseEpochMs !== null && createdMs > baseEpochMs))
      ) {
        if (latestCurrentHeadCleanMs === null || createdMs > latestCurrentHeadCleanMs) {
          latestCurrentHeadCleanMs = createdMs;
          currentHeadClean = artifact;
        }
      }
      continue;
    }
    persistentErrors.push(
      `Unrecognized Codex Security Review artifact kind for ${artifact.source}:${artifact.id}`,
    );
  }

  const unrecoveredErrors = recoverableErrors
    .filter((item) =>
      latestCurrentHeadCleanMs === null || latestCurrentHeadCleanMs <= item.createdMs
    )
    .map((item) => item.message);
  const blockingErrors = [...persistentErrors, ...unrecoveredErrors];
  return {
    status: blockingErrors.length > 0 ? "blocked" : "pass",
    blockingErrors,
    indeterminate: blockingErrors.length,
    hasEditedArtifact,
    hasUnrecoverableError: persistentErrors.length > 0,
    currentHeadClean,
    inlineParentCount,
  };
}

function aggregateV2ReviewLaneDecisions(codeDecisionEvidence, securityEvidence) {
  if (!securityEvidence || securityEvidence.status !== "blocked") {
    return codeDecisionEvidence;
  }
  const firstSecurityError = oneLine(
    securityEvidence.blockingErrors[0],
    "invalid Codex Security Review evidence",
  );
  const counts = {
    ...codeDecisionEvidence.counts,
    indeterminate: Number.isSafeInteger(codeDecisionEvidence.counts?.indeterminate)
      ? codeDecisionEvidence.counts.indeterminate + securityEvidence.indeterminate
      : securityEvidence.indeterminate,
  };
  if (codeDecisionEvidence.decision.gateOutcome === "success") {
    return {
      ...codeDecisionEvidence,
      counts,
      decision: {
        gateOutcome: "pending",
        reason: `Codex Security Review evidence is invalid or incomplete: ${firstSecurityError}`,
        recoveryCode: "request_clean_generation",
        requiresReplacementPr: securityEvidence.hasUnrecoverableError === true,
        securityReviewBlocker: {
          codeReviewPassed: true,
          hasEditedArtifact: securityEvidence.hasEditedArtifact === true,
          hasUnrecoverableArtifact: securityEvidence.hasUnrecoverableError === true,
        },
      },
    };
  }
  return {
    ...codeDecisionEvidence,
    counts,
    decision: {
      ...codeDecisionEvidence.decision,
      reason: `${codeDecisionEvidence.decision.reason}; Codex Security Review blocker: ${firstSecurityError}`,
      securityReviewBlocker: {
        codeReviewPassed: false,
        hasEditedArtifact: securityEvidence.hasEditedArtifact === true,
        hasUnrecoverableArtifact: securityEvidence.hasUnrecoverableError === true,
      },
    },
  };
}

function selectV2NativeReviewCompletion(comments, headSha, baseEpoch, { timed = false } = {}) {
  const summaries = (comments ?? []).filter(isV2OfficialPullRequestReviewSummary);
  if (summaries.length !== 1 || !FULL_SHA.test(headSha)) return null;
  const comment = summaries[0];
  const id = canonicalPositiveId(comment.id);
  if (
    !id || !isCanonicalUtcTimestamp(comment.created_at) ||
    !isCanonicalUtcTimestamp(comment.updated_at) ||
    Date.parse(comment.updated_at) < Date.parse(comment.created_at)
  ) return null;
  // The typed v1 frame is optional supplemental evidence. Display prose,
  // unknown versions and malformed frames retain diagnostic-only treatment.
  const frames = [...comment.body.matchAll(
    /^<!-- codex-review-state:v1 (.+) -->\r?$/gmu,
  )];
  if (frames.length !== 1 || frames[0].index !== comment.body.indexOf("\n") + 1) {
    return null;
  }
  let state;
  try {
    state = JSON.parse(frames[0][1]);
  } catch {
    return null;
  }
  const review = isPlainRecord(state) && state.code_review;
  if (
    !isPlainRecord(review) || review.commit_sha !== headSha ||
    review.status !== "completed" || review.has_any_findings !== false ||
    review.has_unresolved_findings !== false
  ) return null;
  let completedAt = null;
  if (baseEpoch?.event != null) {
    const epochAt = baseEpoch.event.createdAt;
    if (!isCanonicalUtcTimestamp(epochAt)) return null;
    if (timed) {
      completedAt = readV2NativeCodeReviewCompletedAt(comment, headSha);
      // The timeline can be second-resolution. Do not order two events in
      // the same second using the extra precision of only one of them.
      if (completedAt === null ||
        Math.floor(Date.parse(completedAt) / 1_000) * 1_000 <= Date.parse(epochAt)) {
        return null;
      }
    } else if (Date.parse(comment.created_at) <= Date.parse(epochAt)) {
      // An aggregate edit is not a new review. The old path only trusts the
      // original creation time; the timed path needs a separate PR reaction.
      return null;
    }
  } else if (timed) {
    return null;
  }
  // Protect code-review state and carrier provenance. Display/footer updates,
  // security-review activity and the aggregate's edit clock are not that state.
  const appIdentity = (app) => app == null ? null : ({
    id: app.id ?? null, slug: app.slug,
    owner: app.owner == null ? null : { id: app.owner.id, login: app.owner.login },
  });
  const fingerprint = canonicalJson({
    id, headSha, createdAt: comment.created_at, url: comment.html_url,
    user: { id: comment.user.id ?? null, login: comment.user.login, type: comment.user.type },
    app: appIdentity(comment.app),
    performedViaApp: appIdentity(comment.performed_via_github_app),
    ...(timed ? { completedAt } : {}),
    codeReview: {
      commitSha: review.commit_sha, status: review.status,
      hasAnyFindings: review.has_any_findings,
      hasUnresolvedFindings: review.has_unresolved_findings,
    },
  });
  return { id, headSha, comment, fingerprint, completedAt };
}

function readV2NativeCodeReviewCompletedAt(comment, headSha) {
  const lines = comment.body.split(/\r?\n/u);
  const header = "| Review | Status | Commit | Review trigger |";
  const table = lines.indexOf(header);
  if (table < 0 || table !== lines.lastIndexOf(header) ||
    lines[table + 1] !== "| --- | --- | --- | --- |") return null;
  const rows = [];
  for (let index = table + 2; index < lines.length && lines[index].startsWith("|"); index += 1) {
    if (lines[index].startsWith("| 📝 **Code Review** |")) rows.push(lines[index]);
  }
  if (rows.length !== 1) return null;
  const match = /^\| 📝 \*\*Code Review\*\* \| ✅ \*\*Completed\*\* <relative-time datetime="([^"]+)">\1<\/relative-time> \| `([a-f0-9]{7,40})` \| [^|]+ \|$/u.exec(rows[0]);
  if (!match || !headSha.startsWith(match[2])) return null;
  const completedAt = match[1];
  const timestamp = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/u.exec(completedAt);
  if (!timestamp || !isCanonicalUtcTimestamp(`${timestamp[1]}.${(timestamp[2] ?? "").slice(0, 3).padEnd(3, "0")}Z`)) {
    return null;
  }
  const completedMs = Date.parse(completedAt);
  if (!Number.isFinite(completedMs) || completedMs < Date.parse(comment.created_at) ||
    completedMs >= Math.floor(Date.parse(comment.updated_at) / 1_000) * 1_000 + 1_000) return null;
  return completedAt;
}

async function loadV2NativeReviewCompletion(
  client, config, budget, comments, headSha, baseEpoch, observedIssueCommentEdits,
) {
  let completion = selectV2NativeReviewCompletion(comments, headSha, baseEpoch);
  if (!completion) {
    completion = selectV2NativeReviewCompletion(comments, headSha, baseEpoch, { timed: true });
    if (!completion) return null;
    const botId = canonicalPositiveId(completion.comment.user.id);
    if (!botId) return null;
    // Only the verifier has issues: read. Keep controller adoption on its
    // existing summarized-state path, with no extra permissions or triggers.
    const reactions = await client.paginate(
      `${config.repoPath}/issues/${config.prNumber}/reactions`,
      { budget, label: "pull-request body reactions", validate: requireV2ReactionShape },
    );
    // The PR-reaction endpoint can label the real connector as User. Bind
    // the immutable account ID to the authenticated summary author instead.
    const official = reactions.filter(({ user }) =>
      user.login === OFFICIAL_CODEX_BOT_LOGIN && canonicalPositiveId(user.id) === botId
    );
    const thumbs = official.filter(({ content }) => content === "+1");
    const plusOne = thumbs.length === 1 ? thumbs[0] : null;
    if (!plusOne ||
      Date.parse(plusOne.created_at) < Math.floor(Date.parse(completion.completedAt) / 1_000) * 1_000 ||
      official.some(({ content, created_at }) =>
        content === "eyes" && Date.parse(created_at) >= Date.parse(plusOne.created_at))) return null;
    completion.reaction = fingerprintReaction(plusOne);
  }
  await exactRefetchV2NativeReviewCompletion(
    client, config, budget, completion, baseEpoch, observedIssueCommentEdits,
  );
  return completion;
}

async function exactRefetchV2NativeReviewCompletion(
  client, config, budget, completion, baseEpoch, observedIssueCommentEdits,
) {
  let current;
  try {
    ({ data: current } = await client.request(
      "GET", `${config.repoPath}/issues/comments/${completion.id}`, undefined,
      { budget, safeRead: true },
    ));
  } catch (error) {
    if (error?.httpStatus !== 404) throw error;
    throw new V2RuntimeFailure("Native Codex completion disappeared during readback", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  budget.consumeObjects(1, `native review completion readback ${completion.id}`);
  requireV2IssueCommentShape(current, "native review completion readback");
  if (
    canonicalPositiveId(current.id) !== completion.id ||
    !isV2OfficialPullRequestReviewSummary(current)
  ) {
    throw poisonV2ObservedHistory(
      observedIssueCommentEdits,
      `Native Codex summary ${completion.id} changed identity or lost its current marker`,
    );
  }
  const mode = { timed: completion.completedAt !== null };
  const reread = selectV2NativeReviewCompletion([current], completion.headSha, baseEpoch, mode);
  if (reread?.fingerprint !== completion.fingerprint) {
    throw new V2RuntimeFailure("Native Codex completion changed during readback", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  // Original authorship survives maintainer edits. Independently authenticate
  // the current body/editor before using this deliberately mutable carrier.
  const { data } = await client.request("POST", "/graphql", {
    query: `query CodexReviewGateNativeCompletion($id: ID!) {
      node(id: $id) { __typename ... on IssueComment {
        id databaseId: fullDatabaseId url body createdAt updatedAt lastEditedAt
        author { __typename login ... on Bot { id } }
        editor { __typename login ... on Bot { id } }
      } }
    }`,
    variables: { id: current.node_id },
  }, { budget, safeRead: true });
  budget.consumePage("native review completion editor");
  budget.consumeObjects(3, "native review completion and author/editor");
  const node = data?.data?.node;
  const officialActor = (actor) => actor?.__typename === "Bot" &&
    actor.login === OFFICIAL_CODEX_APP_SLUG &&
    typeof current.user.node_id === "string" && current.user.node_id !== "" &&
    actor.id === current.user.node_id;
  const unedited = node?.lastEditedAt === null && node?.editor === null &&
    isCanonicalUtcTimestamp(node?.createdAt) &&
    isCanonicalUtcTimestamp(node?.updatedAt) &&
    Date.parse(node.createdAt) === Date.parse(node.updatedAt);
  if (
    (Array.isArray(data?.errors) && data.errors.length > 0) ||
    typeof current.node_id !== "string" || !current.node_id ||
    node?.__typename !== "IssueComment" || node.id !== current.node_id ||
    canonicalPositiveId(node.databaseId) !== completion.id ||
    node.url !== current.html_url ||
    !isCanonicalUtcTimestamp(node.createdAt) ||
    Date.parse(node.createdAt) !== Date.parse(current.created_at) ||
    !officialActor(node.author)
  ) {
    throw new V2RuntimeFailure("Native Codex completion lacks trustworthy current editor provenance", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  if (!hasV2OfficialSummaryMarkerBody(node.body)) {
    throw poisonV2ObservedHistory(observedIssueCommentEdits,
      `Native Codex summary ${completion.id} lost its marker in the editor readback`);
  }
  if (!(officialActor(node.editor) || unedited)) {
    throw new V2RuntimeFailure("Native Codex completion has an unauthenticated current editor", {
      recoveryCode: "wait_then_reconcile",
    });
  }
  const authenticated = selectV2NativeReviewCompletion([{
    ...current, body: node.body, updated_at: node.updatedAt,
  }], completion.headSha, baseEpoch, mode);
  if (authenticated?.fingerprint !== completion.fingerprint) {
    throw new V2RuntimeFailure("Native Codex completion changed in the editor readback", {
      recoveryCode: "wait_then_reconcile",
    });
  }
}

function rememberV2OfficialSummaryIds(observed, comments) {
  const summaryIds = observed instanceof Map
    ? observed.get(V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS)
    : null;
  const knownIds = summaryIds instanceof Set ? summaryIds : new Set();
  if (observed instanceof Map && !(summaryIds instanceof Set)) {
    observed.set(V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS, knownIds);
  }
  for (const comment of comments ?? []) {
    if (!isV2OfficialPullRequestReviewSummary(comment)) continue;
    const id = canonicalPositiveId(comment?.id);
    if (id) knownIds.add(id);
  }
  return new Set(knownIds);
}

function currentV2OfficialSummaryIds(
  comments,
  previouslyObservedIds,
  observedIssueCommentEdits = null,
) {
  const currentIds = new Set();
  const commentsById = new Map(
    (comments ?? [])
      .map((comment) => [canonicalPositiveId(comment?.id), comment])
      .filter(([id]) => id),
  );
  for (const id of previouslyObservedIds ?? []) {
    const current = commentsById.get(id);
    if (current && !isV2OfficialPullRequestReviewSummary(current)) {
      previouslyObservedIds.delete(id);
      const observedIds = observedIssueCommentEdits instanceof Map
        ? observedIssueCommentEdits.get(V2_OBSERVED_DIAGNOSTIC_SUMMARY_IDS)
        : null;
      if (observedIds instanceof Set) observedIds.delete(id);
      continue;
    }
    if (!current || isV2OfficialPullRequestReviewSummary(current)) currentIds.add(id);
  }
  for (const comment of comments ?? []) {
    const id = canonicalPositiveId(comment?.id);
    if (
      id &&
      isV2OfficialPullRequestReviewSummary(comment)
    ) {
      currentIds.add(id);
    }
  }
  return currentIds;
}

function isV2KnownOfficialSummary(comment) {
  return isV2OfficialPullRequestReviewSummary(comment);
}

function hasAnyV2ProviderIdentitySignal(value) {
  return value?.user?.login === OFFICIAL_CODEX_BOT_LOGIN ||
    [value?.app, value?.performed_via_github_app]
      .some((app) => app?.slug === OFFICIAL_CODEX_APP_SLUG);
}

function hasV2ProviderReactionIdentitySignal(reaction) {
  return reaction?.user?.login === OFFICIAL_CODEX_BOT_LOGIN &&
    (reaction?.content === "+1" || reaction?.content === "eyes");
}

function v2InvalidProviderReactionProvenanceError(reaction) {
  return `Codex ${reaction?.content || "signal"} reaction ` +
    `${canonicalPositiveId(reaction?.id) || "<unknown>"} has invalid Bot provenance`;
}

function isRelevantV2IssueComment(comment) {
  return Boolean(
    !isV2OfficialPullRequestReviewSummary(comment) &&
      (
        hasExactV2PhysicalReviewRequestShape(comment?.body) ||
        isV2EditedUnknownRequestBoundary(comment) ||
        hasAnyV2ProviderIdentitySignal(comment)
      ),
  );
}

function sameV2PullRequestScope(
  left,
  right,
  leftSummaryCount = 0,
  rightSummaryCount = 0,
) {
  return canonicalJson(fingerprintV2PullRequestScope(left, leftSummaryCount)) ===
    canonicalJson(fingerprintV2PullRequestScope(right, rightSummaryCount)) &&
    left?.state === "open" &&
    right?.state === "open" &&
    left?.draft === false &&
    right?.draft === false &&
    left?.merged !== true &&
    right?.merged !== true &&
    !left?.merged_at &&
    !right?.merged_at;
}

function sameV2PullRequestScopeWithoutCommentCount(left, right) {
  const leftScope = fingerprintV2PullRequestScope(left);
  const rightScope = fingerprintV2PullRequestScope(right);
  delete leftScope.comments;
  delete rightScope.comments;
  return canonicalJson(leftScope) === canonicalJson(rightScope) &&
    left?.state === "open" &&
    right?.state === "open" &&
    left?.draft === false &&
    right?.draft === false &&
    left?.merged !== true &&
    right?.merged !== true &&
    !left?.merged_at &&
    !right?.merged_at;
}

function sameV2RepositoryScope(left, right) {
  return canonicalJson(fingerprintV2RepositoryScope(left)) ===
    canonicalJson(fingerprintV2RepositoryScope(right));
}

function fingerprintV2RepositoryScope(repository) {
  return {
    id: repository?.id ?? null,
    fullName: repository?.full_name ?? null,
    defaultBranch: repository?.default_branch ?? null,
    fork: repository?.fork ?? null,
  };
}

function fingerprintV2PullRequestScope(pullRequest, diagnosticSummaryCount = 0) {
  const commentCount = pullRequest?.comments;
  const projectedCommentCount =
    Number.isSafeInteger(commentCount) && commentCount >= 0 &&
      Number.isSafeInteger(diagnosticSummaryCount) && diagnosticSummaryCount >= 0 &&
      diagnosticSummaryCount <= commentCount
      ? commentCount - diagnosticSummaryCount
      : commentCount ?? null;
  return {
    number: pullRequest?.number ?? null,
    state: pullRequest?.state ?? null,
    draft: pullRequest?.draft ?? null,
    merged: pullRequest?.merged === true,
    mergedAt: pullRequest?.merged_at ?? null,
    authorType: pullRequest?.user?.type ?? null,
    headSha: String(pullRequest?.head?.sha || "").toLowerCase(),
    testMergeSha: String(pullRequest?.merge_commit_sha || "").toLowerCase() || null,
    headRef: pullRequest?.head?.ref ?? null,
    headRepositoryId: pullRequest?.head?.repo?.id ?? null,
    headRepositoryFullName: pullRequest?.head?.repo?.full_name ?? null,
    headAuthorType: pullRequest?.head?.user?.type ?? null,
    baseSha: String(pullRequest?.base?.sha || "").toLowerCase(),
    baseRef: pullRequest?.base?.ref ?? null,
    baseRepositoryId: pullRequest?.base?.repo?.id ?? null,
    baseRepositoryFullName: pullRequest?.base?.repo?.full_name ?? null,
    // Raw counts are still checked against each other and trusted summary
    // deltas by sameV2InventoryCounts; fingerprints track only real comments.
    comments: projectedCommentCount,
    commits: pullRequest?.commits ?? null,
  };
}

function sameV2InventoryCounts(
  left,
  right,
  leftSummaryCount = null,
  rightSummaryCount = null,
) {
  if (!sameOptionalV2Count(left?.commits, right?.commits)) return false;
  if (sameOptionalV2Count(left?.comments, right?.comments)) return true;
  return Number.isSafeInteger(left?.comments) && left.comments >= 0 &&
    Number.isSafeInteger(right?.comments) && right.comments >= 0 &&
    Number.isSafeInteger(leftSummaryCount) && leftSummaryCount >= 0 &&
    Number.isSafeInteger(rightSummaryCount) && rightSummaryCount >= 0 &&
    right.comments - left.comments === rightSummaryCount - leftSummaryCount;
}

function sameOptionalV2Count(left, right) {
  if (left === undefined && right === undefined) return true;
  return Number.isSafeInteger(left) && left >= 0 && left === right;
}

function requireMatchingV2InventoryCount(
  expected,
  items,
  label,
  { allowMismatch = false } = {},
) {
  if (expected === undefined) return true;
  if (!Number.isSafeInteger(expected) || expected < 0) {
    throw new V2RuntimeFailure(`Pull-request ${label} count is invalid`);
  }
  if (items.length !== expected) {
    if (allowMismatch) return false;
    throw new V2RuntimeFailure(
      `Pull-request ${label} inventory changed while loading: ${items.length} of ${expected}`,
      { recoveryCode: "wait_then_reconcile" },
    );
  }
  return true;
}

function fingerprintIssueComment(comment) {
  return {
    id: String(comment?.id ?? ""),
    body: comment?.body ?? null,
    createdAt: comment?.created_at ?? null,
    updatedAt: comment?.updated_at ?? null,
    author: fingerprintActor(comment?.user),
    appSlugs: [comment?.app?.slug ?? null, comment?.performed_via_github_app?.slug ?? null],
    authorAssociation: comment?.author_association ?? null,
  };
}

function fingerprintReview(review) {
  return {
    id: String(review?.id ?? ""),
    body: review?.body ?? null,
    state: review?.state ?? null,
    commitId: review?.commit_id ?? null,
    submittedAtAbsent: review?.submitted_at === null || review?.submitted_at === undefined,
    submittedAt: review?.submitted_at ?? review?.created_at ?? null,
    author: fingerprintActor(review?.user),
    appSlugs: [review?.app?.slug ?? null, review?.performed_via_github_app?.slug ?? null],
  };
}

function fingerprintReviewIdentity(review) {
  return {
    id: String(review?.id ?? ""),
    author: fingerprintActor(review?.user),
    appSlugs: [review?.app?.slug ?? null, review?.performed_via_github_app?.slug ?? null],
  };
}

function fingerprintReaction(reaction) {
  return {
    id: String(reaction?.id ?? ""),
    content: reaction?.content ?? null,
    createdAt: reaction?.created_at ?? null,
    author: fingerprintActor(reaction?.user),
  };
}

function fingerprintActor(actor) {
  return { login: actor?.login ?? null, type: actor?.type ?? null };
}

function inspectV2PaginationLink(value, label) {
  const raw = String(value || "").trim();
  if (raw === "") return { hasNext: false, nextUrl: null };
  const knownRelations = new Set(["next", "prev", "first", "last"]);
  let nextLinks = 0;
  let nextUrl = null;
  for (const entry of raw.split(",")) {
    const match = /^\s*<([^<>]+)>\s*((?:;\s*[A-Za-z][A-Za-z0-9_-]*\s*=\s*(?:"[^"]*"|[^;,\s]+)\s*)+)$/u.exec(entry);
    if (!match) {
      throw new V2RuntimeFailure(`${label} returned a malformed Link header`);
    }
    try {
      new URL(match[1], "https://pagination.invalid");
    } catch {
      throw new V2RuntimeFailure(`${label} returned a malformed Link target`);
    }
    const relations = [...match[2].matchAll(
      /;\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/giu,
    )];
    if (relations.length !== 1) {
      throw new V2RuntimeFailure(`${label} returned a Link without one exact rel parameter`);
    }
    const relationValues = (relations[0][1] ?? relations[0][2])
      .split(/\s+/u)
      .filter(Boolean);
    if (
      relationValues.length === 0 ||
      relationValues.some((relation) => !knownRelations.has(relation))
    ) {
      throw new V2RuntimeFailure(`${label} returned an unrecognized Link relation`);
    }
    if (relationValues.includes("next")) {
      nextLinks += 1;
      nextUrl = match[1];
    }
  }
  if (nextLinks > 1) {
    throw new V2RuntimeFailure(`${label} returned more than one next Link`);
  }
  return { hasNext: nextLinks === 1, nextUrl };
}

function exactNextLink(value, label) {
  return inspectV2PaginationLink(value, label).nextUrl;
}

async function mapV2Bounded(items, concurrency, worker) {
  if (!Array.isArray(items) || !Number.isSafeInteger(concurrency) || concurrency <= 0) {
    throw new TypeError("mapV2Bounded requires an array and positive concurrency");
  }
  const results = new Array(items.length);
  let cursor = 0;
  let firstFailure = null;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (firstFailure === null) {
      const index = cursor;
      if (index >= items.length) return;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (firstFailure === null) firstFailure = error;
      }
    }
  });
  await Promise.all(workers);
  if (firstFailure !== null) throw firstFailure;
  return results;
}

function monotonicMilliseconds() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

async function sleepV2RetryDelay(milliseconds, budget, label) {
  budget?.assertWithinDeadline(label);
  const remaining = budget?.remainingMilliseconds() ?? Number.POSITIVE_INFINITY;
  await sleepMilliseconds(Math.max(1, Math.min(milliseconds, remaining)));
  budget?.assertWithinDeadline(label);
}

async function readBoundedResponseText(response, maxBytes, label) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) {
      throw new V2ResponseSizeFailure(
        `GitHub response for ${label} exceeded ${maxBytes} bytes`,
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel("response too large").catch(() => {});
        throw new V2ResponseSizeFailure(
          `GitHub response for ${label} exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), length).toString("utf8");
}

function retryDelay(retryAfter, attempt) {
  if (/^[0-9]+$/u.test(String(retryAfter || ""))) {
    return Math.min(Number(retryAfter) * 1_000, 2_000);
  }
  return 250 * attempt;
}

function requiredValue(environment, name) {
  const value = String(environment[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function runtimeValue(environment, internalName, actionInputName) {
  if (Object.hasOwn(environment, internalName)) {
    return String(environment[internalName] ?? "");
  }
  return String(environment[actionInputName] ?? "");
}

function requiredRuntimeValue(environment, internalName, actionInputName) {
  const value = runtimeValue(environment, internalName, actionInputName).trim();
  if (!value) throw new Error(`${actionInputName} is required`);
  return value;
}

function stripSlashes(value) {
  return String(value).replace(/\/+$/u, "");
}

function readEvent(path) {
  if (!path) throw new V2RuntimeFailure("GITHUB_EVENT_PATH is required for v2 events");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new V2RuntimeFailure(`Cannot read GitHub event payload: ${error.message}`);
  }
  if (!isPlainRecord(parsed)) throw new V2RuntimeFailure("GitHub event payload must be an object");
  return parsed;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const result = await runV2GateCli();
  writeV2GateCliReport(result.report, process.env, result.nextAction);
  process.exitCode = result.exitCode;
}
