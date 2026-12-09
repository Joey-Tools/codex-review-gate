#!/usr/bin/env node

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
import {
  EXACT_CODEX_LOGINS,
  FULL_SHA,
  GITHUB_ACTIONS_BOT_LOGIN,
  OFFICIAL_CODEX_BOT_LOGIN,
  POSITIVE_DECIMAL,
  V2_GITHUB_ACTIONS_APP_ID,
  V2_HARD_LIMITS,
  V2_LIMITS_PROFILES,
  V2_OUTPUT_KEYS,
  V2_REACTION_FETCH_CONCURRENCY,
  V2_RECOVERY_CODES,
  V2_REQUEST_MARKER,
  V2_REQUIRED_CHECK_NAME,
  V2_STABILITY_INTERVAL_MS,
  V2_STABILITY_WINDOW_MS,
  V2_STICKY_MARKER,
  V2_VERIFIER_WORKFLOW_PATH,
  canonicalJson,
  canonicalPositiveId,
  exitCodeForV2Report,
  isCanonicalUtcTimestamp,
  isNonNegativeSafeInteger,
  isPlainRecord,
  oneLine,
  sleepMilliseconds,
  validateV2StabilityTiming,
} from "../v2-common.mjs";
import {
  V2GitHubClient,
  V2RuntimeFailure,
  V2SnapshotBudget,
  V2StaleFailure,
  monotonicMilliseconds,
} from "../v2-github-client.mjs";
import {
  hasExactProviderIdentity,
  isV2KnownOfficialSummary,
  isV2OfficialPullRequestReviewSummary,
  loadV2NativeReviewCompletion,
} from "../v2-native-completion.mjs";
import {
  appendV2GateSummary,
  buildV2GateReport,
  buildV2StickyCommentBody,
  emitV2VerifierNavigationAnnotation,
  isV2StickyCommentBody,
  persistV2ReportFiles,
  redactV2GateCliText,
  v2ReportNextAction,
  writeV2GateCliReport,
  writeV2GateOutputs,
} from "../v2-reporting.mjs";
import {
  aggregateV2ReviewLaneDecisions,
  applyV2SecurityCommitResolutions,
  collectV2SecuritySupersessionShortRefs,
  reduceV2SecurityReviewEvidence,
} from "../v2-security-lane.mjs";
import {
  assertV2ExpectedSnapshotScope,
  buildCanonicalV2ReviewRequestBody,
  buildV2ReactionCleanArtifacts,
  canonicalV2RequestComments,
  compareV2CanonicalIdsAscending,
  compareV2IssueCommentsOldestFirst,
  compareV2ProviderObjectsById,
  compareV2RequestEpochNewestFirst,
  fingerprintIssueComment,
  fingerprintReaction,
  fingerprintReview,
  fingerprintReviewIdentity,
  fingerprintV2PullRequestScope,
  fingerprintV2RepositoryScope,
  fingerprintV2Snapshot,
  hasAnyV2ProviderIdentitySignal,
  hasExactV2PhysicalReviewRequestShape,
  hasV2ObservedIssueCommentEdit,
  hasV2ProviderReactionIdentitySignal,
  isExactV2OrdinaryReviewRequestBody,
  isOpenV2PullRequest,
  isRelevantV2IssueComment,
  isV2CanonicalActionsSticky,
  isV2EditedUnknownRequestBoundary,
  loadV2PullRequest,
  loadV2Repository,
  normalizeV2LimitsProfile,
  normalizeV2Operation,
  normalizeV2RequestReview,
  parseCanonicalV2ReviewRequestBody,
  readEvent,
  requireMatchingV2InventoryCount,
  requireV2IssueCommentShape,
  requireV2ReactionShape,
  requireV2ReviewShape,
  requiredRuntimeValue,
  requiredValue,
  runtimeValue,
  sameV2InventoryCounts,
  sameV2PullRequestScope,
  sameV2PullRequestScopeWithoutCommentCount,
  sameV2RepositoryScope,
  stripSlashes,
  v2IssueCommentRevisionAt,
  v2PhysicalOnlyRequestBoundary,
  waitForStableV2Snapshot,
} from "../v2-request-protocol.mjs";
import {
  attachV2IssueCommentEditMetadata,
  currentV2OfficialSummaryIds,
  exactRefetchV2MissingPendingReviews,
  exactRefetchV2RelevantObjects,
  loadV2CommentHistory,
  poisonV2ObservedHistory,
  rememberV2ObservedCarrierFingerprint,
  rememberV2ObservedReviewFingerprint,
  rememberV2OfficialSummaryIds,
  retainV2ObservedCarrierFingerprints,
  retainV2ObservedDeletedCommentEvents,
  retainV2ObservedIssueCommentEdits,
  retainV2ObservedReviewFingerprints,
  v2DeletedCommentBoundary,
} from "../v2-history-latch.mjs";
import {
  confirmV2DefaultAnyRequestCandidates,
  findV2GlobalReactionInventoryErrors,
  forgetV2AttestedPriorRequestReactionHistory,
  isV2AttestedPriorRequestReaction,
  isV2CurrentHeadPhysicalBoundary,
  projectV2HeadRecoveryReactions,
  reduceV2Evidence,
  selectV2CurrentHeadCleanRecovery,
  selectV2DirectCurrentHeadClean,
  selectV2ReactionInventoryRequests,
} from "../v2-evidence-reducer.mjs";
import {
  assertV2NativeStackSnapshotScope,
  assertV2VerifierLaunchScope,
  captureV2NativeStackScope,
  ensureV2ControllerReviewRequest,
  exactRefetchV2AutoVerifierRun,
  exactRefetchV2ControllerProviderEvent,
  finalizeV2Report,
  initializeV2Scope,
  isCanonicalV2VerifierWorkflowPath,
  loadExactV2VerifierRun,
  parseCanonicalV2VerifierDisplayTitle,
  rerunCurrentV2Verifier,
  runV2CompletionReport,
} from "../v2-controller.mjs";

export {
  V2_GITHUB_ACTIONS_APP_ID,
  V2_HARD_LIMITS,
  V2_LIMITS_PROFILES,
  V2_OUTPUT_KEYS,
  V2_REACTION_FETCH_CONCURRENCY,
  V2_RECOVERY_CODES,
  V2_REQUEST_MARKER,
  V2_REQUIRED_CHECK_NAME,
  V2_STABILITY_INTERVAL_MS,
  V2_STABILITY_WINDOW_MS,
  V2_STICKY_MARKER,
  V2_VERIFIER_WORKFLOW_PATH,
  appendV2GateSummary,
  buildCanonicalV2ReviewRequestBody,
  buildV2GateReport,
  buildV2ReactionCleanArtifacts,
  buildV2StickyCommentBody,
  canonicalV2RequestComments,
  emitV2VerifierNavigationAnnotation,
  fingerprintV2Snapshot,
  isV2StickyCommentBody,
  normalizeV2LimitsProfile,
  normalizeV2Operation,
  normalizeV2RequestReview,
  parseCanonicalV2ReviewRequestBody,
  waitForStableV2Snapshot,
  writeV2GateCliReport,
  writeV2GateOutputs,
};

const V2_REACTION_BATCH_SIZE = 8;
const V2_REACTION_PAGE_SIZE = 100;
const OFFICIAL_DEPENDABOT_LOGIN = "dependabot[bot]";
const OFFICIAL_DEPENDABOT_ACCOUNT_ID = 49_699_333;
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
      {
        requireIssueCommentShape: requireV2IssueCommentShape,
        requireReactionShape: requireV2ReactionShape,
        fingerprintReaction,
        poisonObservedHistory: poisonV2ObservedHistory,
      },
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
  const securitySupersessionShortRefs = collectV2SecuritySupersessionShortRefs(
    securityArtifacts,
    headSha,
  );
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
  applyV2SecurityCommitResolutions(securityArtifacts, commitResolutions);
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

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const result = await runV2GateCli();
  writeV2GateCliReport(result.report, process.env, result.nextAction);
  process.exitCode = result.exitCode;
}
