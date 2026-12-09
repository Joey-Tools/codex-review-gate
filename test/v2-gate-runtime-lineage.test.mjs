import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CODEX_APP,
  CODEX_BOT,
  CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
  HEAD,
  HUMAN,
  NEXT_HEAD,
  OLD_HEAD,
  PR,
  READER,
  REPOSITORY,
  REPO_ID,
  TEST_MERGE,
  approvedReview,
  baseRefChangedEvent,
  baseRefForcePushedEvent,
  canonicalRequestBody,
  cleanIssueComment,
  createGitHubMock,
  deletedCommentEvent,
  findingIssueComment,
  findingReview,
  hasRequestReactionGraphQlCall,
  historicalNativeParentReviewWithoutBodySha,
  inlineParentReview,
  officialCodexAboutFooter,
  opaqueProviderIssueComment,
  ordinaryRequest,
  pr215InlineParentReview,
  progressIssueComment,
  reaction,
  receiptWrappedInlineParentReview,
  recoveryClean,
  recoveryEvidence,
  recoveryRequest,
  reviewThread,
  runGate,
  runtimeEnvironment,
  verifierSelfRun,
  workflowRequest,
} from "./support/v2-gate-runtime-fixtures.mjs";

test("pull_request verifier fails closed when the fresh PR has no test-merge SHA", async (context) => {
  const bindingReason =
    "The pull_request verifier is not bound to the exact current PR head, base, and " +
    "test-merge commit: current_test_merge_sha, runtime_merge_sha";
  const github = createGitHubMock({ pullRequestOverrides: { merge_commit_sha: null } });
  const environment = runtimeEnvironment(context, { suffix: "missing-fresh-test-merge" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.equal(result.report.reason, bindingReason);
  assert.deepEqual(github.statusWrites, []);
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
  assert.deepEqual(github.stickyCreates, []);
  assert.deepEqual(github.stickyPatches, []);
});

test("test-merge drift between complete snapshots invalidates verifier success", async (context) => {
  const request = ordinaryRequest();
  const github = createGitHubMock({
    issueComments: [request, cleanIssueComment(HEAD)],
    reactionsByCommentId: new Map([[String(request.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:00:30Z",
    })]]]),
    pullRequestSequence: [
      {},
      {},
      {},
      { merge_commit_sha: NEXT_HEAD },
    ],
  });
  const environment = runtimeEnvironment(context, { suffix: "test-merge-between-snapshots" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
});

test("an exact current-head clean passes without request lineage or inline-thread inventory", async (context) => {
  const github = createGitHubMock({
    issueComments: [cleanIssueComment(HEAD)],
    reviewThreads: [reviewThread({ isResolved: false, isOutdated: true })],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, { suffix: "direct-current-head-clean" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.recoveryCode, "none");
  assert.deepEqual(
    [
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
      result.report.reviewThreads.status,
    ],
    ["unknown", "unknown", "unknown", "not_read"],
  );
  assert.equal(github.calls.some(({ method, path, body }) =>
    method === "POST" && path === "/graphql" &&
    String(body?.query || "").includes("reviewThreads")
  ), false, "the Action must not query inline review threads");
  assert.equal(github.calls.some(({ path, body }) =>
    path.includes("/reactions") ||
    String(body?.query || "").includes("CodexReviewGateReaction")
  ), false, "a direct clean must not acquire request reactions");
  assert.equal(github.calls.some(({ path }) =>
    path.includes("/collaborators/") && path.endsWith("/permission")
  ), false, "a direct clean must not query request-author permissions");
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Inline conversations are not inventoried by this Action/u);
  assert.match(summary, /conversation-resolution rule enforces them separately/u);
  assert.match(summary, /Gate success is not merge readiness/u);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a trusted current-head clean predating a newer verifier run remains eligible", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const prior = [ordinaryRequest(), cleanIssueComment(HEAD)];
  const selfVerifierRun = verifierSelfRun({ created_at: cutoff });
  const initialGitHub = createGitHubMock({
    issueComments: prior,
    selfVerifierRun,
  });
  const initialEnvironment = runtimeEnvironment(context, {
    suffix: "verifier-prior-clean-before-cutoff",
  });
  const { result: initial } = await runGate(initialEnvironment, initialGitHub);
  assert.equal(initial.exitCode, 0, initial.report.reason);
  assert.equal(initial.report.gateOutcome, "success");
  assert.equal(initial.report.recoveryCode, "none");
  assert.deepEqual(initialGitHub.statusWrites, []);
  assert.ok(initialGitHub.calls.some(({ method, path }) =>
    method === "GET" && path === `/repos/${REPOSITORY}/actions/runs/123`
  ));
  assert.equal(initialGitHub.calls.some(({ path }) => path.includes("/reactions")), false);
  assert.equal(initialGitHub.calls.some(({ path }) =>
    path.includes("/collaborators/") && path.endsWith("/permission")
  ), false);

  const recoveredGitHub = createGitHubMock({
    issueComments: [
      ...prior,
      recoveryRequest(),
      recoveryClean(),
    ],
    selfVerifierRun,
  });
  const recoveredEnvironment = runtimeEnvironment(context, {
    suffix: "verifier-fresh-clean-after-cutoff",
  });
  const { result: recovered } = await runGate(recoveredEnvironment, recoveredGitHub);
  assert.equal(recovered.exitCode, 0, recovered.report.reason);
  assert.equal(recovered.report.executionHealth, "healthy");
  assert.equal(recovered.report.gateOutcome, "success");
  assert.equal(recovered.report.recoveryCode, "none");
  assert.deepEqual(recoveredGitHub.statusWrites, []);
});

test("a new-head top-level clean recovers across multiple pre-run boundaries and an old parent review", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const oldRequests = [
    ordinaryRequest({
      id: 501,
      created_at: "2026-08-25T07:30:00Z",
      updated_at: "2026-08-25T07:30:00Z",
    }),
    ordinaryRequest({
      id: 502,
      created_at: "2026-08-25T07:40:00Z",
      updated_at: "2026-08-25T07:40:00Z",
    }),
    ordinaryRequest({
      id: 503,
      created_at: "2026-08-25T07:50:00Z",
      updated_at: "2026-08-25T07:50:00Z",
    }),
  ];
  const oldParent = inlineParentReview(OLD_HEAD, {
    id: 504,
    submitted_at: "2026-08-25T08:00:00Z",
  });
  const github = createGitHubMock({
    issueComments: [...oldRequests, recoveryRequest(), recoveryClean()],
    reviews: [oldParent],
    reviewThreads: [reviewThread({ id: "PRRT_recovered", isResolved: true })],
    selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-current-head-clean-recovery",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a recognized prior service failure is cleared by later exact-head clean despite reruns and inline threads", async (context) => {
  const failureBody = [
    "Codex Review: Something went wrong. Try again later by commenting “@codex review”.",
    "",
    "```",
    "Unknown error",
    "```",
    "",
    ...officialCodexAboutFooter(),
  ].join("\n");
  const failure = (overrides = {}) => ({
    id: 6123667182,
    body: failureBody,
    created_at: "2026-10-12T11:49:22Z",
    updated_at: "2026-10-12T11:49:22Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6123667182`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
    ...overrides,
  });
  const canonicalUserRequest = workflowRequest({
    id: 6124541735,
    body: canonicalRequestBody(HEAD, { runId: "123" }),
    created_at: "2026-10-12T12:46:17Z",
    updated_at: "2026-10-12T12:46:17Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6124541735`,
    user: HUMAN,
  });
  const canonicalClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 6124608925,
    created_at: "2026-10-12T12:50:25Z",
    updated_at: "2026-10-12T12:50:25Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6124608925`,
  });
  const laterPlainRequest = ordinaryRequest({
    id: 6124754828,
    created_at: "2026-10-12T12:59:17Z",
    updated_at: "2026-10-12T12:59:17Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6124754828`,
  });
  const latestClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 6124820433,
    created_at: "2026-10-12T13:03:15Z",
    updated_at: "2026-10-12T13:03:15Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6124820433`,
  });
  const recoveryComments = [
    ordinaryRequest(),
    cleanIssueComment(HEAD),
    failure(),
    canonicalUserRequest,
    canonicalClean,
    laterPlainRequest,
    latestClean,
  ];
  const github = createGitHubMock({
    issueComments: recoveryComments,
    selfVerifierRun: verifierSelfRun({ created_at: "2026-10-12T12:45:30Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "provider-failure-observed-pr100-recovery",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.counts.indeterminate, 0);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(github.calls.some(({ path, body }) =>
    path.includes("/reactions") ||
    String(body?.query || "").includes("CodexReviewGateReaction")
  ), false, "chronologically superseded known failures need no request reactions");
  assert.equal(github.calls.some(({ path }) =>
    path.includes("/collaborators/") && path.endsWith("/permission")
  ), false, "chronologically superseded known failures need no request permissions");

  const unresolvedThreadGitHub = createGitHubMock({
    issueComments: recoveryComments,
    reviewThreads: [reviewThread({
      id: "PRRT_known_failure_unresolved_old_thread",
      isResolved: false,
      isOutdated: true,
    })],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-10-12T12:45:30Z" }),
  });
  const threadEnvironment = runtimeEnvironment(context, {
    suffix: "provider-failure-recovery-preserves-unresolved-threads",
  });
  const { result: threadBlocked } = await runGate(threadEnvironment, unresolvedThreadGitHub);
  assert.equal(threadBlocked.report.gateOutcome, "success", threadBlocked.report.reason);
  assert.equal(threadBlocked.report.reviewThreads.status, "not_read");
  assert.equal(threadBlocked.report.reviewThreads.unresolved, "unknown");
  assert.equal(threadBlocked.report.counts.indeterminate, 0);
  assert.deepEqual(unresolvedThreadGitHub.statusWrites, []);

  const laterVerifierRun = createGitHubMock({
    issueComments: recoveryComments,
    selfVerifierRun: verifierSelfRun({ created_at: "2026-10-12T13:10:00Z" }),
  });
  const laterVerifierEnvironment = runtimeEnvironment(context, {
    suffix: "provider-failure-recovery-after-newer-verifier-run",
  });
  const { result: laterVerifier } = await runGate(laterVerifierEnvironment, laterVerifierRun);
  assert.equal(laterVerifier.report.gateOutcome, "success", laterVerifier.report.reason);
  assert.equal(laterVerifier.report.counts.indeterminate, 0);
  assert.equal(laterVerifierRun.calls.some(({ path, body }) =>
    path.includes("/reactions") ||
    String(body?.query || "").includes("CodexReviewGateReaction")
  ), false);
  assert.deepEqual(laterVerifierRun.statusWrites, []);

  const unresolvedFindingGitHub = createGitHubMock({
    issueComments: recoveryComments.concat(findingIssueComment(HEAD, {
      id: 6124700000,
      created_at: "2026-10-12T12:55:00Z",
      updated_at: "2026-10-12T12:55:00Z",
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6124700000`,
    })),
    selfVerifierRun: verifierSelfRun({ created_at: "2026-10-12T12:45:30Z" }),
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "provider-failure-recovery-preserves-unresolved-finding",
  });
  const { result: findingBlocked } = await runGate(findingEnvironment, unresolvedFindingGitHub);
  assert.equal(findingBlocked.report.gateOutcome, "failure");
  assert.equal(findingBlocked.report.recoveryCode, "fix_findings");
  assert.equal(findingBlocked.report.counts.unresolved, 1);
  assert.equal(findingBlocked.report.counts.indeterminate, 0);
  assert.deepEqual(unresolvedFindingGitHub.statusWrites, []);

  const noRecovery = createGitHubMock({
    issueComments: [
      ordinaryRequest(),
      cleanIssueComment(HEAD),
      failure({ created_at: "2026-10-12T12:44:00Z", updated_at: "2026-10-12T12:44:00Z" }),
    ],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-10-12T12:45:30Z" }),
  });
  const noRecoveryEnvironment = runtimeEnvironment(context, {
    suffix: "provider-failure-needs-new-generation",
  });
  const { result: blocked } = await runGate(noRecoveryEnvironment, noRecovery);
  assert.equal(blocked.report.gateOutcome, "pending");
  assert.equal(blocked.report.recoveryCode, "request_clean_generation");
  assert.equal(blocked.report.counts.indeterminate, 1);
  assert.match(blocked.report.reason, /service failure/iu);
  assert.match(
    readFileSync(noRecoveryEnvironment.GITHUB_STEP_SUMMARY, "utf8"),
    /Post one fresh eligible, unedited.*trusted unedited top-level Codex terminal clean.*exact current PR head; reconcile only after it arrives/u,
  );

  const nonRecoveringCases = [
    ["failure-after-latest-clean", recoveryComments.concat(failure({
      id: 6124900000,
      created_at: "2026-10-12T13:04:00Z",
      updated_at: "2026-10-12T13:04:00Z",
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-6124900000`,
    }))],
    ["edited-failure", recoveryComments.map((comment) =>
      String(comment.id) === "6123667182"
        ? failure({ updated_at: "2026-10-12T11:50:00Z" })
        : comment
    )],
    ["unknown-error-prose", recoveryComments.map((comment) =>
      String(comment.id) === "6123667182"
        ? failure({ body: failureBody.replace("Unknown error", "Unknown error: 503") })
        : comment
    )],
    ["wrong-app", recoveryComments.map((comment) =>
      String(comment.id) === "6123667182"
        ? failure({ performed_via_github_app: { slug: "wrong-app" } })
        : comment
    )],
  ];
  for (const [suffix, issueComments] of nonRecoveringCases) {
    const githubCase = createGitHubMock({
      issueComments,
      selfVerifierRun: verifierSelfRun({ created_at: "2026-10-12T12:45:30Z" }),
    });
    const environmentCase = runtimeEnvironment(context, {
      suffix: `provider-failure-${suffix}`,
    });
    const { result: blockedCase } = await runGate(environmentCase, githubCase);
    assert.notEqual(blockedCase.report.gateOutcome, "success", suffix);
    assert.equal(blockedCase.report.counts.indeterminate > 0, true, suffix);
    assert.equal(githubCase.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a pre-run request's unclosed eyes activity does not block current-head clean recovery", async (context) => {
  const oldRequest = ordinaryRequest({
    id: 511,
    created_at: "2026-08-25T07:50:00Z",
    updated_at: "2026-08-25T07:50:00Z",
  });
  const github = createGitHubMock({
    issueComments: [oldRequest, recoveryRequest(), recoveryClean()],
    reactionsByCommentId: new Map([[String(oldRequest.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T07:51:00Z",
    })]]]),
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-recovery-preserves-old-eyes",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("PR 34 User canonical request recovers despite stale metadata with threads not inventoried", async (context) => {
  const cutoff = "2026-10-09T15:45:43Z";
  const oldRequests = [
    [6081765588, OLD_HEAD, "2026-10-09T13:23:00Z", "2026-10-09T13:24:00Z"],
    [6081984535, NEXT_HEAD, "2026-10-09T13:34:27Z", "2026-10-09T13:35:00Z"],
    [6083244766, TEST_MERGE, "2026-10-09T14:46:18Z", "2026-10-09T14:47:00Z"],
    [6083952919, "f".repeat(40), "2026-10-09T15:27:14Z", "2026-10-09T15:28:00Z"],
  ].map(([id, headSha, created_at]) => ordinaryRequest({
    id,
    body: canonicalRequestBody(headSha, { runId: "37954193317" }),
    created_at,
    updated_at: created_at,
    user: { login: "JoeyTeng-Codex", type: "User" },
  }));
  const currentRequest = ordinaryRequest({
    id: 6084271279,
    body: canonicalRequestBody(HEAD, { runId: "37954193317" }),
    created_at: "2026-10-09T15:46:24Z",
    updated_at: "2026-10-09T15:46:24Z",
    user: { login: "JoeyTeng-Codex", type: "User" },
  });
  const clean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 6084355624,
    created_at: "2026-10-09T15:51:34Z",
    updated_at: "2026-10-09T15:51:34Z",
  });
  const oldHeadWrapper = pr215InlineParentReview(OLD_HEAD, {
    id: 6084300001,
    submitted_at: "2026-10-09T15:49:30Z",
  });
  const oldEyes = new Map(oldRequests.map((request, index) => [
    String(request.id),
    [reaction({
      id: 701 + index,
      content: "eyes",
      created_at: [
        "2026-10-09T13:24:00Z",
        "2026-10-09T13:35:00Z",
        "2026-10-09T14:47:00Z",
        "2026-10-09T15:28:00Z",
      ][index],
    })],
  ]));
  const makeGitHub = ({
    reviewThreads = [],
    includeUnknownProvider = false,
    request = currentRequest,
    includeCurrentClean = true,
  } = {}) =>
    createGitHubMock({
      issueComments: [
        ...oldRequests,
        request,
        ...(includeUnknownProvider
          ? [opaqueProviderIssueComment({
              id: 6084300000,
              created_at: "2026-10-09T15:49:00Z",
              updated_at: "2026-10-09T15:49:00Z",
              performed_via_github_app: { slug: "unknown-provider-app" },
            })]
          : []),
        ...(includeCurrentClean ? [clean] : []),
      ],
      reviews: [oldHeadWrapper],
      reactionsByCommentId: oldEyes,
      reviewThreads,
      selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
    });
  const environmentFor = (suffix) => runtimeEnvironment(context, {
    suffix: `pr34-user-canonical-${suffix}`,
  });

  const blockedGitHub = makeGitHub({
    reviewThreads: [reviewThread({ id: "PRRT_pr34_unresolved", isResolved: false })],
  });
  const blockedEnvironment = environmentFor("unresolved-thread");
  const blocked = await runGate(blockedEnvironment, blockedGitHub);
  assert.equal(blocked.result.report.executionHealth, "healthy");
  assert.equal(blocked.result.report.gateOutcome, "success", blocked.result.report.reason);
  assert.equal(blocked.result.report.recoveryCode, "none");
  assert.deepEqual(blocked.result.report.counts, {
    unresolved: 0,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.deepEqual(
    [
      blocked.result.report.reviewThreads.status,
      blocked.result.report.reviewThreads.unresolved,
      blocked.result.report.reviewThreads.resolved,
      blocked.result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
  const blockedSummary = readFileSync(blockedEnvironment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(
    blockedSummary,
    /Inline conversations are not inventoried by this Action; GitHub's required conversation-resolution rule enforces them separately/u,
  );
  assert.equal(blockedSummary.trimEnd().split("\n").at(-1).startsWith("Steps to unblock: "), true);

  const resolvedGitHub = makeGitHub({
    reviewThreads: [reviewThread({ id: "PRRT_pr34_resolved", isResolved: true })],
  });
  const resolvedEnvironment = environmentFor("resolved-thread");
  const resolved = await runGate(resolvedEnvironment, resolvedGitHub);
  assert.equal(resolved.result.exitCode, 0, resolved.result.report.reason);
  assert.equal(resolved.result.report.gateOutcome, "success", resolved.result.report.reason);
  assert.equal(resolved.result.report.recoveryCode, "none");
  assert.equal(resolved.result.nextAction, "No recovery action is required.");
  assert.deepEqual(
    [
      resolved.result.report.reviewThreads.status,
      resolved.result.report.reviewThreads.unresolved,
      resolved.result.report.reviewThreads.resolved,
      resolved.result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
  assert.equal(resolved.result.report.requiresReplacementPr, false);

  const noCurrentCleanGitHub = makeGitHub({
    reviewThreads: [reviewThread({ id: "PRRT_pr34_resolved_without_clean", isResolved: true })],
    includeCurrentClean: false,
  });
  const noCurrentClean = await runGate(
    environmentFor("old-wrapper-without-current-clean"),
    noCurrentCleanGitHub,
  );
  assert.notEqual(noCurrentClean.result.report.gateOutcome, "success");
  assert.equal(
    noCurrentCleanGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
    "an old-head inline-parent wrapper cannot replace the current-head top-level clean",
  );

  const uncertainGitHub = makeGitHub({ includeUnknownProvider: true });
  const uncertain = await runGate(environmentFor("unknown-provider"), uncertainGitHub);
  assert.notEqual(uncertain.result.report.gateOutcome, "success");
  assert.equal(uncertain.result.report.recoveryCode, "request_clean_generation");
  assert.match(uncertain.result.report.reason, /invalid or incomplete/u);
  assert.match(uncertain.result.nextAction, /observed historical lineage cannot be closed safely/u);

  const wrongBaseRequest = ordinaryRequest({
    ...currentRequest,
    body: canonicalRequestBody(HEAD, {
      runId: "37954193317",
      baseSha: OLD_HEAD,
    }),
  });
  const wrongBinding = await runGate(
    environmentFor("wrong-base-binding"),
    makeGitHub({ request: wrongBaseRequest }),
  );
  assert.equal(wrongBinding.result.report.gateOutcome, "success", wrongBinding.result.report.reason);
  assert.equal(wrongBinding.result.report.requiresReplacementPr, false);
});

test("old official request reactions may churn between stable snapshots after head attestation", async (context) => {
  const oldRequest = ordinaryRequest({
    id: 512,
    created_at: "2026-08-25T07:50:00Z",
    updated_at: "2026-08-25T07:50:00Z",
  });
  const github = createGitHubMock({
    issueComments: [oldRequest, recoveryRequest(), recoveryClean()],
    reactionSnapshotsByCommentId: new Map([[String(oldRequest.id), [
      [reaction({
        id: 612,
        content: "eyes",
        created_at: "2026-08-25T08:11:30Z",
      })],
      [],
    ]]]),
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-recovery-old-reaction-churn",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.requiresReplacementPr, false);
});

test("current-head clean recovery preserves findings and provider provenance errors", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const cases = [
    {
      suffix: "current-head-finding",
      comments: [
        ordinaryRequest({
          id: 561,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        recoveryRequest(),
        findingIssueComment(HEAD, {
          id: 562,
          created_at: "2026-08-25T08:11:30Z",
          updated_at: "2026-08-25T08:11:30Z",
        }),
        recoveryClean(),
      ],
    },
    {
      suffix: "provider-provenance-error",
      comments: [
        ordinaryRequest({
          id: 563,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        recoveryRequest(),
        opaqueProviderIssueComment({
          id: 564,
          created_at: "2026-08-25T08:11:30Z",
          updated_at: "2026-08-25T08:11:30Z",
          performed_via_github_app: { slug: "untrusted-app" },
        }),
        recoveryClean(),
      ],
    },
  ];

  for (const { suffix, comments } of cases) {
    const github = createGitHubMock({
      issueComments: comments,
      selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `post-run-recovery-preserved-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("an APPROVED review cannot replace a post-run current-head top-level clean", async (context) => {
  const github = createGitHubMock({
    issueComments: [ordinaryRequest({
      id: 521,
      created_at: "2026-08-25T07:50:00Z",
      updated_at: "2026-08-25T07:50:00Z",
    }), recoveryRequest()],
    reviews: [approvedReview(HEAD, {
      id: 522,
      submitted_at: "2026-08-25T08:12:00Z",
    })],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-recovery-approved-not-comment-clean",
  });
  const { result } = await runGate(environment, github);

  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an inline-parent review cannot replace a post-run current-head top-level clean", async (context) => {
  const github = createGitHubMock({
    issueComments: [
      ordinaryRequest({
        id: 523,
        created_at: "2026-08-25T07:50:00Z",
        updated_at: "2026-08-25T07:50:00Z",
      }),
      recoveryRequest(),
    ],
    reviews: [inlineParentReview(HEAD, {
      id: 524,
      submitted_at: "2026-08-25T08:12:00Z",
    })],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-recovery-inline-parent-not-comment-clean",
  });
  const { result } = await runGate(environment, github);

  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("post-run direct clean ignores stale request scope but respects a later base epoch", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const exact = workflowRequest({
    id: 531,
    body: canonicalRequestBody(),
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
  });
  const clean = recoveryClean();
  const github = createGitHubMock({
    issueComments: [exact, clean],
    selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-exact-canonical-request",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);

  const staleBaseRequest = workflowRequest({
    id: 532,
    body: canonicalRequestBody(HEAD, { baseSha: OLD_HEAD }),
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
  });
  const staleBaseGithub = createGitHubMock({
    issueComments: [staleBaseRequest, clean],
    selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
  });
  const staleBaseEnvironment = runtimeEnvironment(context, {
    suffix: "post-run-canonical-stale-base",
  });
  const { result: staleBase } = await runGate(staleBaseEnvironment, staleBaseGithub);
  assert.equal(staleBase.report.gateOutcome, "success");
  assert.equal(hasRequestReactionGraphQlCall(staleBaseGithub, staleBaseRequest.id), false);
  assert.equal(staleBaseGithub.statusWrites.some(({ state }) => state === "success"), false);

  const postEpochGithub = createGitHubMock({
    issueComments: [exact, clean],
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:05:00Z" }),
    selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
  });
  const postEpochEnvironment = runtimeEnvironment(context, {
    suffix: "post-run-canonical-after-base-epoch-exact-head-clean",
  });
  const { result: postEpoch } = await runGate(postEpochEnvironment, postEpochGithub);
  assert.equal(postEpoch.report.gateOutcome, "success", postEpoch.report.reason);
  assert.equal(postEpoch.report.requiresReplacementPr, false);
  assert.equal(postEpochGithub.statusWrites.some(({ state }) => state === "success"), false);
});

test("a fresh ordinary request followed by an exact-head clean recovers without prior requests", async (context) => {
  const github = createGitHubMock({
    issueComments: [recoveryRequest(), recoveryClean()],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "post-run-recovery-no-prior-request",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.requiresReplacementPr, false);
});

test("direct current-head clean has no verifier, request, or clean-lineage timestamp floor", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const cases = [
    {
      suffix: "request-equals-cutoff",
      request: recoveryRequest({
        created_at: cutoff,
        updated_at: cutoff,
      }),
      clean: recoveryClean(),
    },
    {
      suffix: "clean-equals-request",
      request: recoveryRequest(),
      clean: recoveryClean({
        created_at: "2026-08-25T08:11:00Z",
        updated_at: "2026-08-25T08:11:00Z",
      }),
    },
    {
      suffix: "clean-equals-cutoff",
      request: recoveryRequest({
        created_at: "2026-08-25T08:09:00Z",
        updated_at: "2026-08-25T08:09:00Z",
      }),
      clean: recoveryClean({
        created_at: cutoff,
        updated_at: cutoff,
      }),
    },
  ];

  for (const { suffix, request, clean } of cases) {
    const github = createGitHubMock({
      issueComments: [
        ordinaryRequest({
          id: 541,
          created_at: "2026-08-25T07:30:00Z",
          updated_at: "2026-08-25T07:30:00Z",
        }),
        ordinaryRequest({
          id: 542,
          created_at: "2026-08-25T07:40:00Z",
          updated_at: "2026-08-25T07:40:00Z",
        }),
        ordinaryRequest({
          id: 543,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        request,
        clean,
      ],
      selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `post-run-recovery-order-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome, "success", `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.exitCode, 0, suffix);
    assert.equal(github.calls.some(({ path, body }) =>
      path.includes("/reactions") ||
      String(body?.query || "").includes("CodexReviewGateReaction")
    ), false, suffix);
    assert.equal(github.calls.some(({ path }) =>
      path.includes("/collaborators/") && path.endsWith("/permission")
    ), false, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("edited requests do not invalidate direct clean, while edited or ambiguous carriers still fail closed", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const currentRequest = recoveryRequest();
  const currentClean = recoveryClean();
  const cases = [
    {
      suffix: "edited-request",
      comments: [
        ordinaryRequest({
          id: 551,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        { ...currentRequest, updated_at: "2026-08-25T08:11:30Z" },
        currentClean,
      ],
      expectSuccess: true,
    },
    {
      suffix: "edited-clean",
      comments: [
        ordinaryRequest({
          id: 552,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        currentRequest,
        { ...currentClean, updated_at: "2026-08-25T08:13:00Z" },
      ],
    },
    {
      suffix: "same-time-provider-progress",
      comments: [
        ordinaryRequest({
          id: 553,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        currentRequest,
        currentClean,
        progressIssueComment({
          id: 554,
          created_at: currentClean.created_at,
          updated_at: currentClean.created_at,
        }),
      ],
      expectSuccess: true,
    },
    {
      suffix: "same-time-opaque-activity",
      comments: [
        ordinaryRequest({
          id: 555,
          created_at: "2026-08-25T07:50:00Z",
          updated_at: "2026-08-25T07:50:00Z",
        }),
        currentRequest,
        currentClean,
        opaqueProviderIssueComment({
          id: 556,
          created_at: currentClean.created_at,
          updated_at: currentClean.created_at,
        }),
      ],
      expectSuccess: true,
    },
  ];

  const ambiguousClean = recoveryClean({
    body: `Codex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${HEAD.slice(0, 10)}\``,
  });
  cases.push({
    suffix: "ambiguous-clean-sha",
    comments: [
      ordinaryRequest({
        id: 557,
        created_at: "2026-08-25T07:50:00Z",
        updated_at: "2026-08-25T07:50:00Z",
      }),
      currentRequest,
      ambiguousClean,
    ],
    commitResolution: () => ({ status: 422, message: "short SHA is ambiguous" }),
  });
  cases.push({
    suffix: "deleted-post-run-boundary",
    comments: [
      ordinaryRequest({
        id: 558,
        created_at: "2026-08-25T07:50:00Z",
        updated_at: "2026-08-25T07:50:00Z",
      }),
      currentRequest,
      currentClean,
    ],
    deletedEvents: [deletedCommentEvent({
      id: "CDE_post_run_boundary",
      createdAt: "2026-08-25T08:11:30Z",
    })],
  });
  cases.push({
    suffix: "request-before-new-base-epoch",
    comments: [
      ordinaryRequest({
        id: 559,
        created_at: "2026-08-25T07:50:00Z",
        updated_at: "2026-08-25T07:50:00Z",
      }),
      currentRequest,
      currentClean,
    ],
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T08:11:30Z" }),
    expectSuccess: true,
  });
  cases.push({
    suffix: "later-request-after-clean",
    comments: [
      ordinaryRequest({
        id: 560,
        created_at: "2026-08-25T07:50:00Z",
        updated_at: "2026-08-25T07:50:00Z",
      }),
      currentRequest,
      currentClean,
      ordinaryRequest({
        id: 565,
        created_at: "2026-08-25T08:13:00Z",
        updated_at: "2026-08-25T08:13:00Z",
      }),
    ],
    expectSuccess: true,
  });

  for (const { suffix, comments, commitResolution, deletedEvents, baseEpoch, expectSuccess = false } of cases) {
    const github = createGitHubMock({
      issueComments: comments,
      commitResolution,
      deletedCommentEvents: deletedEvents,
      baseEpoch,
      selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `post-run-recovery-unsafe-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome === "success", expectSuccess, `${suffix}: ${result.report.reason}`);
    assert.equal(result.exitCode, expectSuccess ? 0 : 1, suffix);
    if (expectSuccess) {
      assert.equal(github.calls.some(({ path, body }) =>
        path.includes("/reactions") ||
        String(body?.query || "").includes("CodexReviewGateReaction")
      ), false, suffix);
    }
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a trusted pre-run issue-comment clean stays eligible alongside a pre-run APPROVED review", async (context) => {
  const request = ordinaryRequest();
  const review = approvedReview(HEAD, {
    submitted_at: "2026-08-25T08:05:00Z",
  });
  const requestAcknowledgement = new Map([[String(request.id), [reaction({
    content: "eyes",
    created_at: "2026-08-25T08:00:30Z",
  })]]]);
  const selfVerifierRun = verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" });

  const reviewOnlyGitHub = createGitHubMock({
    issueComments: [request],
    reviews: [review],
    reactionsByCommentId: requestAcknowledgement,
    selfVerifierRun,
  });
  const reviewOnlyEnvironment = runtimeEnvironment(context, {
    suffix: "pre-run-approved-review-first-generation",
  });
  const { result: reviewOnly } = await runGate(reviewOnlyEnvironment, reviewOnlyGitHub);
  assert.equal(reviewOnly.exitCode, 0, reviewOnly.report.reason);
  assert.equal(reviewOnly.report.gateOutcome, "success");

  const mixedGitHub = createGitHubMock({
    issueComments: [request, cleanIssueComment(HEAD)],
    reviews: [review],
    reactionsByCommentId: requestAcknowledgement,
    selfVerifierRun,
  });
  const mixedEnvironment = runtimeEnvironment(context, {
    suffix: "pre-run-comment-plus-approved-review",
  });
  const { result: mixed } = await runGate(mixedEnvironment, mixedGitHub);
  assert.equal(mixed.exitCode, 0, mixed.report.reason);
  assert.equal(mixed.report.executionHealth, "healthy");
  assert.equal(mixed.report.gateOutcome, "success", mixed.report.reason);
  assert.equal(mixed.report.recoveryCode, "none");
  assert.deepEqual(mixedGitHub.statusWrites, []);
});

test("an earlier canonical workflow request may close the historical generation before ordinary recovery", async (context) => {
  const github = createGitHubMock({
    issueComments: [
      workflowRequest({ body: canonicalRequestBody(HEAD, { runId: "122" }) }),
      cleanIssueComment(HEAD),
      recoveryRequest(),
      recoveryClean(),
    ],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, { suffix: "recovery-canonical-prior-request" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.deepEqual(github.statusWrites, []);
});

test("historical canonical base tuples do not block a fresh exact-head recovery", async (context) => {
  for (const [suffix, baseOverride] of [
    ["base-sha", { baseSha: OLD_HEAD }],
    ["base-ref", { baseRef: "release" }],
    ["base-repository", { baseRepositoryId: REPO_ID + 1 }],
  ]) {
    const priorRequest = workflowRequest({
      body: canonicalRequestBody(HEAD, { runId: "122", ...baseOverride }),
    });
    const github = createGitHubMock({
      issueComments: [priorRequest, cleanIssueComment(HEAD), recoveryRequest(), recoveryClean()],
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-wrong-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "success", `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("an existing exact-head clean survives irrelevant results but rejects invalid provider provenance", async (context) => {
  const prior = [ordinaryRequest(), cleanIssueComment(HEAD)];
  const cases = [
    ["no-new-request", [...prior, recoveryClean()], true],
    ["old-head-clean", [...prior, recoveryRequest(), recoveryClean({
      body: cleanIssueComment(OLD_HEAD).body,
    })], true],
    ["human-copy", [...prior, recoveryRequest(), recoveryClean({
      user: HUMAN,
      performed_via_github_app: null,
    })], true],
    ["invalid-provider-provenance", [...prior, recoveryRequest(), recoveryClean({ user: HUMAN })], false],
  ];
  for (const [suffix, issueComments, expectSuccess] of cases) {
    const github = createGitHubMock({
      issueComments,
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, expectSuccess ? 0 : 1, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome === "success", expectSuccess, suffix);
    if (expectSuccess) {
      assert.equal(result.report.recoveryCode, "none", suffix);
      if (suffix === "human-copy") {
        assert.match(result.report.reason, /issue-comment 201\b/u);
      }
      assert.equal(github.calls.some(({ path, body }) =>
        path.includes("/reactions") ||
        String(body?.query || "").includes("CodexReviewGateReaction")
      ), false, suffix);
      assert.equal(github.calls.some(({ path }) =>
        path.includes("/collaborators/") && path.endsWith("/permission")
      ), false, suffix);
    } else {
      assert.match(result.report.reason, /invalid Bot\/App provenance/u, suffix);
    }
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("an exact canonical second request can recover after a pre-run generation", async (context) => {
  const canonical = workflowRequest({
    id: 301,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-301`,
  });
  const github = createGitHubMock({
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD), canonical, recoveryClean()],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "recovery-canonical-second-request",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
});

test("a later canonical clean can supersede only an otherwise-valid hashless clean", async (context) => {
  const verifierRunId = 39473808375;
  const firstRequest = workflowRequest({
    id: 6298004126,
    body: canonicalRequestBody(HEAD, { runId: "39473852001" }),
    user: { ...HUMAN, login: "JoeyTeng-Codex" },
    created_at: "2026-10-20T18:20:32Z",
    updated_at: "2026-10-20T18:20:32Z",
  });
  const hashlessClean = cleanIssueComment(HEAD, {
    id: 6298097004,
    body: [
      "Codex Review: Didn't find any major issues.",
      "",
      ...officialCodexAboutFooter(),
    ].join("\n"),
    created_at: "2026-10-20T18:25:13Z",
    updated_at: "2026-10-20T18:25:13Z",
  });
  const recoveryRequest = workflowRequest({
    id: 6298601972,
    body: canonicalRequestBody(HEAD, { runId: "39478113977" }),
    user: { ...HUMAN, login: "JoeyTeng-Codex" },
    created_at: "2026-10-20T18:49:48Z",
    updated_at: "2026-10-20T18:49:48Z",
  });
  const recoveryClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 6298648788,
    created_at: "2026-10-20T18:51:59Z",
    updated_at: "2026-10-20T18:51:59Z",
  });
  const selfVerifierRun = verifierSelfRun({
    id: verifierRunId,
    run_attempt: 4,
    created_at: "2026-10-20T18:20:03Z",
    run_started_at: "2026-10-20T18:52:16Z",
    html_url: `https://github.com/${REPOSITORY}/actions/runs/${verifierRunId}`,
  });
  const github = createGitHubMock({
    issueComments: [firstRequest, hashlessClean, recoveryRequest, recoveryClean],
    selfVerifierRun,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "hashless-clean-canonical-recovery",
  });
  environment.GITHUB_RUN_ID = String(verifierRunId);

  const { result } = await runGate(environment, github);
  assert.equal(
    result.exitCode,
    0,
    `${result.report.gateOutcome}: ${result.report.reason}`,
  );
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.deepEqual(github.statusWrites, []);
});

test("a later direct exact-head clean supersedes a recognized hashless-clean error after a verifier rerun", async (context) => {
  const firstRequest = workflowRequest({
    id: 6298004126,
    body: canonicalRequestBody(HEAD, { runId: "39473852001" }),
    user: { ...HUMAN, login: "JoeyTeng-Codex" },
    created_at: "2026-10-20T18:20:32Z",
    updated_at: "2026-10-20T18:20:32Z",
  });
  const hashlessClean = cleanIssueComment(HEAD, {
    id: 6298097004,
    body: [
      "Codex Review: Didn't find any major issues.",
      "",
      ...officialCodexAboutFooter(),
    ].join("\n"),
    created_at: "2026-10-20T18:25:13Z",
    updated_at: "2026-10-20T18:25:13Z",
  });
  const recoveryRequest = workflowRequest({
    id: 6298601972,
    body: canonicalRequestBody(HEAD, { runId: "39478113977" }),
    user: { ...HUMAN, login: "JoeyTeng-Codex" },
    created_at: "2026-10-20T18:49:48Z",
    updated_at: "2026-10-20T18:49:48Z",
  });
  const directClean = cleanIssueComment(HEAD, {
    id: 6298648788,
    created_at: "2026-10-20T18:51:59Z",
    updated_at: "2026-10-20T18:51:59Z",
  });
  const verifierRunId = 39473808375;
  const github = createGitHubMock({
    issueComments: [firstRequest, hashlessClean, recoveryRequest, directClean],
    selfVerifierRun: verifierSelfRun({
      id: verifierRunId,
      run_attempt: 4,
      created_at: "2026-10-20T18:53:00Z",
      run_started_at: "2026-10-20T18:53:30Z",
      html_url: `https://github.com/${REPOSITORY}/actions/runs/${verifierRunId}`,
    }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "hashless-error-direct-clean-after-rerun",
  });
  environment.GITHUB_RUN_ID = String(verifierRunId);

  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(github.statusWrites, []);
});

test("hashless clean recovery does not relax marker, head, edit, provenance, history, or finding guards", async (context) => {
  const verifierRunId = 39473808375;
  const firstRequest = workflowRequest({
    id: 6298004126,
    body: canonicalRequestBody(HEAD, { runId: String(verifierRunId) }),
    created_at: "2026-10-20T18:20:32Z",
    updated_at: "2026-10-20T18:20:32Z",
  });
  const hashlessClean = cleanIssueComment(HEAD, {
    id: 6298097004,
    body: [
      "Codex Review: Didn't find any major issues.",
      "",
      ...officialCodexAboutFooter(),
    ].join("\n"),
    created_at: "2026-10-20T18:25:13Z",
    updated_at: "2026-10-20T18:25:13Z",
  });
  const recoveryRequest = workflowRequest({
    id: 6298601972,
    body: canonicalRequestBody(HEAD, { runId: String(verifierRunId) }),
    created_at: "2026-10-20T18:49:48Z",
    updated_at: "2026-10-20T18:49:48Z",
  });
  const recoveryClean = cleanIssueComment(HEAD, {
    id: 6298648788,
    created_at: "2026-10-20T18:51:59Z",
    updated_at: "2026-10-20T18:51:59Z",
  });
  const selfVerifierRun = verifierSelfRun({
    id: verifierRunId,
    run_attempt: 4,
    created_at: "2026-10-20T18:20:03Z",
    run_started_at: "2026-10-20T18:52:16Z",
    html_url: `https://github.com/${REPOSITORY}/actions/runs/${verifierRunId}`,
  });
  const finding = findingIssueComment(HEAD, {
    id: 6298200000,
    created_at: "2026-10-20T18:30:00Z",
    updated_at: "2026-10-20T18:30:00Z",
  });
  const hashlessBody = hashlessClean.body;
  const malformedHashless = [
    [
      "duplicate-marker",
      [
        "Codex Review: Didn't find any major issues.",
        "",
        "**Reviewed commit:** `aaaaaaaaaa`",
        "",
        "**Reviewed commit:** `aaaaaaaaaa`",
      ].join("\n"),
    ],
    [
      "malformed-marker",
      [
        "Codex Review: Didn't find any major issues.",
        "",
        "**Reviewed commit:**",
        "`aaaaaaaaaa`",
      ].join("\n"),
    ],
    [
      "bad-footer",
      hashlessBody.replace("</details>", "Please fix this.\n</details>"),
    ],
    [
      "finding-bearing",
      hashlessBody.replace(
        "Codex Review: Didn't find any major issues.",
        "Codex Review: Didn't find any major issues.\n\n### 💡 Codex Review",
      ),
    ],
  ];
  const cases = [
    {
      suffix: "hashless-alone",
      comments: [firstRequest, hashlessClean],
      expectedOutcome: "pending",
    },
    {
      suffix: "no-latest-clean",
      comments: [firstRequest, hashlessClean, recoveryRequest],
      expectedOutcome: "pending",
    },
    {
      suffix: "clean-before-request",
      comments: [
        firstRequest,
        hashlessClean,
        cleanIssueComment(HEAD, {
          id: 6298601900,
          created_at: "2026-10-20T18:49:47Z",
          updated_at: "2026-10-20T18:49:47Z",
        }),
        recoveryRequest,
      ],
      expectedOutcome: "success",
    },
    {
      suffix: "wrong-head-clean",
      comments: [firstRequest, hashlessClean, recoveryRequest, cleanIssueComment(OLD_HEAD, {
        id: recoveryClean.id,
        created_at: recoveryClean.created_at,
        updated_at: recoveryClean.updated_at,
      })],
    },
    {
      suffix: "ambiguous-head-clean",
      comments: [firstRequest, hashlessClean, recoveryRequest, cleanIssueComment(HEAD.slice(0, 10), {
        id: recoveryClean.id,
        created_at: recoveryClean.created_at,
        updated_at: recoveryClean.updated_at,
      })],
      commitResolution: () => ({ status: 422, message: "short SHA is ambiguous" }),
    },
    ...malformedHashless.map(([suffix, body]) => ({
      suffix,
      comments: [
        firstRequest,
        { ...hashlessClean, body },
        recoveryRequest,
        recoveryClean,
      ],
    })),
    {
      suffix: "edited-hashless-carrier",
      comments: [
        firstRequest,
        { ...hashlessClean, updated_at: "2026-10-20T18:26:00Z" },
        recoveryRequest,
        recoveryClean,
      ],
    },
    {
      suffix: "invalid-hashless-carrier-chronology",
      comments: [
        firstRequest,
        { ...hashlessClean, updated_at: "2026-10-20T18:25:12Z" },
        recoveryRequest,
        recoveryClean,
      ],
    },
    {
      suffix: "edited-recovery-request",
      comments: [
        firstRequest,
        hashlessClean,
        { ...recoveryRequest, updated_at: "2026-10-20T18:49:49Z" },
        recoveryClean,
      ],
      expectedOutcome: "success",
    },
    {
      suffix: "edited-recovery-clean",
      comments: [
        firstRequest,
        hashlessClean,
        recoveryRequest,
        { ...recoveryClean, updated_at: "2026-10-20T18:52:00Z" },
      ],
    },
    {
      suffix: "invalid-provider-provenance",
      comments: [
        firstRequest,
        hashlessClean,
        recoveryRequest,
        { ...recoveryClean, performed_via_github_app: { slug: "other-app" } },
      ],
    },
    {
      suffix: "deleted-provider-history",
      comments: [firstRequest, hashlessClean, recoveryRequest, recoveryClean],
      deletedEvents: [deletedCommentEvent({
        id: "CDE_hashless_provider_history",
        createdAt: "2026-10-20T18:35:00Z",
      })],
    },
    {
      suffix: "base-epoch-after-request",
      comments: [firstRequest, hashlessClean, recoveryRequest, recoveryClean],
      baseEpoch: baseRefChangedEvent({ createdAt: "2026-10-20T18:50:30Z" }),
      expectedOutcome: "success",
    },
    {
      suffix: "unresolved-prior-finding",
      comments: [firstRequest, hashlessClean, finding, recoveryRequest, recoveryClean],
      expectedOutcome: "failure",
    },
    {
      suffix: "unresolved-old-inline-thread",
      comments: [firstRequest, hashlessClean, recoveryRequest, recoveryClean],
      reviewThreads: [reviewThread({
        id: "PRRT_hashless_old_unresolved",
        isResolved: false,
        isOutdated: true,
        comments: { nodes: [{
          url: `https://github.com/${REPOSITORY}/pull/${PR}#discussion_r6298200001`,
          author: { ...CODEX_BOT },
        }] },
      })],
      expectedOutcome: "success",
      expectedRecovery: "none",
    },
  ];

  for (const { suffix, comments, commitResolution, deletedEvents, baseEpoch, reviewThreads,
    expectedOutcome, expectedRecovery } of cases) {
    const github = createGitHubMock({
      issueComments: comments,
      commitResolution,
      deletedCommentEvents: deletedEvents,
      baseEpoch,
      reviewThreads,
      selfVerifierRun,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `hashless-guard-${suffix}`,
    });
    environment.GITHUB_RUN_ID = String(verifierRunId);
    const { result } = await runGate(environment, github);

    if (expectedOutcome === "success") {
      assert.equal(result.report.gateOutcome, "success", suffix);
      assert.equal(result.report.reviewThreads.status, "not_read", suffix);
      assert.equal(result.report.reviewThreads.unresolved, "unknown", suffix);
      assert.equal(github.calls.some(({ body }) =>
        body?.query?.includes("CodexReviewGateReviewThreads")
      ), false, suffix);
    } else {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
    }
    if (expectedOutcome) assert.equal(result.report.gateOutcome, expectedOutcome, suffix);
    if (expectedRecovery) assert.equal(result.report.recoveryCode, expectedRecovery, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a later ordinary request does not expire an existing exact-head clean", async (context) => {
  const github = createGitHubMock({
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD), recoveryRequest()],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, { suffix: "recovery-wait-for-new-clean" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none", result.report.reason);
  assert.equal(result.report.requiresReplacementPr, false);
  assert.deepEqual(github.statusWrites, []);
});

test("unresolved thread fixtures never change evidence outcomes or recovery guidance", async (context) => {
  const cutoff = "2026-08-25T08:10:00Z";
  const unresolvedThread = reviewThread({
    id: "PRRT_primary_codex_recovery",
    isResolved: false,
    path: "src/review.mjs",
    url: `https://github.com/${REPOSITORY}/pull/${PR}#discussion_primary`,
  });
  const cases = [
    {
      suffix: "prerun-clean",
      issueComments: [
        ordinaryRequest(),
        cleanIssueComment(HEAD, {
          created_at: "2026-08-25T08:02:00Z",
          updated_at: "2026-08-25T08:02:00Z",
        }),
      ],
      expectedOutcome: "success",
      expectedRecovery: "none",
      expectedReason: /Stable current-head Codex clean evidence/u,
    },
    {
      suffix: "postrun-request-awaiting-result",
      issueComments: [ordinaryRequest(), cleanIssueComment(HEAD), recoveryRequest()],
      expectedOutcome: "success",
      expectedRecovery: "none",
      expectedReason: /Stable current-head Codex clean evidence/u,
    },
    {
      suffix: "no-terminal-result",
      issueComments: [],
      expectedOutcome: "pending",
      expectedRecovery: "wait_provider",
      expectedReason: /No complete Codex terminal result is bound to the current head/u,
    },
  ];

  for (const scenario of cases) {
    const github = createGitHubMock({
      issueComments: scenario.issueComments,
      reviewThreads: [unresolvedThread],
      selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `unresolved-thread-${scenario.suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.executionHealth, "healthy", scenario.suffix);
    assert.equal(result.report.gateOutcome, scenario.expectedOutcome, scenario.suffix);
    assert.equal(result.report.recoveryCode, scenario.expectedRecovery, scenario.suffix);
    assert.match(result.report.reason, scenario.expectedReason, scenario.suffix);
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.equal(result.report.reviewThreads.status, "not_read", scenario.suffix);
    assert.equal(result.report.reviewThreads.unresolved, "unknown", scenario.suffix);
    assert.equal(github.calls.some(({ body }) =>
      body?.query?.includes("CodexReviewGateReviewThreads")
    ), false, scenario.suffix);
    if (scenario.expectedOutcome === "success") {
      assert.match(summary, /Gate success is not merge readiness/u);
    } else {
      assert.match(summary, /exact current PR head/u);
      assert.doesNotMatch(summary, /unresolved pull-request review thread/u);
    }
  }

  const qualifyingGitHub = createGitHubMock({
    issueComments: recoveryEvidence(),
    reviewThreads: [unresolvedThread],
    selfVerifierRun: verifierSelfRun({ created_at: cutoff }),
  });
  const qualifyingEnvironment = runtimeEnvironment(context, {
    suffix: "unresolved-thread-otherwise-qualifying-clean",
  });
  const { result: qualifying } = await runGate(qualifyingEnvironment, qualifyingGitHub);
  assert.equal(qualifying.report.gateOutcome, "success", qualifying.report.reason);
  assert.equal(qualifying.report.recoveryCode, "none");
  assert.equal(qualifying.report.reviewThreads.status, "not_read");
  assert.equal(qualifying.report.reviewThreads.unresolved, "unknown");
  assert.match(
    readFileSync(qualifyingEnvironment.GITHUB_STEP_SUMMARY, "utf8"),
    /Gate success is not merge readiness/u,
  );
});

test("direct exact-head clean does not use verifier-run or request timestamps as floors", async (context) => {
  const cases = [
    ["request-before-cutoff", "2026-08-25T08:09:00Z", "2026-08-25T08:12:00Z"],
    ["request-at-cutoff", "2026-08-25T08:10:00Z", "2026-08-25T08:12:00Z"],
    ["clean-before-cutoff", "2026-08-25T08:11:00Z", "2026-08-25T08:09:00Z"],
    ["clean-at-cutoff", "2026-08-25T08:11:00Z", "2026-08-25T08:10:00Z"],
    ["clean-at-request", "2026-08-25T08:11:00Z", "2026-08-25T08:11:00Z"],
  ];
  for (const [suffix, requestAt, cleanAt] of cases) {
    const github = createGitHubMock({
      issueComments: [
        ordinaryRequest(),
        cleanIssueComment(HEAD),
        recoveryRequest({ created_at: requestAt, updated_at: requestAt }),
        recoveryClean({ created_at: cleanAt, updated_at: cleanAt }),
      ],
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-time-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(github.calls.some(({ path }) => path.includes("/reactions")), false, suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("verifier clean recovery rejects missing or malformed exact-run metadata", async (context) => {
  const cases = [
    ["missing-created-at", verifierSelfRun({ created_at: undefined })],
    ["malformed-created-at", verifierSelfRun({ created_at: "not-a-timestamp" })],
  ];
  for (const [suffix, selfVerifierRun] of cases) {
    const github = createGitHubMock({
      issueComments: recoveryEvidence(),
      selfVerifierRun,
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-run-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("verifier clean recovery rejects a self-run bound to an older feature head", async (context) => {
  const github = createGitHubMock({
    issueComments: recoveryEvidence(),
    selfVerifierRun: verifierSelfRun({
      created_at: "2026-08-25T08:10:00Z",
      head_sha: OLD_HEAD,
    }),
  });
  const environment = runtimeEnvironment(context, { suffix: "recovery-run-old-head" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.notEqual(result.report.gateOutcome, "success");
  assert.deepEqual(github.statusWrites, []);
});

test("edited provider cleans stay invalid while edited request lineage is irrelevant", async (context) => {
  const cases = [
    ["prior-clean", [
      ordinaryRequest(),
      cleanIssueComment(HEAD, { updated_at: "2026-08-25T08:01:01Z" }),
      recoveryRequest(),
      recoveryClean(),
    ], false],
    ["new-request", recoveryEvidence({
      request: recoveryRequest({ updated_at: "2026-08-25T08:11:01Z" }),
    }), true],
    ["new-clean", recoveryEvidence({
      clean: recoveryClean({ updated_at: "2026-08-25T08:12:01Z" }),
    }), false],
  ];
  for (const [suffix, issueComments, expectSuccess] of cases) {
    const github = createGitHubMock({
      issueComments,
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-edited-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome === "success", expectSuccess, `${suffix}: ${result.report.reason}`);
    assert.equal(result.exitCode, expectSuccess ? 0 : 1, suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("newer findings and malformed results veto a direct clean but reactions and progress do not", async (context) => {
  const cases = [
    ["finding", {
      issueComments: [...recoveryEvidence(), findingIssueComment(HEAD, {
        id: 501,
        created_at: "2026-08-25T08:13:00Z",
        updated_at: "2026-08-25T08:13:00Z",
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-501`,
      })],
    }, false],
    ["eyes", {
      issueComments: recoveryEvidence(),
      reactionsByCommentId: new Map([["301", [reaction({
        id: 601,
        content: "eyes",
        created_at: "2026-08-25T08:13:00Z",
      })]]]),
    }, true],
    ["ambiguous-provider-comment", {
      issueComments: [...recoveryEvidence(), opaqueProviderIssueComment({
        id: 501,
        created_at: "2026-08-25T08:13:00Z",
        updated_at: "2026-08-25T08:13:00Z",
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-501`,
      })],
    }, true],
    ["malformed-provider-result", {
      issueComments: [...recoveryEvidence(), cleanIssueComment(HEAD, {
        id: 501,
        body: "Codex Review: Didn't find any major issues.",
        created_at: "2026-08-25T08:13:00Z",
        updated_at: "2026-08-25T08:13:00Z",
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-501`,
      })],
    }, false],
  ];
  for (const [suffix, githubOptions, expectSuccess] of cases) {
    const github = createGitHubMock({
      ...githubOptions,
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-later-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome === "success", expectSuccess, `${suffix}: ${result.report.reason}`);
    assert.equal(result.exitCode, expectSuccess ? 0 : 1, suffix);
    if (expectSuccess) {
      assert.equal(github.calls.some(({ path }) => path.includes("/reactions")), false, suffix);
    }
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("post-run clean recovery does not supersede an unresolved finding before the new request", async (context) => {
  const [priorRequest, priorClean, newRequest, newClean] = recoveryEvidence();
  const finding = findingIssueComment(HEAD, {
    id: 251,
    created_at: "2026-08-25T08:05:00Z",
    updated_at: "2026-08-25T08:05:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-251`,
  });
  const github = createGitHubMock({
    issueComments: [priorRequest, priorClean, finding, newRequest, newClean],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, { suffix: "recovery-prior-unresolved-finding" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.equal(result.report.counts.unresolved, 1);
  assert.equal(result.report.counts.resolved, 0);
  assert.deepEqual(github.statusWrites, []);
});

test("missing direct clean remains recoverable on the same PR despite old request gaps", async (context) => {
  const oldRequest = ordinaryRequest({
    id: 511,
    created_at: "2026-08-25T07:50:00Z",
    updated_at: "2026-08-25T07:50:00Z",
  });
  const oldCanonical = workflowRequest({
    id: 512,
    body: canonicalRequestBody(HEAD, { runId: "122" }),
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
  });
  for (const [suffix, freshRequest, expectedInstruction] of [
    ["request", [], /Wait for or obtain a trusted, unedited top-level Codex terminal clean bound uniquely to the exact current PR head/u],
    ["wait", [recoveryRequest()], /Wait for or obtain a trusted, unedited top-level Codex terminal clean bound uniquely to the exact current PR head/u],
  ]) {
    const github = createGitHubMock({
      issueComments: [oldRequest, oldCanonical, ...freshRequest],
      reactionsByCommentId: new Map([[String(oldRequest.id), [reaction({
        content: "eyes",
        created_at: "2026-08-25T07:51:00Z",
      })]]]),
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-guidance-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome, "pending", result.report.reason);
    assert.equal(result.report.requiresReplacementPr, false, result.report.reason);
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, expectedInstruction);
    assert.doesNotMatch(summary, /Open a replacement PR/u);
    assert.deepEqual(github.statusWrites, []);
  }
});

test("head-attested recovery ignores reactions attached to older request boundaries", async (context) => {
  for (const [suffix, eyesAt, expectedOutcome] of [
    ["before-historical-clean", "2026-08-25T08:00:30Z", "success"],
    ["at-historical-clean", "2026-08-25T08:01:00Z", "success"],
    ["after-historical-clean", "2026-08-25T08:05:00Z", "success"],
  ]) {
    const github = createGitHubMock({
      issueComments: recoveryEvidence(),
      reactionsByCommentId: new Map([["101", [reaction({
        id: 601,
        content: "eyes",
        created_at: eyesAt,
      })]]]),
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-old-eyes-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, expectedOutcome, `${suffix}: ${result.report.reason}`);
    assert.equal(result.exitCode, expectedOutcome === "success" ? 0 : 1, suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("direct current-head clean ignores older and later request lineage", async (context) => {
  const thirdRequest = ordinaryRequest({
    id: 501,
    created_at: "2026-08-25T08:13:00Z",
    updated_at: "2026-08-25T08:13:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-501`,
  });
  const olderCanonicalAndOrdinaryRequests = createGitHubMock({
    issueComments: [
      workflowRequest({
        id: 501,
        body: canonicalRequestBody(HEAD, { runId: "122" }),
        created_at: "2026-08-25T07:40:00Z",
        updated_at: "2026-08-25T07:40:00Z",
      }),
      ordinaryRequest({
        id: 502,
        created_at: "2026-08-25T08:10:30Z",
        updated_at: "2026-08-25T08:10:30Z",
      }),
      recoveryRequest(),
      recoveryClean(),
    ],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const olderLineageEnvironment = runtimeEnvironment(context, {
    suffix: "recovery-lineage-older-canonical-and-ordinary",
  });
  const { result: olderLineage } = await runGate(
    olderLineageEnvironment,
    olderCanonicalAndOrdinaryRequests,
  );
  assert.equal(olderLineage.exitCode, 0, olderLineage.report.reason);
  assert.equal(olderLineage.report.gateOutcome, "success");
  assert.equal(olderLineage.report.requiresReplacementPr, false);

  const cases = [
    ["third-request", { issueComments: [...recoveryEvidence(), thirdRequest] }],
  ];
  for (const [suffix, githubOptions] of cases) {
    const github = createGitHubMock({
      ...githubOptions,
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, { suffix: `recovery-lineage-${suffix}` });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.equal(github.calls.some(({ path }) => path.includes("/reactions")), false, suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }

  for (const [suffix, request, epoch] of [
    ["ordinary", recoveryRequest(), baseRefChangedEvent()],
    ["current-user-marker", recoveryRequest({
      body: canonicalRequestBody(HEAD),
    }), baseRefChangedEvent()],
    ["stale-user-marker", recoveryRequest({
      body: canonicalRequestBody(OLD_HEAD, {
        baseSha: OLD_HEAD,
        baseRef: "release",
        baseRepositoryId: "999",
        runId: "999",
      }),
    }), baseRefChangedEvent()],
    ["force-pushed-base", recoveryRequest(), baseRefForcePushedEvent()],
  ]) {
    const github = createGitHubMock({
      baseEpoch: { ...epoch, createdAt: "2026-08-25T08:10:00Z" },
      issueComments: recoveryEvidence({ request }),
      selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `recovery-lineage-base-epoch-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.deepEqual(github.statusWrites, []);
  }

  for (const [suffix, epochAt, runAt, expectSuccess] of [
    ["clean-before-base-epoch", "2026-08-25T08:13:00Z", "2026-08-25T08:10:00Z", false],
    ["clean-at-base-epoch", "2026-08-25T08:12:00Z", "2026-08-25T08:10:00Z", false],
    ["clean-after-base-before-verifier", "2026-08-25T08:11:00Z", "2026-08-25T08:13:00Z", true],
  ]) {
    const github = createGitHubMock({
      baseEpoch: baseRefChangedEvent({ createdAt: epochAt }),
      issueComments: recoveryEvidence(),
      selfVerifierRun: verifierSelfRun({ created_at: runAt }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `recovery-lineage-request-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome === "success", expectSuccess, suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
});

test("additional pre-run clean carriers do not invalidate the current-head witness", async (context) => {
  const github = createGitHubMock({
    issueComments: [
      ordinaryRequest(),
      cleanIssueComment(HEAD),
      cleanIssueComment(HEAD, {
        id: 202,
        created_at: "2026-08-25T08:02:00Z",
        updated_at: "2026-08-25T08:02:00Z",
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
      }),
      recoveryRequest(),
      recoveryClean(),
    ],
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:10:00Z" }),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "recovery-additional-pre-run-clean",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
});

test("official current-head clean does not require default-any request reactions", async (context) => {
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  for (const [suffix, body] of [
    ["ordinary-terminal-no-eol", "@codex review"],
    ["ordinary-terminal-lf", "@codex review\n"],
    ["ordinary-terminal-crlf", "@codex review\r\n"],
  ]) {
    const ordinary = ordinaryRequest({ body });
    const terminalGitHub = createGitHubMock({ issueComments: [ordinary, terminal] });
    const terminalEnvironment = runtimeEnvironment(context, { suffix });
    const { result: terminalResult } = await runGate(terminalEnvironment, terminalGitHub);
    assert.equal(terminalResult.exitCode, 0, suffix);
    assert.equal(terminalResult.report.gateOutcome, "success", suffix);
    assert.equal(terminalResult.report.recoveryCode, "none", suffix);
    assert.equal(
      terminalGitHub.calls.some((call) => call.path.endsWith(`/commits/${HEAD}`)),
      false,
      suffix,
    );
    assert.equal(
      hasRequestReactionGraphQlCall(terminalGitHub, ordinary.id),
      false,
      suffix,
    );
  }

  const shortReceiptRequest = ordinaryRequest({ id: 102, user: READER });
  const shortReceipt = cleanIssueComment(HEAD.slice(0, 10), {
    id: 202,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const shortReceiptGitHub = createGitHubMock({
    issueComments: [shortReceiptRequest, shortReceipt],
  });
  const shortReceiptEnvironment = runtimeEnvironment(context, {
    suffix: "ordinary-terminal-short-sha-receipt",
  });
  const { result: shortReceiptResult } = await runGate(
    shortReceiptEnvironment,
    shortReceiptGitHub,
  );
  assert.equal(shortReceiptResult.exitCode, 0);
  assert.equal(shortReceiptResult.report.gateOutcome, "success");
  assert.equal(shortReceiptResult.report.recoveryCode, "none");
  assert.equal(
    shortReceiptGitHub.calls.some((call) =>
      call.path.endsWith(`/commits/${HEAD.slice(0, 10)}`)
    ),
    true,
  );

  const ordinary = ordinaryRequest();

  const acknowledgedGitHub = createGitHubMock({
    issueComments: [ordinary, terminal],
    reactionsByCommentId: new Map([[String(ordinary.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
  });
  const acknowledgedEnvironment = runtimeEnvironment(context, {
    suffix: "ordinary-official-acknowledgement",
  });
  const { result: acknowledgedResult } = await runGate(
    acknowledgedEnvironment,
    acknowledgedGitHub,
  );
  assert.equal(acknowledgedResult.report.gateOutcome, "success");

  const plusOneAcknowledgedGitHub = createGitHubMock({
    issueComments: [ordinary, terminal],
    reactionsByCommentId: new Map([[String(ordinary.id), [reaction({
      content: "+1",
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
  });
  const plusOneAcknowledgedEnvironment = runtimeEnvironment(context, {
    suffix: "ordinary-official-plus-one-acknowledgement",
  });
  const { result: plusOneAcknowledgedResult } = await runGate(
    plusOneAcknowledgedEnvironment,
    plusOneAcknowledgedGitHub,
  );
  assert.equal(plusOneAcknowledgedResult.report.gateOutcome, "success");

  for (const [suffix, createdAt] of [
    ["ordinary-active-same-time", "2026-08-25T08:02:00Z"],
    ["ordinary-active-later", "2026-08-25T08:03:00Z"],
  ]) {
    const activeGitHub = createGitHubMock({
      issueComments: [ordinary, terminal],
      reactionsByCommentId: new Map([[String(ordinary.id), [reaction({
        content: "eyes",
        created_at: createdAt,
      })]]]),
    });
    const activeEnvironment = runtimeEnvironment(context, { suffix });
    const { result: activeResult } = await runGate(activeEnvironment, activeGitHub);
    assert.equal(activeResult.report.gateOutcome, "success", suffix);
    assert.equal(activeResult.report.recoveryCode, "none", suffix);
    assert.equal(hasRequestReactionGraphQlCall(activeGitHub, ordinary.id), false, suffix);
  }

  const untrustedEyesGitHub = createGitHubMock({
    issueComments: [ordinary, terminal],
    reactionsByCommentId: new Map([[String(ordinary.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
      user: HUMAN,
    })]]]),
  });
  const untrustedEyesEnvironment = runtimeEnvironment(context, {
    suffix: "ordinary-untrusted-eyes",
  });
  const { result: untrustedEyesResult } = await runGate(
    untrustedEyesEnvironment,
    untrustedEyesGitHub,
  );
  assert.equal(untrustedEyesResult.exitCode, 0);
  assert.equal(untrustedEyesResult.report.gateOutcome, "success");
  assert.equal(untrustedEyesResult.report.recoveryCode, "none");

  const reactionGitHub = createGitHubMock({
    issueComments: [ordinary],
    reactionsByCommentId: new Map([[String(ordinary.id), [reaction()]]]),
  });
  const reactionEnvironment = runtimeEnvironment(context, { suffix: "ordinary-reaction" });
  const { result: reactionResult } = await runGate(reactionEnvironment, reactionGitHub);
  assert.equal(reactionResult.report.gateOutcome, "pending");
  assert.equal(
    hasRequestReactionGraphQlCall(reactionGitHub, ordinary.id),
    true,
  );
});

test("an exact-head clean binds the latest request despite older default-any requests", async (context) => {
  const first = ordinaryRequest({ id: 101, user: READER });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({ issueComments: [first, second, terminal] });
  const environment = runtimeEnvironment(context, {
    suffix: "multiple-default-any-terminal-receipt",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a same-author pair of plain default-any requests can recover through one exact-head clean", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD.slice(0, 10), {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({ issueComments: [first, second, terminal] });
  const environment = runtimeEnvironment(context, {
    suffix: "same-author-default-any-duplicate-cohort",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(
    github.calls.some((call) => call.path.endsWith(`/commits/${HEAD.slice(0, 10)}`)),
    true,
  );
});

test("pre-request Codex progress does not veto a later exact-head clean", async (context) => {
  const priorProgress = {
    id: 200,
    body: "Codex Review still in progress.",
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-200`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
  };
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [priorProgress, first, second, terminal],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-prior-unbound-progress",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("opaque pre-request Codex activity does not veto a later exact-head clean", async (context) => {
  const priorOpaqueActivity = opaqueProviderIssueComment({
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
  });
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [priorOpaqueActivity, first, second, terminal],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-prior-opaque-provider-activity",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("opaque activity and later requests do not expire a direct exact-head clean", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const closure = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const successor = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "103" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const cases = [
    [
      "first-second",
      [
        first,
        opaqueProviderIssueComment({
          id: 202,
          created_at: "2026-08-25T08:00:30Z",
          updated_at: "2026-08-25T08:00:30Z",
          html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
        }),
        second,
        closure,
      ],
      new Map(),
      true,
    ],
    [
      "second-closure",
      [
        first,
        second,
        opaqueProviderIssueComment({
          id: 202,
          created_at: "2026-08-25T08:01:30Z",
          updated_at: "2026-08-25T08:01:30Z",
          html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
        }),
        closure,
      ],
      new Map(),
      true,
    ],
    [
      "closure-successor",
      [
        first,
        second,
        closure,
        opaqueProviderIssueComment({
          id: 202,
          created_at: "2026-08-25T08:02:30Z",
          updated_at: "2026-08-25T08:02:30Z",
          html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
        }),
        successor,
      ],
      new Map([[String(successor.id), [reaction({
        id: 650,
        created_at: "2026-08-25T08:03:30Z",
      })]]]),
      true,
    ],
  ];

  for (const [suffix, comments, reactionsByCommentId, expectedSuccess] of cases) {
    const github = createGitHubMock({
      issueComments: comments,
      reactionsByCommentId,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `duplicate-cohort-opaque-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome === "success", expectedSuccess, suffix);
    assert.equal(result.exitCode, expectedSuccess ? 0 : 1, suffix);
    if (expectedSuccess) {
      assert.equal(result.report.recoveryCode, "none", suffix);
      assert.equal(result.report.requiresReplacementPr, false, suffix);
      assert.equal(
        github.calls.some(({ path, body }) =>
          path.includes("/reactions") ||
          String(body?.query || "").includes("CodexReviewGateReaction")
        ),
        false,
        `${suffix}: direct clean does not acquire request reactions`,
      );
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    } else {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    }
  }
});

test("a non-official opaque comment before a duplicate cohort does not veto its clean receipt", async (context) => {
  const priorNonProviderComment = opaqueProviderIssueComment({
    user: HUMAN,
    performed_via_github_app: null,
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
  });
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [priorNonProviderComment, first, second, terminal],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-prior-non-provider-activity",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
});

test("a safely bound historical terminal clean before a duplicate cohort does not veto its clean receipt", async (context) => {
  const historicalClean = cleanIssueComment("c".repeat(40), {
    id: 200,
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
  });
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [historicalClean, first, second, terminal],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-prior-historical-clean",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
});

test("an edited full-bound historical clean before a duplicate cohort vetoes its clean receipt", async (context) => {
  const editedHistoricalClean = cleanIssueComment("c".repeat(40), {
    id: 200,
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:30Z",
  });
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [editedHistoricalClean, first, second, terminal],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-prior-edited-historical-clean",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a malformed top-level Codex progress before a duplicate cohort vetoes its clean receipt", async (context) => {
  const malformedPriorProgress = {
    id: 200,
    body: "Codex Review still in progress.\nstatus=queued",
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-200`,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
  };
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [malformedPriorProgress, first, second, terminal],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-prior-malformed-progress",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a direct current-head clean remains valid across duplicate request cohorts", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const firstClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const canonical = workflowRequest({
    id: 103,
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const lateClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 202,
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const github = createGitHubMock({
    issueComments: [first, second, firstClean, canonical, lateClean],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-before-canonical-generation",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);

  const directGitHub = createGitHubMock({
    issueComments: [first, second, firstClean, canonical, lateClean],
    reactionsByCommentId: new Map([[String(canonical.id), [reaction({
      id: 650,
      created_at: "2026-08-25T08:04:30Z",
    })]]]),
  });
  const directEnvironment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-canonical-direct-clean",
  });
  const { result: direct } = await runGate(directEnvironment, directGitHub);
  assert.equal(direct.exitCode, 0);
  assert.equal(direct.report.gateOutcome, "success");
  assert.equal(direct.report.recoveryCode, "none");

  const priorFinding = findingReview(HEAD, {
    id: 401,
    submitted_at: "2026-08-25T07:59:00Z",
  });
  const findingGitHub = createGitHubMock({
    issueComments: [first, second, firstClean, canonical, lateClean],
    reviews: [priorFinding],
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-late-clean-cannot-supersede-finding",
  });
  const { result: finding } = await runGate(findingEnvironment, findingGitHub);
  assert.equal(finding.exitCode, 1);
  assert.equal(finding.report.gateOutcome, "failure");
  assert.equal(finding.report.counts.unresolved, 1);
  assert.equal(finding.report.counts.resolved, 0);
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const incompleteGitHub = createGitHubMock({
    issueComments: [first, second, firstClean, canonical],
  });
  const incompleteEnvironment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-canonical-awaits-terminal",
  });
  const { result: incomplete } = await runGate(incompleteEnvironment, incompleteGitHub);
  assert.equal(incomplete.report.gateOutcome, "success", incomplete.report.reason);
  assert.equal(incomplete.report.recoveryCode, "none");
  assert.equal(hasRequestReactionGraphQlCall(incompleteGitHub, canonical.id), false);
});

test("later provider activity does not revoke an already attested direct clean", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const closure = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const canonical = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "103" }),
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const cases = [
    [
      "competing-clean",
      cleanIssueComment(HEAD, {
        id: 202,
        created_at: "2026-08-25T08:03:00Z",
        updated_at: "2026-08-25T08:03:00Z",
      }),
    ],
    [
      "competing-progress",
      progressIssueComment({
        id: 203,
        created_at: "2026-08-25T08:03:00Z",
        updated_at: "2026-08-25T08:03:00Z",
      }),
    ],
  ];

  for (const [suffix, competingArtifact] of cases) {
    const github = createGitHubMock({
      issueComments: [first, second, closure, competingArtifact, canonical],
      reactionsByCommentId: new Map([[String(canonical.id), [reaction({
        id: 650,
        created_at: "2026-08-25T08:04:30Z",
      })]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `duplicate-cohort-successor-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.equal(hasRequestReactionGraphQlCall(github, canonical.id), false, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("duplicate-cohort recovery globally rejects a provider error outside its artifact window", async (context) => {
  const invalidProviderBeforePair = cleanIssueComment(HEAD, {
    id: 200,
    performed_via_github_app: { slug: "wrong-provider" },
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T07:59:00Z",
  });
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const closure = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const canonical = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "103" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const github = createGitHubMock({
    issueComments: [invalidProviderBeforePair, first, second, closure, canonical],
    reactionsByCommentId: new Map([[String(canonical.id), [reaction({
      id: 651,
      created_at: "2026-08-25T08:03:30Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-provider-error-outside-window",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.equal(result.report.requiresReplacementPr, true);
  assert.equal(result.report.counts.indeterminate > 0, true);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("duplicate-cohort closure rejects provider errors, invalid provenance, and findings in its window", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const closure = cleanIssueComment(HEAD.slice(0, 10), {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const invalidProvider = cleanIssueComment(HEAD, {
    id: 202,
    performed_via_github_app: { slug: "wrong-provider" },
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const invalidReaction = reaction({
    id: "not-a-positive-id",
    content: "eyes",
    created_at: "2026-08-25T08:01:30Z",
  });
  const errorCases = [
    [
      "provider-reaction-error",
      createGitHubMock({
        issueComments: [first, second, cleanIssueComment(OLD_HEAD, {
          id: closure.id,
          created_at: closure.created_at,
          updated_at: closure.updated_at,
        })],
        reactionsByCommentId: new Map([[String(first.id), [invalidReaction]]]),
      }),
      { executionHealth: "unhealthy", recoveryCode: "wait_then_reconcile" },
    ],
    [
      "invalid-provider-provenance",
      createGitHubMock({ issueComments: [first, second, invalidProvider, closure] }),
      { executionHealth: "healthy", indeterminate: true },
    ],
  ];
  for (const [suffix, github, expected] of errorCases) {
    const environment = runtimeEnvironment(context, {
      suffix: `duplicate-cohort-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, expected.executionHealth, suffix);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    if (expected.recoveryCode) {
      assert.equal(result.report.recoveryCode, expected.recoveryCode, suffix);
    }
    if (expected.indeterminate) {
      assert.equal(result.report.counts.indeterminate > 0, true, suffix);
    }
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }

  const findingGitHub = createGitHubMock({
    issueComments: [first, second, findingIssueComment(HEAD, {
      id: 203,
      created_at: "2026-08-25T08:01:30Z",
      updated_at: "2026-08-25T08:01:30Z",
    }), closure],
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-window-finding",
  });
  const { result: finding } = await runGate(findingEnvironment, findingGitHub);
  assert.equal(finding.exitCode, 1);
  assert.equal(finding.report.gateOutcome, "failure");
  assert.equal(finding.report.counts.unresolved, 1);
  assert.equal(finding.report.counts.resolved, 0);
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("a direct current-head clean is independent of ambiguous request lineage", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const closure = cleanIssueComment(HEAD.slice(0, 10), {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const lateClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 202,
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const successorAt = (id, createdAt, overrides = {}) => workflowRequest({
    id,
    body: canonicalRequestBody(HEAD, { runId: String(id) }),
    created_at: createdAt,
    updated_at: createdAt,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${id}`,
    ...overrides,
  });
  const cases = [
    [
      "same-time-pair",
      [ordinaryRequest({
        id: 102,
        user: HUMAN,
        created_at: first.created_at,
        updated_at: first.updated_at,
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
      })],
      [],
      true,
    ],
    ["same-time-successor", [second], [successorAt(103, closure.created_at)], true],
    [
      "wrong-base-successor",
      [second],
      [successorAt(104, "2026-08-25T08:03:00Z", {
        body: canonicalRequestBody(HEAD, { baseSha: OLD_HEAD, runId: "104" }),
      })],
      true,
    ],
    [
      "noncanonical-successor",
      [second],
      [ordinaryRequest({
        id: 105,
        user: HUMAN,
        created_at: "2026-08-25T08:03:00Z",
        updated_at: "2026-08-25T08:03:00Z",
        html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-105`,
      })],
      true,
    ],
    [
      "edited-successor",
      [second],
      [successorAt(106, "2026-08-25T08:03:00Z", {
        updated_at: "2026-08-25T08:03:30Z",
        last_edited_at: "2026-08-25T08:03:30Z",
      })],
      true,
    ],
    [
      "multiple-successors",
      [second],
      [
        successorAt(107, "2026-08-25T08:03:00Z"),
        successorAt(108, "2026-08-25T08:03:30Z"),
      ],
      true,
    ],
  ];
  for (const [suffix, pair, successors, expectedSuccess] of cases) {
    const github = createGitHubMock({
      issueComments: [first, ...pair, closure, ...successors, lateClean],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `duplicate-cohort-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome === "success", expectedSuccess, suffix);
    assert.equal(result.exitCode, expectedSuccess ? 0 : 1, suffix);
    if (expectedSuccess) {
      assert.equal(result.report.executionHealth, "healthy", suffix);
      assert.equal(result.report.recoveryCode, "none", suffix);
      assert.equal(result.report.requiresReplacementPr, false, suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    } else {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    }
  }
});

test("reverse opening and closing duplicate-cohort snapshots stay fail-closed and stable", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const closure = cleanIssueComment(HEAD.slice(0, 10), {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const successor = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "103" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const lateClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 202,
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const forward = [first, second, closure, successor, lateClean];
  const reverse = [...forward].reverse();
  const outcomes = [];
  for (const [suffix, snapshots] of [
    ["forward-reverse", [forward, reverse]],
    ["reverse-forward", [reverse, forward]],
  ]) {
    const github = createGitHubMock({ issueCommentSnapshots: snapshots });
    const environment = runtimeEnvironment(context, {
      suffix: `duplicate-cohort-${suffix}`,
    });
    const { result } = await runGate(environment, github, { stabilityWindowMs: 1_000 });
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    outcomes.push(structuredClone(result.report));
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
});

test("the latest request and exact clean govern older duplicate-cohort activity", async (context) => {
  const first = ordinaryRequest({ id: 101, user: HUMAN });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
  });
  const third = ordinaryRequest({
    id: 103,
    user: HUMAN,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const progress = progressIssueComment({
    id: 204,
    created_at: "2026-08-25T08:02:30Z",
    updated_at: "2026-08-25T08:02:30Z",
  });
  const editedOverlap = cleanIssueComment(HEAD, {
    id: 205,
    created_at: "2026-08-25T07:59:00Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const cases = [
    ["third-plain-request", [first, second, third, terminal], new Map(), true],
    ["intervening-provider-activity", [first, second, progress, terminal], new Map(), true],
    ["overlapping-edited-provider-activity", [editedOverlap, first, second, terminal], new Map(), false],
    ["direct-official-reaction", [first, second, terminal], new Map([[String(first.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:01:30Z",
    })]]]), true],
    ["same-time-official-reaction", [first, second, terminal], new Map([[String(first.id), [reaction({
      content: "eyes",
      created_at: first.created_at,
    })]]]), true],
  ];
  for (const [suffix, issueComments, reactionsByCommentId, expectedSuccess] of cases) {
    const github = createGitHubMock({ issueComments, reactionsByCommentId });
    const environment = runtimeEnvironment(context, {
      suffix: `duplicate-cohort-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome === "success", expectedSuccess, suffix);
    assert.equal(result.exitCode, expectedSuccess ? 0 : 1, suffix);
    if (expectedSuccess) {
      assert.equal(result.report.recoveryCode, "none", suffix);
      assert.equal(result.report.requiresReplacementPr, false, suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    } else {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    }
  }

  const canonicalBeforeClosure = workflowRequest({
    id: 104,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-104`,
  });
  const canonicalGitHub = createGitHubMock({
    issueComments: [first, second, canonicalBeforeClosure, terminal],
  });
  const canonicalEnvironment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-canonical-before-closure",
  });
  const { result: canonicalResult } = await runGate(canonicalEnvironment, canonicalGitHub);
  assert.equal(canonicalResult.exitCode, 0, canonicalResult.report.reason);
  assert.equal(canonicalResult.report.gateOutcome, "success");
  assert.equal(canonicalResult.report.recoveryCode, "none");
  assert.equal(canonicalResult.report.requiresReplacementPr, false);

  const baseEpochGitHub = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:59:00Z" }),
    issueComments: [first, second, terminal],
  });
  const baseEpochEnvironment = runtimeEnvironment(context, {
    suffix: "duplicate-cohort-base-epoch",
  });
  const { result: baseEpochResult } = await runGate(baseEpochEnvironment, baseEpochGitHub);
  assert.equal(baseEpochResult.report.gateOutcome, "success", baseEpochResult.report.reason);
  assert.equal(baseEpochResult.report.recoveryCode, "none");
  assert.equal(baseEpochResult.report.requiresReplacementPr, false);
});

test("a previous-head request does not make a current default-any terminal receipt ambiguous", async (context) => {
  const current = ordinaryRequest({ user: READER });
  const previousHead = workflowRequest({
    id: 102,
    body: canonicalRequestBody(OLD_HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({ issueComments: [current, previousHead, terminal] });
  const environment = runtimeEnvironment(context, {
    suffix: "old-head-does-not-ambiguate-default-any-terminal-receipt",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
});

test("a base epoch wrong-head clean receipt does not recover a default-any request", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:59:00Z" }),
    issueComments: [request, cleanIssueComment(OLD_HEAD, {
      created_at: terminal.created_at,
      updated_at: terminal.updated_at,
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "default-any-terminal-receipt-base-epoch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a generic pull-request review clean cannot promote a default-any request", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const review = approvedReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [request],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "default-any-review-clean-is-not-receipt",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a closed Codex inline-parent review can promote one default-any request with clear threads", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const review = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [request],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "default-any-inline-parent-terminal-receipt",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.deepEqual(
    [
      result.report.reviewThreads.status,
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
  const threadInventoryQuery = github.calls.find(({ path, body }) =>
    path === "/graphql" && /reviewThreads/iu.test(String(body?.query || ""))
  );
  assert.equal(threadInventoryQuery, undefined, "the Action must not query inline conversations");
});

test("receipt envelope: historical wrapped and unwrapped inline parents allow a current-head clean", async (context) => {
  const oldReview = inlineParentReview(OLD_HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const cases = [
    ["unwrapped", oldReview],
    ["wrapped", receiptWrappedInlineParentReview(OLD_HEAD, {
      submitted_at: "2026-08-25T08:02:00Z",
    })],
  ];

  for (const [suffix, review] of cases) {
    const github = createGitHubMock({
      issueComments: [
        workflowRequest({
          created_at: "2026-08-25T08:00:00Z",
          updated_at: "2026-08-25T08:00:00Z",
        }),
        cleanIssueComment(HEAD, {
          created_at: "2026-08-25T08:10:00Z",
          updated_at: "2026-08-25T08:10:00Z",
        }),
      ],
      reviews: [review],
      reviewThreads: [reviewThread({
        id: `PRRT_historical_${suffix}`,
        isResolved: true,
        isOutdated: true,
      })],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `receipt-envelope-historical-${suffix}-resolved-thread`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", result.report.reason);
    assert.equal(result.report.counts.indeterminate, 0, suffix);
    assert.deepEqual(
      [
        result.report.reviewThreads.status,
        result.report.reviewThreads.unresolved,
        result.report.reviewThreads.resolved,
        result.report.reviewThreads.total,
      ],
      ["not_read", "unknown", "unknown", "unknown"],
    );
  }
});

test("historical native-parent closed grammar preserves native SHA while threads remain not read", async (context) => {
  const review = historicalNativeParentReviewWithoutBodySha(OLD_HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const receiptCases = [
    ["missing-native-sha", { ...review, commit_id: "" }],
    ["short-native-sha", { ...review, commit_id: OLD_HEAD.slice(0, 10) }],
    ["missing-envelope", {
      ...review,
      body: review.body.replace(`${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n\n`, ""),
    }, true],
    ["extra-finding-payload", {
      ...review,
      body: `${review.body}\n\n- [P1] This is an unclosed finding payload.`,
    }],
    ["duplicate-envelope", {
      ...review,
      body: `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${review.body}`,
    }, true],
  ];
  const unwrappedWithoutBodySha = receiptCases.find(([suffix]) =>
    suffix === "missing-envelope"
  )[1];
  assert.equal(unwrappedWithoutBodySha.state, "COMMENTED");
  assert.equal(unwrappedWithoutBodySha.commit_id, OLD_HEAD);
  assert.doesNotMatch(unwrappedWithoutBodySha.body, /codex-review-receipt/u);
  assert.doesNotMatch(unwrappedWithoutBodySha.body, /Reviewed commit/u);
  const cases = [
    ["resolved", [reviewThread({
      id: "PRRT_native_parent_resolved",
      isResolved: true,
      isOutdated: true,
    })]],
    ["unresolved", [reviewThread({
      id: "PRRT_native_parent_unresolved",
      isResolved: false,
      isOutdated: true,
    })]],
  ];

  for (const [suffix, reviewThreads] of cases) {
    const github = createGitHubMock({
      issueComments: [
        workflowRequest({
          created_at: "2026-08-25T08:00:00Z",
          updated_at: "2026-08-25T08:00:00Z",
        }),
        cleanIssueComment(HEAD, {
          created_at: "2026-08-25T08:10:00Z",
          updated_at: "2026-08-25T08:10:00Z",
        }),
      ],
      reviews: [review],
      reviewThreads,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `historical-native-parent-no-body-sha-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.counts.indeterminate, 0, suffix);
    if (suffix === "resolved") {
      assert.equal(result.exitCode, 0, result.report.reason);
      assert.equal(result.report.gateOutcome, "success");
    } else {
      assert.equal(result.exitCode, 0, result.report.reason);
      assert.equal(result.report.gateOutcome, "success", result.report.reason);
    }
    assert.equal(result.report.reviewThreads.status, "not_read", suffix);
    assert.equal(result.report.reviewThreads.unresolved, "unknown", suffix);
    assert.equal(github.calls.some(({ body }) =>
      body?.query?.includes("CodexReviewGateReviewThreads")
    ), false, suffix);
  }

  for (const [suffix, candidateReview, compatible = false] of receiptCases) {
    const github = createGitHubMock({
      issueComments: [
        workflowRequest({
          created_at: "2026-08-25T08:00:00Z",
          updated_at: "2026-08-25T08:00:00Z",
        }),
        cleanIssueComment(HEAD, {
          created_at: "2026-08-25T08:10:00Z",
          updated_at: "2026-08-25T08:10:00Z",
        }),
      ],
      reviews: [candidateReview],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `historical-native-parent-compatibility-no-body-sha-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    if (compatible) {
      assert.equal(result.report.gateOutcome, "success", suffix);
      assert.equal(result.report.counts.indeterminate, 0, suffix);
    } else {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    }
  }
});

test("receipt envelope: historical wrapped inline parent leaves threads outside Action scope", async (context) => {
  const review = receiptWrappedInlineParentReview(OLD_HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [
      workflowRequest({
        created_at: "2026-08-25T08:00:00Z",
        updated_at: "2026-08-25T08:00:00Z",
      }),
      cleanIssueComment(HEAD, {
        created_at: "2026-08-25T08:10:00Z",
        updated_at: "2026-08-25T08:10:00Z",
      }),
    ],
    reviews: [review],
    reviewThreads: [reviewThread({
      id: "PRRT_historical_unresolved",
      isResolved: false,
      isOutdated: true,
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "receipt-envelope-historical-unresolved-thread",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.counts.indeterminate, 0);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.equal(result.report.reviewThreads.unresolved, "unknown");
  assert.equal(github.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("receipt envelope: current inline-parent provider identity and eligibility remain required", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const valid = receiptWrappedInlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const acceptedGitHub = createGitHubMock({
    issueComments: [request],
    reviews: [valid],
  });
  const acceptedEnvironment = runtimeEnvironment(context, {
    suffix: "receipt-envelope-current-inline-parent-valid",
  });
  const { result: accepted } = await runGate(acceptedEnvironment, acceptedGitHub);

  assert.equal(accepted.report.gateOutcome, "success", accepted.report.reason);
  assert.equal(accepted.report.recoveryCode, "none");

  const cases = [
    ["wrong-author", { ...valid, user: { login: "lookalike-reviewer[bot]", type: "Bot" } }],
    ["wrong-app", {
      ...valid,
      app: { slug: "other-reviewer" },
      performed_via_github_app: { slug: "other-reviewer" },
    }],
    ["non-commented", { ...valid, state: "APPROVED" }],
  ];
  for (const [suffix, review] of cases) {
    const github = createGitHubMock({
      issueComments: [ordinaryRequest({ user: READER })],
      reviews: [review],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `receipt-envelope-current-inline-parent-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("boundary comments permit arbitrary names and separators but retain incomplete and visible-payload blockers", async (context) => {
  const valid = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const cases = [
    ["no-blank-separator", `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n${valid.body}`, true],
    ["arbitrary-version", `<!-- codex-review-receipt:v2 -->\n\n${valid.body}`, true],
    ["duplicate-marker", `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${valid.body}`, true],
    ["incomplete-marker", `<!-- codex-review-receipt:v2\n\n${valid.body}`, false],
    ["visible-finding", `<!-- header -->\n${valid.body}\n\n- [P1] Visible finding payload.\n<!-- footer -->`, false],
  ];

  for (const [suffix, body, compatible] of cases) {
    const review = { ...valid, body };
    const github = createGitHubMock({
      issueComments: [ordinaryRequest({ user: READER })],
      reviews: [review],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `receipt-envelope-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    if (compatible) {
      assert.equal(result.report.gateOutcome, "success", suffix);
      assert.equal(result.report.counts.indeterminate, 0, suffix);
    } else {
      assert.notEqual(result.report.gateOutcome, "success", suffix);
      assert.ok(result.report.counts.indeterminate >= 1, suffix);
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    }
  }
});

test("receipt envelope: inline-parent reviewed SHA must match the native commit", async (context) => {
  const standard = receiptWrappedInlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const review = {
    ...standard,
    body: standard.body.replace(HEAD.slice(0, 10), OLD_HEAD.slice(0, 10)),
  };
  const github = createGitHubMock({
    issueComments: [ordinaryRequest({ user: READER })],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "receipt-envelope-inline-parent-reviewed-sha-mismatch",
  });
  const { result } = await runGate(environment, github);

  assert.notEqual(result.report.gateOutcome, "success");
  assert.ok(result.report.counts.indeterminate >= 1);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an inline-parent receipt fails closed when an eligibility predicate is not met", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const valid = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const cases = [
    ["non-official-bot", { ...valid, user: { login: "other-reviewer[bot]", type: "Bot" } }],
    ["wrong-app", {
      ...valid,
      app: { slug: "other-reviewer" },
      performed_via_github_app: { slug: "other-reviewer" },
    }],
    ["non-commented", { ...valid, state: "APPROVED" }],
    ["same-request-revision", {
      ...valid,
      submitted_at: "2026-08-25T08:00:00Z",
    }],
    ["pre-request-revision", {
      ...valid,
      submitted_at: "2026-08-25T07:59:59Z",
    }],
    ["old-native-head", inlineParentReview(OLD_HEAD, {
      submitted_at: "2026-08-25T08:02:00Z",
    })],
    ["reviewed-native-head-mismatch", {
      ...valid,
      commit_id: OLD_HEAD,
    }],
    ["non-closed-grammar", {
      ...valid,
      body: `${valid.body}\nUnexpected terminal content`,
    }],
  ];

  for (const [suffix, review] of cases) {
    const github = createGitHubMock({
      issueComments: [request],
      reviews: [review],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `default-any-inline-parent-receipt-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("a seven-character inline-parent reviewed commit remains bound by its native full head", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const standard = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const review = {
    ...standard,
    body: standard.body.replace(HEAD.slice(0, 10), HEAD.slice(0, 7)),
  };
  const github = createGitHubMock({
    issueComments: [request],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "default-any-inline-parent-seven-character-reviewed-commit",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
});

test("a closed Codex inline-parent review cannot uniquely satisfy multiple default-any requests", async (context) => {
  const first = ordinaryRequest({ id: 101, user: READER });
  const second = ordinaryRequest({
    id: 102,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const review = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [first, second],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "multiple-default-any-inline-parent-terminal-receipt",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a closed inline-parent review cannot cross a later canonical physical boundary", async (context) => {
  const first = ordinaryRequest({ id: 101, user: READER });
  const laterCanonical = workflowRequest({
    id: 102,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const review = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [first, laterCanonical],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "inline-parent-later-canonical-physical-boundary",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a closed Codex inline-parent review cannot promote default-any after a base epoch", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const review = inlineParentReview(HEAD, {
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    baseEpoch: baseRefChangedEvent({ createdAt: "2026-08-25T07:59:00Z" }),
    issueComments: [request],
    reviews: [review],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "default-any-inline-parent-terminal-receipt-base-epoch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.match(result.nextAction, /trusted, unedited top-level Codex terminal clean.*exact current PR head.*strictly newer than that retarget/u);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a terminal finding still blocks a default-any request", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const finding = findingIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({ issueComments: [request, finding] });
  const environment = runtimeEnvironment(context, {
    suffix: "default-any-terminal-finding",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.equal(result.report.counts.unresolved, 1);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a fresh physical request can replace older generation history with an exact-head clean", async (context) => {
  const generation = workflowRequest({
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
  });
  const unacknowledged = ordinaryRequest({
    id: 102,
    user: READER,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const clean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [generation, unacknowledged, clean],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "unacknowledged-default-any-cannot-preempt",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.requiresReplacementPr, false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(
    github.calls.some((call) => /\/collaborators\/[^/]+\/permission$/u.test(call.path)),
    false,
  );
});
