import { appendFileSync } from "node:fs";

import {
  FULL_SHA,
  SAFE_REPOSITORY_PATH_SEGMENT,
  V2_HARD_LIMITS,
  V2_OUTPUT_KEYS,
  V2_RECOVERY_CODES,
  V2_REQUIRED_CHECK_NAME,
  V2_STICKY_MARKER,
  canonicalJson,
  canonicalPositiveId,
  exitCodeForV2Report,
  isCanonicalUtcTimestamp,
  isNonNegativeSafeInteger,
  isPlainRecord,
  normalizeV2ReviewThreadCommentUrl,
  oneLine,
} from "./v2-common.mjs";
import { V2RuntimeFailure } from "./v2-github-client.mjs";
import { formatV2SecurityReviewUnblockAction } from "./v2-security-lane.mjs";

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

export function parseCanonicalV2StickyCommentBody(body) {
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

export function redactV2GateCliText(value, environment) {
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

export function v2ReportNextAction(report, context = {}) {
  if (context.diagnosticObservation === true) {
    return "This verifier observation is a diagnostic snapshot, not the current gating result; PR Checks and the verifier summary are authoritative.";
  }
  const target = Number.isSafeInteger(Number(context.prNumber)) &&
    Number(context.prNumber) > 0
    ? ` on PR #${context.prNumber}`
    : "";
  if (
    report.recoveryCode === "request_clean_generation" &&
    report.reason.includes("ambiguous same-second ordering with the latest base epoch")
  ) {
    return `Do not retry begin-review${target}; after the current verifier run settles, post exactly one fresh unedited ordinary @codex review after the latest base epoch, wait for a trusted unedited exact-head clean, then reconcile.`;
  }
  const reviewThreads = report.reviewThreads;
  const primaryAction = context.verifierRunId
    ? `Wait for verifier run ${context.verifierRunId} attempt ` +
      `${context.verifierRunAttempt} to complete, then require its exact ` +
      `${V2_REQUIRED_CHECK_NAME} result to be healthy/success before merge.`
    : formatV2SecurityReviewUnblockAction({
        report,
        context,
        basePrimaryAction: recoveryInstruction(
          report.recoveryCode,
          context.prNumber,
          report.retrySafe,
          report.requiresReplacementPr,
          context.headCleanRecoveryAction,
        ),
      });

  if (reviewThreads.status === "complete" && reviewThreads.unresolved > 0) {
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

export function formatV2DiagnosticText(value, fallback, maxLength = 1_000) {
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

export function validatedV2CurrentRunUrl(context = {}) {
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

export function persistV2ReportFiles(config, report, context, {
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
