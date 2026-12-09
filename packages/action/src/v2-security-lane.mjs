import {
  FULL_SHA,
  isCanonicalUtcTimestamp,
  normalizeV2EvidenceError,
  oneLine,
} from "./v2-common.mjs";

export function collectV2SecuritySupersessionShortRefs(securityArtifacts, headSha) {
  const normalizedHeadSha = String(headSha || "").toLowerCase();
  const artifacts = securityArtifacts ?? [];
  const hasRecoverableBlocker = artifacts.some((artifact) =>
    artifact.kind === "malformed" && artifact.edited !== true && !artifact.orderingError
  );
  if (!hasRecoverableBlocker || !FULL_SHA.test(normalizedHeadSha)) {
    return [];
  }
  return artifacts
    .filter((artifact) =>
      artifact.kind === "clean" &&
      artifact.edited !== true &&
      !artifact.orderingError &&
      typeof artifact.commitRef === "string" &&
      artifact.commitRef.length < 40 &&
      normalizedHeadSha.startsWith(artifact.commitRef.toLowerCase())
    )
    .map((artifact) => artifact.commitRef.toLowerCase());
}

export function applyV2SecurityCommitResolutions(securityArtifacts, commitResolutions) {
  for (const artifact of securityArtifacts ?? []) {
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
}

export function reduceV2SecurityReviewEvidence({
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

export function aggregateV2ReviewLaneDecisions(codeDecisionEvidence, securityEvidence) {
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

export function formatV2SecurityReviewUnblockAction({
  report,
  context = {},
  basePrimaryAction,
}) {
  const target = Number.isSafeInteger(Number(context.prNumber)) &&
    Number(context.prNumber) > 0
    ? ` on PR #${context.prNumber}`
    : "";
  const securityOnlyBlocker =
    context.securityReviewBlocker?.codeReviewPassed === true ||
    /^Codex Security Review evidence is invalid or incomplete:/u.test(report.reason);
  const securityAlsoBlocking = !securityOnlyBlocker && (
    context.securityReviewBlocker?.codeReviewPassed === false ||
    report.reason.includes("; Codex Security Review blocker:")
  );
  if (!securityOnlyBlocker && !securityAlsoBlocking) {
    return basePrimaryAction;
  }
  const securityEdited = context.securityReviewBlocker?.hasEditedArtifact === true ||
    /Edited Codex Security Review/u.test(report.reason);
  const securityUnrecoverable = context.securityReviewBlocker?.hasUnrecoverableArtifact === true ||
    securityEdited ||
    report.requiresReplacementPr === true ||
    /invalid Bot\/App provenance/u.test(report.reason);

  if (securityOnlyBlocker) {
    return securityUnrecoverable
      ? `Codex Security Review is blocking${target} (Code Review is evaluated separately; ${securityEdited ? "an official Security Review comment was edited and its prior body history is unobservable" : "a Codex Security Review artifact has unrecoverable provenance or ordering history"}). Inspect the flagged Codex Security Review history${target}; because this Security Review blocker cannot be cleared in place, open a replacement PR with clean unedited reviews, then reconcile.`
      : `Codex Security Review is blocking${target} (Code Review is evaluated separately; Security Review is optional when absent, but invalid or non-clean Security Review artifacts still block until superseded). Inspect the flagged Codex Security Review comment or review${target}, resolve any security findings, and obtain a fresh unedited clean Codex Security Review receipt for the exact current head (for example via @codex security review or a new commit), then reconcile.`;
  }

  return `${basePrimaryAction} Also address the separate Codex Security Review blocker${target}: ${securityUnrecoverable ? "an edited or invalid-provenance Security Review artifact cannot be cleared in place and requires a replacement PR" : "inspect the flagged Security Review comment or review, resolve any security findings, and obtain a fresh unedited clean Security Review receipt for the exact current head"} before reconciling.`;
}
