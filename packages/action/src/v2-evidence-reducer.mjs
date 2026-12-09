import {
  CODEX_V2_HASHLESS_CLEAN_RECOVERY_PROVENANCE,
} from "./core.mjs";
import {
  FULL_SHA,
  OFFICIAL_CODEX_BOT_LOGIN,
  canonicalJson,
  canonicalPositiveId,
  isCanonicalUtcTimestamp,
  isPlainRecord,
  normalizeV2EvidenceError,
  oneLine,
} from "./v2-common.mjs";
import {
  V2_REACTION_CONTENTS,
  buildV2ReactionCleanArtifacts,
  compareTerminalArtifactsNewestFirst,
  compareV2CanonicalIdsAscending,
  compareV2LineageBoundaryIdsAscending,
  compareV2RequestEpochNewestFirst,
  findCrossChannelTimestampConflicts,
  hasExactV2PhysicalReviewRequestShape,
  hasV2ObservedIssueCommentEdit,
  hasV2ProviderReactionIdentitySignal,
  isExactV2OrdinaryReviewRequestBody,
  normalizedV2FindingCount,
  parseCanonicalV2ReviewRequestBody,
  selectLatestV2RequestEpoch,
  v2InvalidProviderReactionProvenanceError,
} from "./v2-request-protocol.mjs";
import {
  V2_OBSERVED_CARRIER_FINGERPRINTS,
  v2DeletedCommentBoundary,
} from "./v2-history-latch.mjs";

export function reduceV2Evidence({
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

export function selectCurrentV2RequestGenerations({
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

export function selectV2PhysicalRequestBoundaries({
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

export function isV2CurrentHeadPhysicalBoundary(request, headSha) {
  // A full canonical head binding establishes scope. Retain every unbound
  // boundary fail-closed, but a boundary explicitly bound to another full head
  // cannot compete in current-head lineage or terminal-receipt reduction.
  if (request?.headBound !== true) return true;
  return request.binding?.headSha === headSha;
}

export function selectV2ReactionInventoryRequests({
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

export function confirmV2DefaultAnyRequestCandidates({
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

export function isV2PostRunOrdinaryPhysicalBoundary(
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

export function selectV2PostRunHeadCleanRecovery({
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

export function selectV2CurrentHeadCleanRecovery({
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

export function isV2AttestedPriorRequestReaction(requestId, reaction, headCleanRecovery) {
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

export function forgetV2AttestedPriorRequestReactionHistory(observed, headCleanRecovery) {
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

export function isV2TrustedOfficialReactionFingerprint(reaction) {
  const actor = reaction?.user ?? reaction?.author;
  const createdAt = reaction?.created_at ?? reaction?.createdAt;
  return canonicalPositiveId(reaction?.id) !== null &&
    V2_REACTION_CONTENTS.has(reaction?.content) &&
    actor?.login === OFFICIAL_CODEX_BOT_LOGIN &&
    actor?.type === "Bot" &&
    isCanonicalUtcTimestamp(createdAt);
}

export function projectV2HeadRecoveryReactions(requestReactions, headCleanRecovery) {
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

export function selectV2DefaultAnyDuplicateCohortClosure({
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

export function isV2TopLevelTerminalCleanReceiptForDefaultAnyDuplicateCohort(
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

export function selectV2DirectCurrentHeadClean({ providerArtifacts, headSha, baseEpoch }) {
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

export function isV2DefaultAnyDuplicateCohortMember(request) {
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

export function sameV2RequestAuthor(left, right) {
  return String(left?.comment?.user?.login || "").toLowerCase() ===
    String(right?.comment?.user?.login || "").toLowerCase();
}

export function isV2CurrentCanonicalDuplicateCohortSuccessor({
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

export function hasV2ExclusiveDuplicateCohortProviderWindow({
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

export function hasV2PreCohortUnsafeTopLevelProviderActivity({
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

export function isV2SafeHistoricalTopLevelProviderTerminal(artifact) {
  return artifact?.source === "issue-comment" &&
    (artifact?.kind === "clean" || artifact?.kind === "finding") &&
    artifact?.edited !== true &&
    !artifact?.orderingError &&
    !artifact?.resolutionError &&
    hasV2FullUnambiguousProviderArtifactHeadBinding(artifact);
}

export function hasV2FullUnambiguousProviderArtifactHeadBinding(artifact) {
  const bindings = new Set(
    [artifact?.resolvedHeadSha, artifact?.headSha]
      .map((value) => String(value || "").toLowerCase())
      .filter((value) => FULL_SHA.test(value)),
  );
  return bindings.size === 1;
}

export function hasV2DirectProviderReactionAfterRequest(request, requestReactions) {
  return hasV2DirectProviderReactionAtOrAfterRequest(
    request,
    requestReactions,
    { strictlyAfter: true },
  );
}

export function hasV2DirectPlusOneAfterRequest(request, requestReactions) {
  return (requestReactions?.get(String(request.id)) ?? []).some((reaction) =>
    reaction?.content === "+1" &&
    reaction?.user?.login === OFFICIAL_CODEX_BOT_LOGIN &&
    reaction?.user?.type === "Bot" &&
    canonicalPositiveId(reaction?.id) &&
    isCanonicalUtcTimestamp(reaction?.created_at) &&
    Date.parse(reaction.created_at) > request.revisionMs
  );
}

export function hasV2DirectProviderReactionAtOrAfterRequest(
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

export function isV2TerminalCleanReceiptForDefaultAnyRequest(artifact, request, headSha) {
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

export function isV2UnambiguousTerminalCleanReceiptForDefaultAnyRequest({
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

export function findV2SupersedingGenerationClean({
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

export function isV2QualifyingCleanForGeneration(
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

export function v2CleanLineageError({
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

export function isV2CurrentHeadCleanRecoveryWitness(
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

export function buildV2GenerationLineage({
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

export function v2ProviderActivityWindow(artifact) {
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

export function scopeV2ProgressArtifactsToCurrentHead({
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

export function mergeV2ProviderActivities(providerTerminals, providerActivityArtifacts) {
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

export function hasV2AnyOfficialEyesInClosedWindow({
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

export function findV2GlobalReactionInventoryErrors(requestReactions) {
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

export function hasV2UnsettledOfficialEyesOnOtherRequests({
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

export function hasV2ProviderActivityInClosedWindow({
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

export function hasV2DirectReactionClosureBefore({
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

