import {
  FULL_SHA,
  GITHUB_ACTIONS_BOT_LOGIN,
  V2_GITHUB_ACTIONS_APP_ID,
  V2_REQUIRED_CHECK_NAME,
  V2_VERIFIER_WORKFLOW_NAME,
  V2_VERIFIER_WORKFLOW_PATH,
  canonicalJson,
  canonicalPositiveId,
  exitCodeForV2Report,
  isCanonicalUtcTimestamp,
  isNonNegativeSafeInteger,
  isPlainRecord,
  validateV2StabilityTiming,
} from "./v2-common.mjs";
import {
  V2GitHubClient,
  V2HeadChangedFailure,
  V2RuntimeFailure,
  V2SnapshotBudget,
  V2StaleFailure,
  inspectV2PaginationLink,
} from "./v2-github-client.mjs";
import {
  exactRefetchV2NativeReviewCompletion,
  hasExactProviderIdentity,
  isV2KnownOfficialSummary,
  isV2OfficialPullRequestReviewSummary,
  selectV2NativeReviewCompletion,
} from "./v2-native-completion.mjs";
import {
  buildV2GateReport,
  persistV2ReportFiles,
} from "./v2-reporting.mjs";
import {
  assertV2ExpectedSnapshotScope,
  buildCanonicalV2ReviewRequestBody,
  canonicalV2RequestComments,
  fingerprintIssueComment,
  hasV2ObservedIssueCommentEdit,
  loadV2PullRequest,
  loadV2Repository,
  parseCanonicalV2ReviewRequestBody,
  requireV2IssueCommentShape,
  sameV2InventoryCounts,
  writeV2StickyBestEffort,
} from "./v2-request-protocol.mjs";
import {
  assertV2BaseEpochUnchanged,
  attachV2IssueCommentEditMetadata,
  currentV2OfficialSummaryIds,
  exactRefetchV2RelevantObjects,
  isV2ReviewRequestAfterBaseEpoch,
  loadV2CommentHistory,
  loadV2LatestBaseEpoch,
  poisonV2ObservedHistory,
  rememberV2ObservedCarrierFingerprint,
  rememberV2OfficialSummaryIds,
  retainV2ObservedCarrierFingerprints,
  retainV2ObservedDeletedCommentEvents,
} from "./v2-history-latch.mjs";

export async function runV2CompletionReport(client, config, context, repository, initialPr) {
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

export async function loadV2CompletionWorkflow(client, config, budget) {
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

export async function loadV2CompletionSnapshot(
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

export function v2CompletionVerifierRunMatchesScope(run, config, repository, pullRequest) {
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

export async function assertV2CompletionTestMergeParents(client, config, pullRequest, budget) {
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

export function canonicalV2CompletionSnapshotFingerprint(snapshot) {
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

export function buildV2CompletionReport(snapshot, context) {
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

export function initializeV2Scope(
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

export function captureV2NativeStackScope(pullRequest) {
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

export function sameV2NativeStackScope(left, right) {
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

export function assertV2NativeStackSnapshotScope(pullRequest, config) {
  const expected = config.snapshotScope?.nativeStack;
  const current = captureV2NativeStackScope(pullRequest);
  if (!sameV2NativeStackScope(current, expected)) {
    throw new V2RuntimeFailure(
      "Native pull-request stack membership or trunk scope changed",
      { recoveryCode: "wait_then_reconcile" },
    );
  }
}

export function assertV2VerifierLaunchScope(config, pullRequest) {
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

export async function finalizeV2Report(client, config, context, report, {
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

export async function exactRefetchV2ControllerProviderEvent(client, config) {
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

export async function rerunCurrentV2Verifier(client, config, context, pullRequest, {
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

export function assertV2ControllerRerunScopeSnapshot(pullRequest, config) {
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

export function assertV2PostRerunInventory({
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

export function failClosedAfterV2VerifierRerunSubmission(error, runId) {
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

export async function listCurrentV2VerifierRuns(client, config, budget) {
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

export function canonicalV2VerifierInventoryFingerprint(runs) {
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

export function canonicalV2VerifierInventoryLineageFingerprint(runs, mutableRunId) {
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

export function canonicalV2VerifierRunLineageFingerprint(run) {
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

export function selectCurrentV2VerifierRun(runs, config, pullRequest) {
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

export function v2VerifierRunMatchesScope(run, config, pullRequest) {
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

export function expectedV2VerifierDisplayTitle(config, pullRequest) {
  return `codex-review-gate-verifier/${config.prNumber}/${String(
    pullRequest.merge_commit_sha || "",
  ).toLowerCase()}`;
}

export function parseCanonicalV2VerifierDisplayTitle(value) {
  if (typeof value !== "string") return null;
  const match = /^codex-review-gate-verifier\/([1-9][0-9]*)\/([0-9a-f]{40})$/u.exec(value);
  if (!match) return null;
  const prNumber = Number(match[1]);
  if (!Number.isSafeInteger(prNumber)) return null;
  return { prNumber, testMergeSha: match[2] };
}

export function isCanonicalV2VerifierWorkflowPath(path) {
  const canonical = `.github/workflows/${V2_VERIFIER_WORKFLOW_PATH}`;
  return path === canonical || path.startsWith(`${canonical}@`);
}

export function requireV2VerifierRunShape(run, label) {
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

export async function loadExactV2VerifierRun(client, config, pullRequest, runId, budget) {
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

export async function exactRefetchV2AutoVerifierRun(client, config, repository, pullRequest) {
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

export function v2AutoVerifierRunMatchesSnapshotScope(run, config) {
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

export function isEligibleV2AutoVerifierAttempt(currentRun, firstAttempt) {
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

export function matchesV2VerifierAssociationRepository(candidate, config, repository) {
  if (!isPlainRecord(candidate) || candidate.id !== repository.id) return false;
  if (Object.hasOwn(candidate, "full_name")) {
    return candidate.full_name === config.repository;
  }
  return candidate.name === config.repo &&
    candidate.url === `${config.apiUrl}${config.repoPath}`;
}

export async function assertV2AutoVerifierStillCurrent(client, config, pullRequest, budget) {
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

export async function loadUniqueV2VerifierJob(client, config, run, attempt, budget) {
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

export function requireV2VerifierJobShape(job, run, attempt, config) {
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

export async function loadV2VerifierCheckRun(client, config, job, budget) {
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

export function isActiveV2ActionsStatus(status) {
  return new Set(["queued", "in_progress", "pending", "requested", "waiting"]).has(status);
}

export function missingV2VerifierRunFailure(reason) {
  return new V2RuntimeFailure(reason, {
    gateOutcome: "not_applicable",
    recoveryCode: "create_verifier_run",
    retrySafe: false,
  });
}

export async function ensureV2ControllerReviewRequest(client, config, context, initialPr, { now }) {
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
      {
        requireIssueCommentShape: requireV2IssueCommentShape,
        poisonObservedHistory: poisonV2ObservedHistory,
      },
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

export async function refetchV2ControllerReviewRequest(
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

export async function loadV2ReviewRequestAuthor(client, budget) {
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

export function controllerV2RequestComments(comments, requestAuthor) {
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

export function matchesV2BeginReviewRequestScope(binding, config, context, pullRequest) {
  return binding.repositoryId === context.repositoryId &&
    binding.prNumber === String(config.prNumber) &&
    binding.headSha === context.expectedHeadSha &&
    binding.baseSha === String(pullRequest.base.sha).toLowerCase() &&
    binding.baseRef === pullRequest.base.ref &&
    binding.baseRepositoryId === String(pullRequest.base.repo.id) &&
    (config.triggerSource === "auto" || binding.runId === config.runId);
}

export async function loadV2IssueCommentsWithEditHistory(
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

export function requireExactV2CreatedReviewRequest(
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

export function isSaferV2BeginReviewFailure(error) {
  return error instanceof V2HeadChangedFailure;
}

export async function assertV2BeginReviewScope(client, config, initialPr, budget) {
  const current = await loadV2PullRequest(client, config, budget);
  assertV2BeginReviewScopeSnapshot(current, config, initialPr);
  return current;
}

export function assertV2BeginReviewScopeSnapshot(current, config, initialPr) {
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

