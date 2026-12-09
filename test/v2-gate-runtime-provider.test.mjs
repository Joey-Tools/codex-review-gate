import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  V2_STICKY_MARKER,
} from "../packages/action/src/v2/gate-runtime.mjs";
import {
  ACTIONS_BOT,
  BASE,
  CODEX_APP,
  CODEX_BOT,
  CODEX_BOT_DATABASE_ID,
  CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER,
  HEAD,
  HUMAN,
  NEXT_HEAD,
  OLD_HEAD,
  PR,
  READER,
  REPOSITORY,
  approvedReview,
  baseRefChangedEvent,
  canonicalRequestBody,
  canonicalStickyComment,
  cleanIssueComment,
  createGitHubMock,
  findingIssueComment,
  findingReview,
  genericComment,
  hasRequestReactionGraphQlCall,
  jsonResponse,
  nativeReviewCompletionComment,
  officialReviewSummaryComment,
  ordinaryRequest,
  progressIssueComment,
  reaction,
  reviewThread,
  runGate,
  runtimeEnvironment,
  snapshot,
  stickyComment,
  verifierSelfRun,
  workflowRequest,
} from "./support/v2-gate-runtime-fixtures.mjs";

test("a direct exact-head clean remains valid across later default-any requests and eyes", async (context) => {
  const generation = workflowRequest({
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
  });
  const clean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const candidate = ordinaryRequest({
    id: 102,
    user: READER,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const acknowledgedGitHub = createGitHubMock({
    issueComments: [generation, clean, candidate],
    reactionsByCommentId: new Map([[String(candidate.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const acknowledgedEnvironment = runtimeEnvironment(context, {
    suffix: "default-any-official-receipt-preempts",
  });
  const { result: acknowledged } = await runGate(
    acknowledgedEnvironment,
    acknowledgedGitHub,
  );
  assert.equal(acknowledged.exitCode, 0, acknowledged.report.reason);
  assert.equal(acknowledged.report.gateOutcome, "success");
  assert.equal(acknowledged.report.recoveryCode, "none");
  assert.equal(acknowledgedGitHub.calls.some(({ path, body }) =>
    path.includes("/reactions") ||
    String(body?.query || "").includes("CodexReviewGateReaction")
  ), false);

  const laterClean = cleanIssueComment(HEAD, {
    id: 202,
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const settledGitHub = createGitHubMock({
    issueComments: [generation, clean, candidate, laterClean],
    reactionsByCommentId: new Map([[String(candidate.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const settledEnvironment = runtimeEnvironment(context, {
    suffix: "default-any-official-receipt-settled",
  });
  const { result: settled } = await runGate(settledEnvironment, settledGitHub);
  assert.equal(settled.exitCode, 0, settled.report.reason);
  assert.equal(settled.report.executionHealth, "healthy");
  assert.equal(settled.report.gateOutcome, "success");
  assert.equal(settled.report.recoveryCode, "none");
  assert.equal(settled.report.requiresReplacementPr, false);
  assert.equal(settledGitHub.statusWrites.some(({ state }) => state === "success"), false);

  for (const [suffix, eyesAt] of [
    ["at-clean-boundary", "2026-08-25T08:04:00Z"],
    ["after-clean", "2026-08-25T08:05:00Z"],
  ]) {
    const activeGitHub = createGitHubMock({
      issueComments: [generation, clean, candidate, laterClean],
      reactionsByCommentId: new Map([[String(candidate.id), [reaction({
        content: "eyes",
        created_at: eyesAt,
      })]]]),
    });
    const activeEnvironment = runtimeEnvironment(context, {
      suffix: `default-any-eyes-after-clean-${suffix}`,
    });
    const { result: active } = await runGate(activeEnvironment, activeGitHub);
    assert.equal(active.report.gateOutcome, "success", `${suffix}: ${active.report.reason}`);
    assert.equal(active.report.executionHealth, "healthy", suffix);
    assert.equal(active.report.recoveryCode, "none", suffix);
    assert.equal(activeGitHub.calls.some(({ path, body }) =>
      path.includes("/reactions") ||
      String(body?.query || "").includes("CodexReviewGateReaction")
    ), false, suffix);
    assert.equal(activeGitHub.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a trusted direct clean skips request-author permission lookups", async (context) => {
  const request = ordinaryRequest({ user: READER });
  const terminal = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [request, terminal],
    permissionByLogin: new Map(),
    permissionMissingLogins: new Set([READER.login]),
  });
  const environment = runtimeEnvironment(context, { suffix: "permission-404" });
  environment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(
    hasRequestReactionGraphQlCall(github, request.id),
    false,
  );

  const forbiddenGitHub = createGitHubMock({
    issueComments: [request, terminal],
    requestInterceptor: ({ method, path }) =>
      method === "GET" &&
      path === `/repos/${REPOSITORY}/collaborators/${READER.login}/permission`
        ? jsonResponse({ message: "Must have push access to view collaborator permission" }, 403)
        : undefined,
  });
  const forbiddenEnvironment = runtimeEnvironment(context, { suffix: "permission-403" });
  forbiddenEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: forbiddenResult } = await runGate(forbiddenEnvironment, forbiddenGitHub);
  assert.equal(forbiddenResult.exitCode, 0, forbiddenResult.report.reason);
  assert.equal(forbiddenResult.report.executionHealth, "healthy");
  assert.equal(forbiddenResult.report.gateOutcome, "success");
  assert.equal(forbiddenResult.report.recoveryCode, "none");
  assert.equal(forbiddenGitHub.calls.some(({ path }) =>
    path === `/repos/${REPOSITORY}/collaborators/${READER.login}/permission`
  ), false);
  assert.equal(forbiddenGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const defaultGitHub = createGitHubMock({
    issueComments: [request, terminal],
    reactionsByCommentId: new Map([[String(request.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
  });
  const defaultEnvironment = runtimeEnvironment(context, { suffix: "permission-default-any" });
  const { result: defaultResult } = await runGate(defaultEnvironment, defaultGitHub);
  assert.equal(defaultResult.report.gateOutcome, "success");
  assert.equal(
    defaultGitHub.calls.some((call) => /\/collaborators\/[^/]+\/permission$/u.test(call.path)),
    false,
  );
});

test("a denied exact request remains a lineage boundary without granting clean authority", async (context) => {
  const authorizedA = ordinaryRequest({ id: 101 });
  const deniedU = ordinaryRequest({
    id: 102,
    user: READER,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const delayedUnboundClean = cleanIssueComment(OLD_HEAD, {
    id: 203,
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
  });
  const permissionByLogin = new Map([
    [HUMAN.login, "write"],
    [READER.login, "read"],
  ]);
  const ambiguousGitHub = createGitHubMock({
    issueComments: [authorizedA, deniedU, delayedUnboundClean],
    permissionByLogin,
  });
  const ambiguousEnvironment = runtimeEnvironment(context, {
    suffix: "denied-request-lineage-boundary",
  });
  ambiguousEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: ambiguous } = await runGate(ambiguousEnvironment, ambiguousGitHub);
  assert.equal(ambiguous.exitCode, 1);
  assert.equal(ambiguous.report.gateOutcome, "pending");
  assert.equal(ambiguous.report.recoveryCode, "wait_provider");
  assert.match(ambiguous.report.reason, /No complete Codex terminal result is bound to the current head/iu);
  assert.equal(
    ambiguousGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );
  assert.equal(
    ambiguousGitHub.calls.some(({ path }) =>
      path === `/repos/${REPOSITORY}/issues/comments/${deniedU.id}`
    ) || hasRequestReactionGraphQlCall(ambiguousGitHub, deniedU.id),
    false,
    "the denied boundary remains read-only snapshot evidence without extra API fan-out",
  );

  const lateFindingGitHub = createGitHubMock({
    issueComments: [authorizedA, deniedU, delayedUnboundClean],
    reviews: [findingReview(HEAD, { submitted_at: "2026-08-25T08:04:00Z" })],
    permissionByLogin,
  });
  const lateFindingEnvironment = runtimeEnvironment(context, {
    suffix: "denied-request-late-finding",
  });
  lateFindingEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: lateFinding } = await runGate(
    lateFindingEnvironment,
    lateFindingGitHub,
  );
  assert.equal(lateFinding.exitCode, 1);
  assert.equal(lateFinding.report.gateOutcome, "failure");
  assert.equal(lateFinding.report.recoveryCode, "fix_findings");
  assert.equal(lateFinding.report.counts.unresolved, 1);
  assert.equal(lateFinding.report.counts.resolved, 0);

  const authorizedB = workflowRequest({
    id: 104,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const directRecoveryGitHub = createGitHubMock({
    issueComments: [authorizedA, deniedU, delayedUnboundClean, authorizedB],
    reactionsByCommentId: new Map([["104", [reaction({
      id: 504,
      created_at: "2026-08-25T08:05:00Z",
    })]]]),
    permissionByLogin,
  });
  const directRecoveryEnvironment = runtimeEnvironment(context, {
    suffix: "denied-request-direct-authorized-recovery",
  });
  directRecoveryEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: directRecovery } = await runGate(
    directRecoveryEnvironment,
    directRecoveryGitHub,
  );
  assert.equal(directRecovery.exitCode, 1);
  assert.equal(directRecovery.report.gateOutcome, "pending");
  assert.equal(directRecovery.report.recoveryCode, "request_clean_generation");
  assert.match(directRecovery.report.reason, /earlier request 101.*newer request 102/iu);

  const canonicalA = workflowRequest({
    id: 105,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
  });
  const staleDirectGitHub = createGitHubMock({
    issueComments: [canonicalA, deniedU, delayedUnboundClean],
    reactionsByCommentId: new Map([["105", [reaction({
      id: 505,
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
    permissionByLogin,
  });
  const staleDirectEnvironment = runtimeEnvironment(context, {
    suffix: "denied-request-after-direct-clean",
  });
  staleDirectEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: staleDirect } = await runGate(staleDirectEnvironment, staleDirectGitHub);
  assert.equal(staleDirect.exitCode, 1);
  assert.equal(staleDirect.report.gateOutcome, "pending");
  assert.equal(staleDirect.report.recoveryCode, "request_clean_generation");
  assert.match(staleDirect.report.reason, /newer request 102 already existed/iu);

  const refreshedDirectGitHub = createGitHubMock({
    issueComments: [canonicalA, deniedU, delayedUnboundClean],
    reactionsByCommentId: new Map([["105", [
      reaction({ id: 505, created_at: "2026-08-25T08:01:00Z" }),
      reaction({ id: 506, created_at: "2026-08-25T08:04:00Z" }),
    ]]]),
    permissionByLogin,
  });
  const refreshedDirectEnvironment = runtimeEnvironment(context, {
    suffix: "denied-request-before-refreshed-direct-clean",
  });
  refreshedDirectEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: refreshedDirect } = await runGate(
    refreshedDirectEnvironment,
    refreshedDirectGitHub,
  );
  assert.equal(refreshedDirect.exitCode, 1);
  assert.equal(refreshedDirect.report.gateOutcome, "pending");
  assert.equal(refreshedDirect.report.recoveryCode, "request_clean_generation");
  assert.match(refreshedDirect.report.reason, /newer request 102 already existed/iu);
});

test("provider-triggerable invalid request shapes remain physical-only boundaries", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const terminalA = cleanIssueComment(OLD_HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const generationC = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const invalidRequests = [
    ["canonical-wrong-author", workflowRequest({
      id: 102,
      user: { login: "review-request-app[bot]", type: "Bot" },
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-edited", workflowRequest({
      id: 102,
      created_at: "2026-08-25T08:01:30Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-malformed-envelope", workflowRequest({
      id: 102,
      body: canonicalRequestBody().replace('"version":2', '"version":3'),
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-wrong-hidden-marker", workflowRequest({
      id: 102,
      body: canonicalRequestBody().replace(
        "codex-review-gate-request-v2",
        "codex-review-gate-request-v1",
      ),
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-extra-hidden-comment", workflowRequest({
      id: 102,
      body: `${canonicalRequestBody()}\n<!-- unrelated hidden metadata -->`,
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-crlf-envelope", workflowRequest({
      id: 102,
      body: canonicalRequestBody().replaceAll("\n", "\r\n"),
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-unclosed-hidden-comment", workflowRequest({
      id: 102,
      body: canonicalRequestBody().replace("-->", ""),
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["canonical-invalid-repository", workflowRequest({
      id: 102,
      body: canonicalRequestBody(HEAD, { repositoryId: "999", runId: "124" }),
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-edited", ordinaryRequest({
      id: 102,
      created_at: "2026-08-25T08:01:30Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-leading-space", ordinaryRequest({
      id: 102,
      body: " @codex review",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-trailing-tab", ordinaryRequest({
      id: 102,
      body: "@codex review\t",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-terminal-cr", ordinaryRequest({
      id: 102,
      body: "@codex review\r",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-two-terminal-lf", ordinaryRequest({
      id: 102,
      body: "@codex review\n\n",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-two-terminal-crlf", ordinaryRequest({
      id: 102,
      body: "@codex review\r\n\r\n",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-hidden-comment", ordinaryRequest({
      id: 102,
      body: "@codex review<!-- unrelated hidden metadata -->",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-extra-visible-content", ordinaryRequest({
      id: 102,
      body: "@codex review\nPlease review the implementation.",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["bare-bot", ordinaryRequest({
      id: 102,
      user: ACTIONS_BOT,
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
    ["focused-review-command", ordinaryRequest({
      id: 102,
      body: "@codex review for issues in security-sensitive code",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    })],
  ];

  for (const [suffix, invalidRequest] of invalidRequests) {
    const github = createGitHubMock({
      issueComments: [generationA, terminalA, invalidRequest, generationC],
      reactionsByCommentId: new Map([["103", [reaction({
        id: 550,
        created_at: "2026-08-25T08:04:00Z",
      })]]]),
    });
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    assert.equal(
      github.calls.some(({ path }) =>
        path === `/repos/${REPOSITORY}/issues/comments/102`
      ) || hasRequestReactionGraphQlCall(github, 102),
      false,
      `${suffix}: physical-only boundaries must not consume exact-refetch or reaction budget`,
    );
  }

  for (const [suffix, invalidRequest] of invalidRequests.filter(([name]) =>
    name === "canonical-wrong-author" || name === "focused-review-command"
  )) {
    const github = createGitHubMock({
      issueComments: [generationA, terminalA, invalidRequest],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `${suffix}-after-clean`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_provider", suffix);
    assert.match(result.report.reason, /No complete Codex terminal result is bound to the current head/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }

  const mention = genericComment(102);
  mention.body = "Please ask @codex review when the branch is ready.";
  mention.created_at = "2026-08-25T08:02:00Z";
  mention.updated_at = "2026-08-25T08:02:00Z";
  const nonExactGitHub = createGitHubMock({
    issueComments: [generationA, cleanIssueComment(HEAD), mention],
  });
  const nonExactEnvironment = runtimeEnvironment(context, {
    suffix: "non-exact-review-mention-is-not-a-boundary",
  });
  const { result: nonExact } = await runGate(nonExactEnvironment, nonExactGitHub);
  assert.equal(nonExact.exitCode, 0);
  assert.equal(nonExact.report.gateOutcome, "success");

  const visibleTrailer = workflowRequest({
    id: 102,
    body: `${canonicalRequestBody()}\nVisible trailer`,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const visibleTrailerGitHub = createGitHubMock({
    issueComments: [generationA, terminalA, visibleTrailer],
  });
  const visibleTrailerEnvironment = runtimeEnvironment(context, {
    suffix: "visible-envelope-trailer-is-a-physical-boundary",
  });
  const { result: visibleTrailerResult } = await runGate(
    visibleTrailerEnvironment,
    visibleTrailerGitHub,
  );
  assert.equal(visibleTrailerResult.exitCode, 1);
  assert.equal(visibleTrailerResult.report.gateOutcome, "pending");
  assert.equal(visibleTrailerResult.report.recoveryCode, "wait_provider");
  assert.equal(
    visibleTrailerGitHub.calls.some(({ path }) =>
      path === `/repos/${REPOSITORY}/issues/comments/102`
    ) || hasRequestReactionGraphQlCall(visibleTrailerGitHub, 102),
    false,
  );
});

test("exact Codex provider carriers never become request generations", async (context) => {
  const generationA = workflowRequest();
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const providerComment = ordinaryRequest({
    id: 201,
    user: CODEX_BOT,
    performed_via_github_app: CODEX_APP,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:00:30Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-201`,
  });
  const providerReview = findingReview(HEAD, {
    id: 401,
    body: "@codex review",
    submitted_at: "2026-08-25T08:00:30Z",
  });
  for (const [suffix, extraComments, reviews] of [
    ["issue-comment", [providerComment], []],
    ["pull-request-review", [], [providerReview]],
  ]) {
    const github = createGitHubMock({
      issueComments: [generationA, ...extraComments, generationB],
      reviews,
      reactionsByCommentId: new Map([
        ["101", [reaction({ id: 680, created_at: "2026-08-25T08:01:00Z" })]],
        ["102", [reaction({ id: 681, created_at: "2026-08-25T08:03:00Z" })]],
      ]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `exact-provider-not-request-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.counts.indeterminate, 1, suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.match(result.report.reason, /request-reaction 681/u, suffix);
    if (suffix === "issue-comment") {
      assert.equal(
        github.calls.some(({ path }) =>
          path === `/repos/${REPOSITORY}/issues/comments/201`
        ),
        true,
      );
      assert.equal(
        hasRequestReactionGraphQlCall(github, 201),
        false,
      );
    } else {
      assert.equal(
        github.calls.some(({ path }) =>
          path === `/repos/${REPOSITORY}/pulls/${PR}/reviews/401`
        ),
        true,
      );
    }
  }
});

test("edited-away trusted request comments remain unknown physical boundaries", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const terminalA = cleanIssueComment(OLD_HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  for (const [suffix, user, body] of [
    ["human", HUMAN, "The review request was edited away."],
    ["github-actions", ACTIONS_BOT, "The review request was edited away."],
    [
      "github-actions-forged-sticky",
      ACTIONS_BOT,
      `Old diagnostic\n\n<!-- ${V2_STICKY_MARKER} -->\n<!-- {} -->`,
    ],
    [
      "other-app-bot",
      { id: 77, login: "review-request-app[bot]", type: "Bot" },
      "The app review request was edited away.",
    ],
  ]) {
    const editedAway = genericComment(102);
    Object.assign(editedAway, {
      body,
      created_at: "2026-08-25T08:00:30Z",
      updated_at: "2026-08-25T08:02:00Z",
      user,
    });
    const github = createGitHubMock({
      issueComments: [generationA, terminalA, editedAway],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `edited-away-request-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.match(
      result.report.reason,
      suffix === "github-actions-forged-sticky"
        ? /Sticky-looking comment 102 lacks immutable canonical Actions provenance/iu
        : /Edited comment 102.*unobservable prior body history/iu,
      suffix,
    );
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    assert.equal(
      github.calls.some(({ path }) =>
        path === `/repos/${REPOSITORY}/issues/comments/102`
      ) || hasRequestReactionGraphQlCall(github, 102),
      false,
      `${suffix}: unknown history stays physical-only without extra API fan-out`,
    );
  }
});

test("canonical Actions sticky diagnostics stay outside physical lineage after a timestamp update", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const terminalA = cleanIssueComment(OLD_HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const canonicalBody = canonicalStickyComment({ id: 102 }).body;
  const nonStringHeadBody = canonicalBody.replace(
    `"headSha":"${BASE}"`,
    `"headSha":["${BASE}"]`,
  );
  const cases = [
    {
      suffix: "forged-marker",
      comment: stickyComment({
        id: 102,
        created_at: "2026-08-25T08:02:00Z",
        updated_at: "2026-08-25T08:02:00Z",
      }),
    },
    {
      suffix: "edited-canonical",
      comment: canonicalStickyComment({
        id: 102,
        created_at: "2026-08-25T08:00:30Z",
        updated_at: "2026-08-25T08:02:00Z",
      }),
      expectedOutcome: "success",
    },
    {
      suffix: "wrong-actions-provenance",
      comment: genericComment(102),
    },
    {
      suffix: "canonical-crlf",
      comment: canonicalStickyComment({
        id: 102,
        body: canonicalBody.replaceAll("\n", "\r\n"),
        created_at: "2026-08-25T08:02:00Z",
        updated_at: "2026-08-25T08:02:00Z",
      }),
    },
    {
      suffix: "canonical-bare-cr",
      comment: canonicalStickyComment({
        id: 102,
        body: canonicalBody.replaceAll("\n", "\r"),
        created_at: "2026-08-25T08:02:00Z",
        updated_at: "2026-08-25T08:02:00Z",
      }),
    },
    {
      suffix: "canonical-non-string-head",
      comment: canonicalStickyComment({
        id: 102,
        body: nonStringHeadBody,
        created_at: "2026-08-25T08:02:00Z",
        updated_at: "2026-08-25T08:02:00Z",
      }),
    },
  ];
  Object.assign(cases[2].comment, {
    body: canonicalBody,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    user: HUMAN,
  });

  for (const { suffix, comment, expectedOutcome = "pending" } of cases) {
    const github = createGitHubMock({
      issueComments: [
        generationA,
        expectedOutcome === "success" ? cleanIssueComment(HEAD) : terminalA,
        comment,
      ],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `sticky-physical-boundary-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    if (expectedOutcome === "success") {
      assert.equal(result.exitCode, 0, suffix);
      assert.equal(result.report.executionHealth, "healthy", suffix);
      assert.equal(result.report.gateOutcome, "success", suffix);
      continue;
    }
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.match(
      result.report.reason,
      /physical review request 102|immutable canonical Actions provenance/iu,
      suffix,
    );
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("direct clean avoids permission fanout while legacy fallback still caches permissions", async (context) => {
  const deniedRequests = Array.from({ length: 70 }, (_, index) => {
    const id = 1_000 + index;
    return ordinaryRequest({
      id,
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${id}`,
      user: READER,
    });
  });
  const terminalClean = cleanIssueComment(HEAD, {
    id: 2_000,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-2000`,
  });
  const deniedGitHub = createGitHubMock({
    issueComments: [...deniedRequests, terminalClean],
    permissionByLogin: new Map([[READER.login, "read"]]),
  });
  const deniedEnvironment = runtimeEnvironment(context, {
    suffix: "denied-request-refetch-budget",
  });
  deniedEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: deniedResult } = await runGate(deniedEnvironment, deniedGitHub);
  assert.equal(deniedResult.exitCode, 0);
  assert.equal(deniedResult.report.executionHealth, "healthy");
  assert.equal(deniedResult.report.gateOutcome, "success");
  assert.equal(deniedResult.report.recoveryCode, "none");
  assert.equal(deniedResult.report.requiresReplacementPr, false);
  const deniedSummary = readFileSync(deniedEnvironment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(deniedSummary, /Stable current-head Codex clean evidence/u);
  assert.equal(deniedGitHub.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(
    deniedGitHub.calls.filter(({ path }) =>
      path.includes(`/${READER.login}/`) && path.endsWith("/permission")
    ).length,
    0,
    "an independently attested clean does not query request-author permissions",
  );
  for (const denied of deniedRequests) {
    assert.equal(
      deniedGitHub.calls.some(({ path }) =>
        path === `/repos/${REPOSITORY}/issues/comments/${denied.id}`
      ),
      false,
      `denied request ${denied.id} must not be exact-refetched`,
    );
    assert.equal(
      hasRequestReactionGraphQlCall(deniedGitHub, denied.id),
      false,
      `denied request ${denied.id} must not consume reaction budget`,
    );
  }
  assert.equal(
    deniedGitHub.calls.filter(({ path }) =>
      path === `/repos/${REPOSITORY}/issues/comments/${terminalClean.id}`
    ).length,
    4,
    "provider terminal evidence is exact-refetched in both complete stability snapshots",
  );

  const canonical = workflowRequest({
    id: 2_001,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-2001`,
  });
  const authorizedOrdinary = ordinaryRequest({
    id: 2_002,
    created_at: "2026-08-25T08:11:00Z",
    updated_at: "2026-08-25T08:11:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-2002`,
  });
  const providerProgress = progressIssueComment({
    id: 2_003,
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-2003`,
  });
  const authoritativeGitHub = createGitHubMock({
    issueComments: [canonical, authorizedOrdinary, providerProgress],
    permissionByLogin: new Map([[HUMAN.login, "write"]]),
  });
  const authoritativeEnvironment = runtimeEnvironment(context, {
    suffix: "authoritative-refetch-scope",
  });
  authoritativeEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: authoritativeResult } = await runGate(
    authoritativeEnvironment,
    authoritativeGitHub,
  );
  assert.equal(authoritativeResult.exitCode, 1);
  assert.equal(authoritativeResult.report.executionHealth, "healthy");
  assert.equal(authoritativeResult.report.gateOutcome, "pending");

  const permissionCalls = authoritativeGitHub.calls.filter(({ path }) =>
    path.includes("/collaborators/") && path.endsWith("/permission")
  );
  assert.equal(
    permissionCalls.filter(({ path }) => path.includes(`/${HUMAN.login}/`)).length,
    2,
    "the authorized login is queried once per opening and closing projection",
  );
  for (const expected of [canonical, authorizedOrdinary, providerProgress]) {
    assert.equal(
      authoritativeGitHub.calls.filter(({ path }) =>
        path === `/repos/${REPOSITORY}/issues/comments/${expected.id}`
      ).length,
      2,
      `authoritative comment ${expected.id} is exact-refetched in opening and closing`,
    );
  }
});

test("newer authorized generation prevents reuse of older canonical +1", async (context) => {
  const oldRequest = workflowRequest({ id: 101 });
  const newer = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [oldRequest, newer],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context);
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
});

test("a fresh canonical clean settles an old unclosed gap without erasing findings", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const latestRequest = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const terminalClean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });

  for (const [suffix, requestReaction] of [
    ["eyes-before-clean", reaction({
      id: 601,
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
    })],
    ["plus-one-after-clean", reaction({
      id: 602,
      content: "+1",
      created_at: "2026-08-25T08:05:00Z",
    })],
  ]) {
    const github = createGitHubMock({
      issueComments: [generationA, latestRequest, terminalClean],
      reactionsByCommentId: new Map([[String(latestRequest.id), [requestReaction]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `canonical-clean-old-gap-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }

  const findingGitHub = createGitHubMock({
    issueComments: [generationA, latestRequest, terminalClean],
    reactionsByCommentId: new Map([[String(latestRequest.id), [reaction({
      id: 603,
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
    reviews: [findingReview(HEAD, {
      submitted_at: "2026-08-25T08:03:00Z",
    })],
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "canonical-clean-old-gap-preserves-finding",
  });
  const { result: finding } = await runGate(findingEnvironment, findingGitHub);
  assert.equal(finding.exitCode, 1);
  assert.equal(finding.report.gateOutcome, "failure");
  assert.equal(finding.report.recoveryCode, "fix_findings");
  assert.equal(finding.report.counts.unresolved, 1);
  assert.equal(finding.report.counts.resolved, 0);
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("a later exact-head clean settles overlapping request history unless a real guard remains", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const delayedCleanFromA = cleanIssueComment(HEAD.slice(0, 10), {
    id: 203,
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const overlappingReactions = new Map([
    ["101", [reaction({
      id: 501,
      content: "eyes",
      created_at: "2026-08-25T08:01:00Z",
    })]],
    ["102", [reaction({
      id: 502,
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
    })]],
  ]);
  const ambiguousGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reactionsByCommentId: overlappingReactions,
  });
  const ambiguousEnvironment = runtimeEnvironment(context, {
    suffix: "overlapping-generation-delayed-clean",
  });
  const { result: ambiguous } = await runGate(ambiguousEnvironment, ambiguousGitHub);
  assert.equal(ambiguous.exitCode, 0, ambiguous.report.reason);
  assert.equal(ambiguous.report.executionHealth, "healthy");
  assert.equal(ambiguous.report.gateOutcome, "success");
  assert.equal(ambiguous.report.recoveryCode, "none");
  assert.equal(ambiguous.report.requiresReplacementPr, false);
  assert.equal(
    ambiguousGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );
  assert.ok(
    ambiguousGitHub.calls.some(({ path }) =>
      path.endsWith(`/commits/${HEAD.slice(0, 10)}`)
    ),
    "the short commit still resolves exactly before lineage admission",
  );

  const unresolvedFindingGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reviews: [findingReview(HEAD, {
      submitted_at: "2026-08-25T07:59:00Z",
    })],
    reactionsByCommentId: overlappingReactions,
  });
  const unresolvedFindingEnvironment = runtimeEnvironment(context, {
    suffix: "overlapping-generation-preserves-finding",
  });
  const { result: unresolvedFinding } = await runGate(
    unresolvedFindingEnvironment,
    unresolvedFindingGitHub,
  );
  assert.equal(unresolvedFinding.exitCode, 1);
  assert.equal(unresolvedFinding.report.gateOutcome, "failure");
  assert.equal(unresolvedFinding.report.recoveryCode, "fix_findings");
  assert.equal(unresolvedFinding.report.counts.unresolved, 1);
  assert.equal(unresolvedFinding.report.counts.resolved, 0);
  assert.equal(
    unresolvedFindingGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );

  const directlyBoundGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reactionsByCommentId: new Map([
      ...overlappingReactions,
      ["102", [
        ...overlappingReactions.get("102"),
        reaction({ id: 503, created_at: "2026-08-25T08:05:00Z" }),
      ]],
    ]),
  });
  const directlyBoundEnvironment = runtimeEnvironment(context, {
    suffix: "overlapping-generation-direct-plus-one",
  });
  const { result: directlyBound } = await runGate(
    directlyBoundEnvironment,
    directlyBoundGitHub,
  );
  assert.equal(directlyBound.exitCode, 0, directlyBound.report.reason);
  assert.equal(directlyBound.report.gateOutcome, "success");
  assert.equal(directlyBound.report.recoveryCode, "none");
  assert.equal(directlyBound.report.requiresReplacementPr, false);

  const earlierDirectBindingGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reactionsByCommentId: new Map([
      ["101", [reaction({
        id: 507,
        content: "eyes",
        created_at: "2026-08-25T08:01:00Z",
      })]],
      ["102", [
        reaction({
          id: 508,
          content: "eyes",
          created_at: "2026-08-25T08:02:30Z",
        }),
        reaction({ id: 509, created_at: "2026-08-25T08:03:00Z" }),
      ]],
    ]),
  });
  const earlierDirectBindingEnvironment = runtimeEnvironment(context, {
    suffix: "overlapping-generation-early-direct-plus-one",
  });
  const { result: earlierDirectBinding } = await runGate(
    earlierDirectBindingEnvironment,
    earlierDirectBindingGitHub,
  );
  assert.equal(earlierDirectBinding.exitCode, 0, earlierDirectBinding.report.reason);
  assert.equal(earlierDirectBinding.report.gateOutcome, "success");
  assert.equal(earlierDirectBinding.report.recoveryCode, "none");

  const progressAfterPredecessorCleanGitHub = createGitHubMock({
    issueComments: [
      generationA,
      progressIssueComment({
        id: 204,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:30Z",
      }),
      generationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 510, created_at: "2026-08-25T08:01:00Z" })]],
      ["102", [reaction({ id: 511, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const progressAfterPredecessorCleanEnvironment = runtimeEnvironment(context, {
    suffix: "prior-generation-direct-plus-one-followed-by-progress",
  });
  const { result: progressAfterPredecessorClean } = await runGate(
    progressAfterPredecessorCleanEnvironment,
    progressAfterPredecessorCleanGitHub,
  );
  assert.equal(progressAfterPredecessorClean.exitCode, 0, progressAfterPredecessorClean.report.reason);
  assert.equal(progressAfterPredecessorClean.report.gateOutcome, "success");
  assert.equal(progressAfterPredecessorClean.report.recoveryCode, "none");

  const eyesAtSuccessorBoundaryGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reactionsByCommentId: new Map([
      ["101", [
        reaction({ id: 520, created_at: "2026-08-25T08:01:00Z" }),
        reaction({
          id: 521,
          content: "eyes",
          created_at: generationB.created_at,
        }),
      ]],
    ]),
  });
  const eyesAtSuccessorBoundaryEnvironment = runtimeEnvironment(context, {
    suffix: "prior-plus-one-eyes-at-successor-boundary",
  });
  const { result: eyesAtSuccessorBoundary } = await runGate(
    eyesAtSuccessorBoundaryEnvironment,
    eyesAtSuccessorBoundaryGitHub,
  );
  assert.equal(eyesAtSuccessorBoundary.exitCode, 0, eyesAtSuccessorBoundary.report.reason);
  assert.equal(eyesAtSuccessorBoundary.report.gateOutcome, "success");
  assert.equal(eyesAtSuccessorBoundary.report.recoveryCode, "none");

  const progressAtSuccessorBoundaryGitHub = createGitHubMock({
    issueComments: [
      generationA,
      progressIssueComment({
        id: 205,
        created_at: generationB.created_at,
        updated_at: generationB.updated_at,
      }),
      generationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 522, created_at: "2026-08-25T08:01:00Z" })]],
    ]),
  });
  const progressAtSuccessorBoundaryEnvironment = runtimeEnvironment(context, {
    suffix: "prior-plus-one-progress-at-successor-boundary",
  });
  const { result: progressAtSuccessorBoundary } = await runGate(
    progressAtSuccessorBoundaryEnvironment,
    progressAtSuccessorBoundaryGitHub,
  );
  assert.equal(progressAtSuccessorBoundary.exitCode, 0, progressAtSuccessorBoundary.report.reason);
  assert.equal(progressAtSuccessorBoundary.report.gateOutcome, "success");
  assert.equal(progressAtSuccessorBoundary.report.recoveryCode, "none");

  const oldHeadBoundary = workflowRequest({
    id: 102,
    body: canonicalRequestBody(OLD_HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:01:15Z",
    updated_at: "2026-08-25T08:01:15Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const currentGenerationB = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: generationB.created_at,
    updated_at: generationB.updated_at,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const oldHeadProgressGitHub = createGitHubMock({
    issueComments: [
      generationA,
      oldHeadBoundary,
      progressIssueComment({
        id: 206,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:45Z",
      }),
      currentGenerationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 523, created_at: "2026-08-25T08:01:00Z" })]],
      ["103", [reaction({ id: 528, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const oldHeadProgressEnvironment = runtimeEnvironment(context, {
    suffix: "unbound-progress-near-old-head-stays-current",
  });
  const { result: oldHeadProgress } = await runGate(
    oldHeadProgressEnvironment,
    oldHeadProgressGitHub,
  );
  assert.equal(oldHeadProgress.exitCode, 1);
  assert.equal(oldHeadProgress.report.executionHealth, "healthy");
  assert.equal(oldHeadProgress.report.gateOutcome, "pending");
  assert.match(oldHeadProgress.report.reason, /Edited Codex progress issue-comment 206.*unobservable prior body history/u);
  assert.equal(
    oldHeadProgressGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );

  const progressAtCurrentSuccessorGitHub = createGitHubMock({
    issueComments: [
      generationA,
      oldHeadBoundary,
      progressIssueComment({
        id: 208,
        created_at: currentGenerationB.created_at,
        updated_at: currentGenerationB.updated_at,
      }),
      currentGenerationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 526, created_at: "2026-08-25T08:01:00Z" })]],
      ["103", [reaction({ id: 529, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const progressAtCurrentSuccessorEnvironment = runtimeEnvironment(context, {
    suffix: "old-head-progress-at-current-successor-boundary",
  });
  const { result: progressAtCurrentSuccessor } = await runGate(
    progressAtCurrentSuccessorEnvironment,
    progressAtCurrentSuccessorGitHub,
  );
  assert.equal(progressAtCurrentSuccessor.exitCode, 0, progressAtCurrentSuccessor.report.reason);
  assert.equal(progressAtCurrentSuccessor.report.gateOutcome, "success");
  assert.equal(progressAtCurrentSuccessor.report.recoveryCode, "none");
  assert.equal(
    progressAtCurrentSuccessorGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );

  const progressAtOldHeadBoundaryGitHub = createGitHubMock({
    issueComments: [
      generationA,
      progressIssueComment({
        id: 209,
        created_at: oldHeadBoundary.created_at,
        updated_at: oldHeadBoundary.updated_at,
      }),
      oldHeadBoundary,
      currentGenerationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 527, created_at: "2026-08-25T08:01:00Z" })]],
      ["103", [reaction({ id: 530, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const progressAtOldHeadBoundaryEnvironment = runtimeEnvironment(context, {
    suffix: "progress-at-old-head-boundary",
  });
  const { result: progressAtOldHeadBoundary } = await runGate(
    progressAtOldHeadBoundaryEnvironment,
    progressAtOldHeadBoundaryGitHub,
  );
  assert.equal(progressAtOldHeadBoundary.exitCode, 0, progressAtOldHeadBoundary.report.reason);
  assert.equal(progressAtOldHeadBoundary.report.gateOutcome, "success");
  assert.equal(progressAtOldHeadBoundary.report.recoveryCode, "none");

  const currentHeadMiddleBoundary = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:01:15Z",
    updated_at: "2026-08-25T08:01:15Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const currentHeadProgressGitHub = createGitHubMock({
    issueComments: [
      generationA,
      currentHeadMiddleBoundary,
      progressIssueComment({
        id: 207,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:30Z",
      }),
      currentGenerationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 524, created_at: "2026-08-25T08:01:00Z" })]],
      ["102", [reaction({ id: 525, created_at: "2026-08-25T08:01:20Z" })]],
      ["103", [reaction({ id: 531, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const currentHeadProgressEnvironment = runtimeEnvironment(context, {
    suffix: "current-head-progress-vetoes-current-lineage",
  });
  const { result: currentHeadProgress } = await runGate(
    currentHeadProgressEnvironment,
    currentHeadProgressGitHub,
  );
  assert.equal(currentHeadProgress.exitCode, 0, currentHeadProgress.report.reason);
  assert.equal(currentHeadProgress.report.gateOutcome, "success");
  assert.equal(currentHeadProgress.report.recoveryCode, "none");

  const oldHeadAfterCurrentBoundary = workflowRequest({
    id: 104,
    body: canonicalRequestBody(OLD_HEAD, { runId: "126" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-104`,
  });
  const editedProgressAcrossHeadBoundariesGitHub = createGitHubMock({
    issueComments: [
      generationA,
      currentGenerationB,
      progressIssueComment({
        id: 210,
        created_at: currentGenerationB.created_at,
        updated_at: "2026-08-25T08:03:30Z",
      }),
      oldHeadAfterCurrentBoundary,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 535, created_at: "2026-08-25T08:01:00Z" })]],
      ["103", [reaction({ id: 536, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const editedProgressAcrossHeadBoundariesEnvironment = runtimeEnvironment(context, {
    suffix: "edited-progress-crosses-current-and-old-head-boundaries",
  });
  const { result: editedProgressAcrossHeadBoundaries } = await runGate(
    editedProgressAcrossHeadBoundariesEnvironment,
    editedProgressAcrossHeadBoundariesGitHub,
  );
  assert.equal(editedProgressAcrossHeadBoundaries.exitCode, 1);
  assert.equal(editedProgressAcrossHeadBoundaries.report.gateOutcome, "pending");
  assert.equal(editedProgressAcrossHeadBoundaries.report.executionHealth, "healthy");
  assert.equal(
    editedProgressAcrossHeadBoundariesGitHub.statusWrites.some(
      ({ state }) => state === "success",
    ),
    false,
  );

  const intervalCurrentBoundary = workflowRequest({
    id: 105,
    body: canonicalRequestBody(HEAD, { runId: "127" }),
    created_at: "2026-08-25T08:01:45Z",
    updated_at: "2026-08-25T08:01:45Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-105`,
  });
  const intervalOldBoundary = workflowRequest({
    id: 106,
    body: canonicalRequestBody(OLD_HEAD, { runId: "128" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-106`,
  });
  const intervalCurrentSuccessor = workflowRequest({
    id: 107,
    body: canonicalRequestBody(HEAD, { runId: "129" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-107`,
  });
  const editedProgressOldCurrentOldGitHub = createGitHubMock({
    issueComments: [
      generationA,
      oldHeadBoundary,
      progressIssueComment({
        id: 211,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:02:30Z",
      }),
      intervalCurrentBoundary,
      intervalOldBoundary,
      intervalCurrentSuccessor,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 537, created_at: "2026-08-25T08:01:00Z" })]],
      ["105", [reaction({ id: 538, created_at: "2026-08-25T08:02:45Z" })]],
      ["107", [reaction({ id: 539, created_at: "2026-08-25T08:04:00Z" })]],
    ]),
  });
  const editedProgressOldCurrentOldEnvironment = runtimeEnvironment(context, {
    suffix: "edited-progress-crosses-old-current-old-window",
  });
  const { result: editedProgressOldCurrentOld } = await runGate(
    editedProgressOldCurrentOldEnvironment,
    editedProgressOldCurrentOldGitHub,
  );
  assert.equal(editedProgressOldCurrentOld.exitCode, 1);
  assert.equal(editedProgressOldCurrentOld.report.gateOutcome, "pending");
  assert.equal(editedProgressOldCurrentOld.report.executionHealth, "healthy");
  assert.equal(
    editedProgressOldCurrentOldGitHub.statusWrites.some(
      ({ state }) => state === "success",
    ),
    false,
  );

  const predecessorClosedGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 504, created_at: "2026-08-25T08:01:00Z" })]],
      ["102", [reaction({
        id: 505,
        content: "eyes",
        created_at: "2026-08-25T08:03:00Z",
      })]],
    ]),
  });
  const predecessorClosedEnvironment = runtimeEnvironment(context, {
    suffix: "prior-generation-direct-plus-one",
  });
  const { result: predecessorClosed } = await runGate(
    predecessorClosedEnvironment,
    predecessorClosedGitHub,
  );
  assert.equal(predecessorClosed.exitCode, 0, predecessorClosed.report.reason);
  assert.equal(predecessorClosed.report.gateOutcome, "success");
  assert.equal(predecessorClosed.report.recoveryCode, "none");

  const predecessorAndLatestDirectGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedCleanFromA],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 532, created_at: "2026-08-25T08:01:00Z" })]],
      ["102", [reaction({ id: 533, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const predecessorAndLatestDirectEnvironment = runtimeEnvironment(context, {
    suffix: "all-overlapping-generations-directly-closed",
  });
  const { result: predecessorAndLatestDirect } = await runGate(
    predecessorAndLatestDirectEnvironment,
    predecessorAndLatestDirectGitHub,
  );
  assert.equal(predecessorAndLatestDirect.exitCode, 0);
  assert.equal(predecessorAndLatestDirect.report.gateOutcome, "success");
  assert.match(
    predecessorAndLatestDirect.report.reason,
    /current-head Codex clean evidence from issue-comment 203/u,
  );

  const completedGenerationA = cleanIssueComment(HEAD, {
    id: 202,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const providerClosedGitHub = createGitHubMock({
    issueComments: [
      generationA,
      completedGenerationA,
      generationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 506,
      content: "eyes",
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const providerClosedEnvironment = runtimeEnvironment(context, {
    suffix: "prior-generation-provider-terminal",
  });
  const { result: providerClosed } = await runGate(
    providerClosedEnvironment,
    providerClosedGitHub,
  );
  assert.equal(providerClosed.exitCode, 0, providerClosed.report.reason);
  assert.equal(providerClosed.report.gateOutcome, "success");
  assert.equal(providerClosed.report.recoveryCode, "none");

  const providerFirstGapDirectLatestGitHub = createGitHubMock({
    issueComments: [
      generationA,
      completedGenerationA,
      generationB,
      delayedCleanFromA,
    ],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 534,
      created_at: "2026-08-25T08:05:00Z",
    })]]]),
  });
  const providerFirstGapDirectLatestEnvironment = runtimeEnvironment(context, {
    suffix: "provider-first-gap-direct-latest",
  });
  const { result: providerFirstGapDirectLatest } = await runGate(
    providerFirstGapDirectLatestEnvironment,
    providerFirstGapDirectLatestGitHub,
  );
  assert.equal(providerFirstGapDirectLatest.exitCode, 0);
  assert.equal(providerFirstGapDirectLatest.report.gateOutcome, "success");
  assert.match(
    providerFirstGapDirectLatest.report.reason,
    /issue-comment 203/u,
  );
  assert.equal(hasRequestReactionGraphQlCall(providerFirstGapDirectLatestGitHub, "102"), false);

  const equalBoundaryGitHub = createGitHubMock({
    issueComments: [
      generationA,
      cleanIssueComment(HEAD, {
        id: 202,
        created_at: generationB.created_at,
        updated_at: generationB.updated_at,
      }),
      generationB,
      delayedCleanFromA,
    ],
  });
  const equalBoundaryEnvironment = runtimeEnvironment(context, {
    suffix: "generation-lineage-equal-boundary",
  });
  const { result: equalBoundary } = await runGate(
    equalBoundaryEnvironment,
    equalBoundaryGitHub,
  );
  assert.equal(equalBoundary.exitCode, 0, equalBoundary.report.reason);
  assert.equal(equalBoundary.report.gateOutcome, "success");
  assert.equal(equalBoundary.report.recoveryCode, "none");
});

test("unbound terminal carriers cannot cross overlapping generations", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const terminalA = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const delayedTerminalA = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
  });

  const ambiguousLatestGitHub = createGitHubMock({
    issueComments: [generationA, terminalA, generationB, delayedTerminalA],
  });
  const ambiguousLatestEnvironment = runtimeEnvironment(context, {
    suffix: "unbound-terminal-cannot-satisfy-second-generation",
  });
  const { result: ambiguousLatest } = await runGate(
    ambiguousLatestEnvironment,
    ambiguousLatestGitHub,
  );
  assert.equal(ambiguousLatest.exitCode, 0, ambiguousLatest.report.reason);
  assert.equal(ambiguousLatest.report.executionHealth, "healthy");
  assert.equal(ambiguousLatest.report.gateOutcome, "success");
  assert.equal(ambiguousLatest.report.recoveryCode, "none");
  assert.equal(ambiguousLatest.report.requiresReplacementPr, false);
  assert.equal(ambiguousLatestGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const findingA = findingIssueComment(HEAD, {
    id: 202,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const ambiguousSupersessionGitHub = createGitHubMock({
    issueComments: [generationA, findingA, generationB, delayedTerminalA],
  });
  const ambiguousSupersessionEnvironment = runtimeEnvironment(context, {
    suffix: "unbound-terminal-cannot-supersede-finding-for-second-generation",
  });
  const { result: ambiguousSupersession } = await runGate(
    ambiguousSupersessionEnvironment,
    ambiguousSupersessionGitHub,
  );
  assert.equal(ambiguousSupersession.exitCode, 1);
  assert.equal(ambiguousSupersession.report.gateOutcome, "failure");
  assert.equal(ambiguousSupersession.report.recoveryCode, "fix_findings");
  assert.equal(ambiguousSupersession.report.counts.unresolved, 1);
  assert.equal(ambiguousSupersession.report.counts.resolved, 0);
  assert.equal(
    ambiguousSupersessionGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );

  const directLatestGitHub = createGitHubMock({
    issueComments: [generationA, terminalA, generationB, delayedTerminalA],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 540,
      created_at: "2026-08-25T08:03:30Z",
    })]]]),
  });
  const directLatestEnvironment = runtimeEnvironment(context, {
    suffix: "first-provider-gap-and-direct-latest-recover",
  });
  const { result: directLatest } = await runGate(
    directLatestEnvironment,
    directLatestGitHub,
  );
  assert.equal(directLatest.exitCode, 0);
  assert.equal(directLatest.report.gateOutcome, "success");
  assert.match(directLatest.report.reason, /issue-comment 203/u);
  assert.equal(hasRequestReactionGraphQlCall(directLatestGitHub, generationB.id), false);

  const generationC = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const threeGenerationGitHub = createGitHubMock({
    issueComments: [
      generationA,
      terminalA,
      generationB,
      delayedTerminalA,
      generationC,
    ],
    reactionsByCommentId: new Map([["103", [reaction({
      id: 541,
      created_at: "2026-08-25T08:05:00Z",
    })]]]),
  });
  const threeGenerationEnvironment = runtimeEnvironment(context, {
    suffix: "delayed-terminal-cannot-close-second-of-three-generations",
  });
  const { result: threeGeneration } = await runGate(
    threeGenerationEnvironment,
    threeGenerationGitHub,
  );
  assert.equal(threeGeneration.exitCode, 0);
  assert.equal(threeGeneration.report.gateOutcome, "success");
  assert.equal(threeGeneration.report.recoveryCode, "none");
  assert.match(threeGeneration.report.reason, /issue-comment 203/u);
  assert.equal(
    threeGenerationGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );

  const threeGenerationRecoveredGitHub = createGitHubMock({
    issueComments: [
      generationA,
      terminalA,
      generationB,
      delayedTerminalA,
      generationC,
    ],
    reactionsByCommentId: new Map([
      ["102", [reaction({ id: 542, created_at: "2026-08-25T08:03:30Z" })]],
      ["103", [reaction({ id: 543, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const threeGenerationRecoveredEnvironment = runtimeEnvironment(context, {
    suffix: "each-later-generation-directly-closed",
  });
  const { result: threeGenerationRecovered } = await runGate(
    threeGenerationRecoveredEnvironment,
    threeGenerationRecoveredGitHub,
  );
  assert.equal(threeGenerationRecovered.exitCode, 0);
  assert.equal(threeGenerationRecovered.report.gateOutcome, "success");
  assert.match(threeGenerationRecovered.report.reason, /issue-comment 203/u);
  assert.equal(hasRequestReactionGraphQlCall(threeGenerationRecoveredGitHub, generationC.id), false);

  const directFirstGapGitHub = createGitHubMock({
    issueComments: [generationA, generationB, delayedTerminalA, generationC],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 544, created_at: "2026-08-25T08:01:00Z" })]],
      ["103", [reaction({ id: 545, created_at: "2026-08-25T08:05:00Z" })]],
    ]),
  });
  const directFirstGapEnvironment = runtimeEnvironment(context, {
    suffix: "direct-first-gap-does-not-rearm-unbound-terminal",
  });
  const { result: directFirstGap } = await runGate(
    directFirstGapEnvironment,
    directFirstGapGitHub,
  );
  assert.equal(directFirstGap.exitCode, 0);
  assert.equal(directFirstGap.report.gateOutcome, "success");
  assert.equal(directFirstGap.report.recoveryCode, "none");
  assert.match(directFirstGap.report.reason, /issue-comment 203/u);
  assert.equal(hasRequestReactionGraphQlCall(directFirstGapGitHub, generationC.id), false);
  assert.equal(
    directFirstGapGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );
});

test("direct current-head clean survives later request, eyes, and progress markers", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const terminalEarly = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const latestReaction = new Map([["102", [reaction({
    id: 570,
    created_at: "2026-08-25T08:03:00Z",
  })]]]);

  const eyesGitHub = createGitHubMock({
    issueComments: [generationA, terminalEarly, generationB],
    reactionsByCommentId: new Map([
      ["101", [reaction({
        id: 571,
        content: "eyes",
        created_at: "2026-08-25T08:01:30Z",
      })]],
      ...latestReaction,
    ]),
  });
  const eyesEnvironment = runtimeEnvironment(context, {
    suffix: "provider-gap-post-terminal-eyes",
  });
  const { result: eyes } = await runGate(eyesEnvironment, eyesGitHub);
  assert.equal(eyes.exitCode, 0);
  assert.equal(eyes.report.gateOutcome, "success");
  assert.equal(eyes.report.recoveryCode, "none");
  assert.equal(hasRequestReactionGraphQlCall(eyesGitHub, generationA.id), false);

  for (const [suffix, progressAt] of [
    ["provider-gap-post-terminal-progress", "2026-08-25T08:01:30Z"],
    ["provider-gap-same-time-progress", "2026-08-25T08:01:00Z"],
  ]) {
    const github = createGitHubMock({
      issueComments: [
        generationA,
        terminalEarly,
        progressIssueComment({
          id: 204,
          created_at: progressAt,
          updated_at: progressAt,
        }),
        generationB,
      ],
      reactionsByCommentId: latestReaction,
    });
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(hasRequestReactionGraphQlCall(github, generationA.id), false, suffix);
  }

  const terminalLate = cleanIssueComment(HEAD, {
    id: 202,
    created_at: "2026-08-25T08:01:45Z",
    updated_at: "2026-08-25T08:01:45Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
  });
  const laterTerminalGitHub = createGitHubMock({
    issueComments: [
      generationA,
      terminalEarly,
      progressIssueComment({
        id: 204,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:30Z",
      }),
      terminalLate,
      generationB,
    ],
    reactionsByCommentId: latestReaction,
  });
  const laterTerminalEnvironment = runtimeEnvironment(context, {
    suffix: "provider-gap-later-terminal-recovery",
  });
  const { result: laterTerminal } = await runGate(
    laterTerminalEnvironment,
    laterTerminalGitHub,
  );
  assert.equal(laterTerminal.exitCode, 0);
  assert.equal(laterTerminal.report.gateOutcome, "success");
  assert.match(laterTerminal.report.reason, /issue-comment 202/u);

  const physicalOnlyA = ordinaryRequest({ id: 101, user: ACTIONS_BOT });
  const incompleteInventoryGitHub = createGitHubMock({
    issueComments: [physicalOnlyA, terminalEarly, generationB],
    reactionsByCommentId: latestReaction,
  });
  const incompleteInventoryEnvironment = runtimeEnvironment(context, {
    suffix: "provider-gap-incomplete-predecessor-reactions",
  });
  const { result: incompleteInventory } = await runGate(
    incompleteInventoryEnvironment,
    incompleteInventoryGitHub,
  );
  assert.equal(incompleteInventory.exitCode, 0);
  assert.equal(incompleteInventory.report.gateOutcome, "success");
  assert.equal(incompleteInventory.report.recoveryCode, "none");
  assert.equal(
    hasRequestReactionGraphQlCall(incompleteInventoryGitHub, 101),
    false,
  );
});

test("a later provider clean can supersede an earlier direct candidate", async (context) => {
  const generation = workflowRequest({ id: 101 });
  const laterTerminal = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [generation, laterTerminal],
    reactionsByCommentId: new Map([["101", [reaction({
      id: 575,
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "later-provider-clean-after-direct-candidate",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.match(result.report.reason, /issue-comment 201/u);
});

test("a post-retarget direct clean remains valid across later request lineage", async (context) => {
  const epoch = baseRefChangedEvent();
  const generationA = workflowRequest({
    id: 101,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const providerTerminal = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:11:30Z",
    updated_at: "2026-08-25T08:11:30Z",
  });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [generationA, providerTerminal, generationB],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 580, created_at: "2026-08-25T08:11:00Z" })]],
      ["102", [reaction({ id: 581, created_at: "2026-08-25T08:13:00Z" })]],
    ]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "direct-gap-post-clean-provider-terminal",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.match(result.report.reason, /issue-comment 201/u);
  assert.equal(hasRequestReactionGraphQlCall(github, generationB.id), false);
});

test("edited terminal carriers preserve their unknown pre-edit activity interval", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const editedAfterBoundary = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:03:00Z",
  });
  const crossedBoundaryGitHub = createGitHubMock({
    issueComments: [generationA, editedAfterBoundary, generationB],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 590, created_at: "2026-08-25T08:01:00Z" })]],
      ["102", [reaction({ id: 591, created_at: "2026-08-25T08:04:00Z" })]],
    ]),
  });
  const crossedBoundaryEnvironment = runtimeEnvironment(context, {
    suffix: "edited-terminal-crosses-successor-boundary",
  });
  const { result: crossedBoundary } = await runGate(
    crossedBoundaryEnvironment,
    crossedBoundaryGitHub,
  );
  assert.equal(crossedBoundary.exitCode, 1);
  assert.equal(crossedBoundary.report.gateOutcome, "pending");
  assert.equal(crossedBoundary.report.recoveryCode, "request_clean_generation");
  assert.match(crossedBoundary.report.reason, /earlier request 101.*newer request 102/iu);

  const editedBeforeBoundary = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const ownEndpointGitHub = createGitHubMock({
    issueComments: [generationA, editedBeforeBoundary, generationB],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 592,
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const ownEndpointEnvironment = runtimeEnvironment(context, {
    suffix: "edited-terminal-own-endpoint-has-no-clean-authority",
  });
  const { result: ownEndpoint } = await runGate(ownEndpointEnvironment, ownEndpointGitHub);
  assert.equal(ownEndpoint.exitCode, 1);
  assert.equal(ownEndpoint.report.gateOutcome, "pending");
  assert.equal(ownEndpoint.report.recoveryCode, "request_clean_generation");
  assert.match(ownEndpoint.report.reason, /earlier request 101.*newer request 102/iu);

  const otherCarrierSameTimeGitHub = createGitHubMock({
    issueComments: [
      generationA,
      editedBeforeBoundary,
      progressIssueComment({
        id: 204,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:30Z",
      }),
      generationB,
    ],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 593,
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const otherCarrierSameTimeEnvironment = runtimeEnvironment(context, {
    suffix: "edited-terminal-does-not-ignore-other-carrier-endpoint",
  });
  const { result: otherCarrierSameTime } = await runGate(
    otherCarrierSameTimeEnvironment,
    otherCarrierSameTimeGitHub,
  );
  assert.equal(otherCarrierSameTime.exitCode, 1);
  assert.equal(otherCarrierSameTime.report.gateOutcome, "pending");
  assert.equal(otherCarrierSameTime.report.recoveryCode, "request_clean_generation");
});

test("an edited provider clean cannot erase an unobservable same-generation finding", async (context) => {
  const generation = workflowRequest({ id: 101 });
  const editedClean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const github = createGitHubMock({
    issueComments: [generation, editedClean],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "edited-clean-cannot-hide-prior-finding",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.equal(result.report.counts.indeterminate > 0, true);
  assert.match(result.report.reason, /unobservable prior body history/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("malformed and unresolved carriers keep a provider-closed gap live", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const providerClean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const cases = [
    ["malformed", cleanIssueComment(HEAD, {
      id: 202,
      body: "Codex Review: Didn't find any major issues.",
      created_at: "2026-08-25T08:01:30Z",
      updated_at: "2026-08-25T08:01:30Z",
    }), null, 1],
    ["unresolved", cleanIssueComment(HEAD.slice(0, 10), {
      id: 202,
      created_at: "2026-08-25T08:01:30Z",
      updated_at: "2026-08-25T08:01:30Z",
    }), () => ({ status: 422, message: "short SHA is ambiguous" }), 1],
  ];
  for (const [suffix, badCarrier, commitResolution, expectedIndeterminate] of cases) {
    const github = createGitHubMock({
      issueComments: [generationA, providerClean, badCarrier, generationB],
      reactionsByCommentId: new Map([["102", [reaction({
        id: suffix === "malformed" ? 600 : 601,
        created_at: "2026-08-25T08:03:00Z",
      })]]]),
      commitResolution,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `provider-clean-gap-${suffix}-activity`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.equal(result.report.counts.indeterminate, expectedIndeterminate, suffix);
    assert.match(
      result.report.reason,
      suffix === "malformed"
        ? /exactly one Reviewed commit marker/iu
        : /Reviewed commit aaaaaaaaaa is unresolved or ambiguous/iu,
      suffix,
    );
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("malformed and unresolved carriers keep a direct post-epoch gap live", async (context) => {
  const epoch = baseRefChangedEvent();
  const generationA = workflowRequest({
    id: 101,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const cases = [
    ["malformed", cleanIssueComment(HEAD, {
      id: 202,
      body: "Codex Review: Didn't find any major issues.",
      created_at: "2026-08-25T08:11:30Z",
      updated_at: "2026-08-25T08:11:30Z",
    }), null],
    ["unresolved", cleanIssueComment(HEAD.slice(0, 10), {
      id: 202,
      created_at: "2026-08-25T08:11:30Z",
      updated_at: "2026-08-25T08:11:30Z",
    }), () => ({ status: 422, message: "short SHA is ambiguous" })],
  ];
  for (const [suffix, badCarrier, commitResolution] of cases) {
    const github = createGitHubMock({
      baseEpoch: epoch,
      issueComments: [generationA, badCarrier, generationB],
      reactionsByCommentId: new Map([
        ["101", [reaction({ id: 610, created_at: "2026-08-25T08:11:00Z" })]],
        ["102", [reaction({ id: 611, created_at: "2026-08-25T08:13:00Z" })]],
      ]),
      commitResolution,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `base-epoch-direct-gap-${suffix}-activity`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.equal(result.report.counts.indeterminate, 2, suffix);
    assert.match(result.report.reason, /earlier request 101.*newer request 102/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("a superseded edited malformed error still blocks its historical activity interval", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const editedMalformed = cleanIssueComment(HEAD, {
    id: 201,
    body: "Codex Review: Didn't find any major issues.",
    created_at: "2026-08-25T08:00:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    issueComments: [generationA, editedMalformed, generationB],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 620, created_at: "2026-08-25T08:01:00Z" })]],
      ["102", [reaction({ id: 621, created_at: "2026-08-25T08:03:00Z" })]],
    ]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "edited-malformed-superseded-but-gap-live",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.equal(result.report.counts.indeterminate, 2);
  assert.match(result.report.reason, /earlier request 101.*newer request 102/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a pre-generation edited clean is neither generation clean nor finding supersession", async (context) => {
  const generation = workflowRequest({
    id: 101,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const editedClean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const pendingGitHub = createGitHubMock({
    issueComments: [editedClean, generation],
  });
  const pendingEnvironment = runtimeEnvironment(context, {
    suffix: "pre-generation-edited-clean-not-generation-clean",
  });
  const { result: pending } = await runGate(pendingEnvironment, pendingGitHub);
  assert.equal(pending.exitCode, 1);
  assert.equal(pending.report.gateOutcome, "pending");
  assert.equal(pending.report.recoveryCode, "request_clean_generation");
  assert.equal(pendingGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const findingGitHub = createGitHubMock({
    issueComments: [editedClean, generation],
    reviews: [findingReview(HEAD, {
      id: 401,
      submitted_at: "2026-08-25T07:59:00Z",
    })],
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "pre-generation-edited-clean-not-finding-supersession",
  });
  const { result: finding } = await runGate(findingEnvironment, findingGitHub);
  assert.equal(finding.exitCode, 1);
  assert.equal(finding.report.gateOutcome, "failure");
  assert.equal(finding.report.recoveryCode, "fix_findings");
  assert.equal(finding.report.counts.unresolved, 1);
  assert.equal(finding.report.counts.resolved, 0);
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("GraphQL lastEditedAt makes same-second request history physical-only", async (context) => {
  const sameSecondEdit = "2026-08-25T08:02:00.500Z";
  const editedAwayCases = [
    ["actions", workflowRequest({
      id: 102,
      body: "The request was edited away",
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
      last_edited_at: sameSecondEdit,
      graphql_updated_at: sameSecondEdit,
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
    })],
    ["other-app-bot", workflowRequest({
      id: 102,
      body: `Forged diagnostic\n\n<!-- ${V2_STICKY_MARKER} -->`,
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
      last_edited_at: sameSecondEdit,
      graphql_updated_at: sameSecondEdit,
      html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
      user: { login: "other-app[bot]", type: "Bot" },
      app: { slug: "other-app" },
    })],
  ];
  for (const [suffix, editedAway] of editedAwayCases) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), editedAway],
      reactionsByCommentId: new Map([["101", [reaction({
        id: 660,
        created_at: "2026-08-25T08:01:00Z",
      })]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `same-second-edited-away-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.equal(result.report.requiresReplacementPr, false, suffix);
    assert.match(result.report.reason, /unobservable prior body history|newer request 102/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }

  const editedCanonical = workflowRequest({
    last_edited_at: "2026-08-25T08:00:00.500Z",
    graphql_updated_at: "2026-08-25T08:00:00.500Z",
  });
  const canonicalGitHub = createGitHubMock({
    issueComments: [editedCanonical],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const canonicalEnvironment = runtimeEnvironment(context, {
    suffix: "same-second-edited-canonical-request",
  });
  const { result: canonical } = await runGate(canonicalEnvironment, canonicalGitHub);
  assert.equal(canonical.exitCode, 1);
  assert.equal(canonical.report.gateOutcome, "pending");
  assert.equal(canonical.report.requiresReplacementPr, false);
  assert.match(canonical.report.reason, /invalid binding/iu);
  assert.equal(hasRequestReactionGraphQlCall(canonicalGitHub, 101), false);
});

test("a same-second edited provider terminal has no positive or superseding authority", async (context) => {
  const generation = workflowRequest();
  const editedClean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    last_edited_at: "2026-08-25T08:01:00.500Z",
    graphql_updated_at: "2026-08-25T08:01:00.500Z",
  });
  const github = createGitHubMock({
    issueComments: [generation, editedClean],
    reviews: [findingReview(HEAD, {
      id: 401,
      submitted_at: "2026-08-25T08:00:30Z",
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "same-second-edited-provider-clean",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.equal(result.report.counts.unresolved, 1);
  assert.equal(result.report.counts.resolved, 0);
  assert.match(result.report.reason, /edited Codex clean|evidence warning/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("observed issue-comment edit metadata cannot disappear during reconciliation", async (context) => {
  const edited = genericComment(102);
  edited.last_edited_at = "2026-08-25T08:00:00.500Z";
  edited.graphql_updated_at = "2026-08-25T08:00:00.500Z";
  const unedited = genericComment(102);
  unedited.last_edited_at = null;
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [workflowRequest(), edited],
      [workflowRequest(), unedited],
      [workflowRequest(), unedited],
      [workflowRequest(), unedited],
      [workflowRequest(), unedited],
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "issue-comment-edit-metadata-latch",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(
    result.report.reason,
    /(?:edit metadata.*102.*disappeared|REST and GraphQL issue-comment metadata did not match for 102|Previously observed graphql issue-comment 102 changed)/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an updatedAt edit proof cannot roll back to an unedited snapshot", async (context) => {
  const edited = genericComment(102);
  edited.updated_at = "2026-08-25T07:00:01Z";
  edited.last_edited_at = null;
  const unedited = genericComment(102);
  unedited.last_edited_at = null;
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [workflowRequest(), edited],
      [workflowRequest(), unedited],
      [workflowRequest(), unedited],
      [workflowRequest(), unedited],
      [workflowRequest(), unedited],
    ],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "issue-comment-updated-at-edit-latch",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(
    result.report.reason,
    /(?:edit metadata.*102.*(?:disappeared|moved backwards)|rest issue-comment 102 changed)/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("older-request eyes block a later gap and finding supersession across requests", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const generationC = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const reactionsByCommentId = new Map([
    ["101", [
      reaction({ id: 630, created_at: "2026-08-25T08:00:30Z" }),
      reaction({ id: 631, content: "eyes", created_at: "2026-08-25T08:03:00Z" }),
    ]],
    ["102", [reaction({ id: 632, created_at: "2026-08-25T08:02:00Z" })]],
    ["103", [reaction({ id: 633, created_at: "2026-08-25T08:05:00Z" })]],
  ]);
  const gapGitHub = createGitHubMock({
    issueComments: [generationA, generationB, generationC],
    reactionsByCommentId,
  });
  const gapEnvironment = runtimeEnvironment(context, {
    suffix: "cross-request-eyes-block-later-gap",
  });
  const { result: gap } = await runGate(gapEnvironment, gapGitHub);
  assert.equal(gap.exitCode, 1);
  assert.equal(gap.report.gateOutcome, "pending");
  assert.equal(gap.report.recoveryCode, "request_clean_generation");
  assert.match(gap.report.reason, /earlier request 102.*newer request 103/iu);
  assert.equal(gapGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const findingGitHub = createGitHubMock({
    issueComments: [generationA, generationB, generationC],
    reviews: [findingReview(HEAD, {
      id: 401,
      submitted_at: "2026-08-25T08:02:30Z",
    })],
    reactionsByCommentId,
  });
  const findingEnvironment = runtimeEnvironment(context, {
    suffix: "cross-request-eyes-block-finding-supersession",
  });
  const { result: finding } = await runGate(findingEnvironment, findingGitHub);
  assert.equal(finding.exitCode, 1);
  assert.equal(finding.report.gateOutcome, "failure");
  assert.equal(finding.report.counts.unresolved, 1);
  assert.equal(finding.report.counts.resolved, 0);
  assert.equal(findingGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("clean selection falls back only to a qualifying later provider candidate", async (context) => {
  const oldFinding = findingReview(HEAD, {
    id: 401,
    submitted_at: "2026-08-25T07:59:00Z",
  });
  const generation = workflowRequest({ id: 101 });
  const reactionsByCommentId = new Map([["101", [
    reaction({ id: 640, created_at: "2026-08-25T08:01:00Z" }),
    reaction({ id: 641, content: "eyes", created_at: "2026-08-25T08:01:30Z" }),
  ]]]);
  const providerClean = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const qualifyingGitHub = createGitHubMock({
    issueComments: [generation, providerClean],
    reviews: [oldFinding],
    reactionsByCommentId,
  });
  const qualifyingEnvironment = runtimeEnvironment(context, {
    suffix: "fallback-to-qualifying-provider-clean",
  });
  const { result: qualifying } = await runGate(
    qualifyingEnvironment,
    qualifyingGitHub,
  );
  assert.equal(qualifying.exitCode, 0);
  assert.equal(qualifying.report.gateOutcome, "success");
  assert.equal(qualifying.report.counts.unresolved, 0);
  assert.equal(qualifying.report.counts.resolved, 1);
  assert.match(qualifying.report.reason, /issue-comment 201/u);

  const editedFallback = cleanIssueComment(HEAD, {
    id: 201,
    created_at: "2026-08-25T07:58:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const nonqualifyingGitHub = createGitHubMock({
    issueComments: [editedFallback, generation],
    reviews: [oldFinding],
    reactionsByCommentId,
  });
  const nonqualifyingEnvironment = runtimeEnvironment(context, {
    suffix: "edited-provider-fallback-is-not-qualifying",
  });
  const { result: nonqualifying } = await runGate(
    nonqualifyingEnvironment,
    nonqualifyingGitHub,
  );
  assert.equal(nonqualifying.exitCode, 1);
  assert.equal(nonqualifying.report.gateOutcome, "failure");
  assert.equal(nonqualifying.report.counts.unresolved, 1);
  assert.equal(nonqualifying.report.counts.resolved, 0);
  assert.equal(nonqualifyingGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("finding supersession preserves changing official reaction history before fallback", async (context) => {
  const finding = findingReview(HEAD, {
    id: 402,
    submitted_at: "2026-08-25T07:59:00Z",
  });
  const priorRequest = workflowRequest({
    id: 101,
    created_at: "2026-08-25T07:57:00Z",
    updated_at: "2026-08-25T07:57:00Z",
  });
  const canonicalRequest = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const priorPlusOne = reaction({
    id: 640,
    created_at: "2026-08-25T07:58:00Z",
  });
  const priorEyes = reaction({
    id: 641,
    content: "eyes",
    created_at: "2026-08-25T07:58:30Z",
  });
  const directPlusOne = reaction({
    id: 642,
    created_at: "2026-08-25T08:01:00Z",
  });
  const earlierEyes = reaction({
    id: 643,
    content: "eyes",
    created_at: "2026-08-25T08:01:30Z",
  });
  const providerClean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const github = createGitHubMock({
    issueComments: [priorRequest, canonicalRequest, providerClean],
    reviews: [finding],
    reactionsByCommentId: new Map([["102", [directPlusOne, earlierEyes]]]),
    reactionSnapshotsByCommentId: new Map([["101", [
      [priorPlusOne, priorEyes],
      [priorPlusOne],
      [priorPlusOne],
    ]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "finding-supersession-reaction-history-churn",
  });
  const { result } = await runGate(environment, github, { stabilityWindowMs: 1000 });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(
    result.report.reason,
    /Previously observed reaction-rest:101 issue-comment 641 disappeared/u,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("same-run request siblings preserve every physical generation gap", async (context) => {
  const siblingA = workflowRequest({ id: 101 });
  const siblingB = workflowRequest({
    id: 102,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    issueComments: [siblingA, siblingB],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 512,
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "same-run-physical-gap" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.match(result.report.reason, /earlier request 101.*newer request 102/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a globally duplicated reaction identity cannot authorize the latest generation", async (context) => {
  const generationA = workflowRequest({ id: 101 });
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    issueComments: [
      generationA,
      cleanIssueComment(OLD_HEAD, {
        id: 202,
        created_at: "2026-08-25T08:01:00Z",
        updated_at: "2026-08-25T08:01:00Z",
      }),
      generationB,
    ],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 513, created_at: "2026-08-25T08:01:30Z" })]],
      ["102", [reaction({ id: 513, created_at: "2026-08-25T08:03:00Z" })]],
    ]),
  });
  const environment = runtimeEnvironment(context, { suffix: "global-reaction-id-duplicate" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /repeated official Codex identity 513/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("short Reviewed commit is accepted only through GitHub unambiguous resolution", async (context) => {
  const request = ordinaryRequest();
  const short = HEAD.slice(0, 10);
  const terminal = cleanIssueComment(short, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const requestAcknowledgement = new Map([[String(request.id), [reaction({
    content: "eyes",
    created_at: "2026-08-25T08:01:00Z",
  })]]]);
  const github = createGitHubMock({
    issueComments: [request, terminal],
    reactionsByCommentId: requestAcknowledgement,
  });
  const environment = runtimeEnvironment(context, { suffix: "short-resolved" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success");
  assert.ok(github.calls.some((call) => call.path.endsWith(`/commits/${short}`)));

  const ambiguousGitHub = createGitHubMock({
    issueComments: [request, terminal],
    reactionsByCommentId: requestAcknowledgement,
    commitResolution: () => ({ status: 422, message: "short SHA is ambiguous" }),
  });
  const ambiguousEnvironment = runtimeEnvironment(context, { suffix: "short-ambiguous" });
  const { result: ambiguous } = await runGate(ambiguousEnvironment, ambiguousGitHub);
  assert.equal(ambiguous.report.gateOutcome, "pending");
  assert.equal(ambiguous.report.recoveryCode, "request_clean_generation");
  assert.equal(ambiguous.report.counts.indeterminate > 0, true);

  const redirectedRef = NEXT_HEAD.slice(0, 10);
  const redirectedTerminal = cleanIssueComment(redirectedRef, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const redirectedGitHub = createGitHubMock({
    issueComments: [request, redirectedTerminal],
    reactionsByCommentId: requestAcknowledgement,
    commitResolution: () => ({ data: { sha: HEAD } }),
  });
  const redirectedEnvironment = runtimeEnvironment(context, {
    suffix: "short-branch-tag-redirect",
  });
  const { result: redirected } = await runGate(redirectedEnvironment, redirectedGitHub);
  assert.equal(redirected.report.gateOutcome, "pending");
  assert.equal(redirected.report.recoveryCode, "request_clean_generation");
  assert.equal(redirected.report.counts.indeterminate > 0, true);
  assert.equal(
    redirectedGitHub.calls.some((call) =>
      call.path.endsWith(`/commits/${redirectedRef}`)),
    true,
  );
});

test("approved review short commit also requires GitHub resolution and native commit agreement", async (context) => {
  const short = HEAD.slice(0, 10);
  const request = ordinaryRequest();
  const requestAcknowledgement = new Map([[String(request.id), [reaction({
    content: "eyes",
    created_at: "2026-08-25T08:01:00Z",
  })]]]);
  const resolvedGitHub = createGitHubMock({
    issueComments: [request],
    reviews: [approvedReview(short)],
    reactionsByCommentId: requestAcknowledgement,
  });
  const resolvedEnvironment = runtimeEnvironment(context, { suffix: "approved-short" });
  const { result: resolved } = await runGate(resolvedEnvironment, resolvedGitHub);
  assert.equal(resolved.report.gateOutcome, "success");
  assert.ok(resolvedGitHub.calls.some((call) => call.path.endsWith(`/commits/${short}`)));

  const hiddenRef = OLD_HEAD.slice(0, 10);
  const wrappedReview = approvedReview(short);
  wrappedReview.body = `<!-- metadata \`${hiddenRef}\` -->\n${wrappedReview.body}\n<!-- footer \`${hiddenRef}\` -->`;
  const wrappedGitHub = createGitHubMock({
    issueComments: [request],
    reviews: [wrappedReview],
    reactionsByCommentId: requestAcknowledgement,
  });
  const { result: wrapped } = await runGate(runtimeEnvironment(context, {
    suffix: "approved-short-hidden-refs",
  }), wrappedGitHub);
  assert.equal(wrapped.report.gateOutcome, "success");
  assert.ok(wrappedGitHub.calls.some((call) => call.path.endsWith(`/commits/${short}`)));
  assert.equal(wrappedGitHub.calls.some((call) => call.path.endsWith(`/commits/${hiddenRef}`)), false);

  const wrongVisibleReview = approvedReview(hiddenRef);
  wrongVisibleReview.body = `<!-- \`${short}\` -->${wrongVisibleReview.body}<!-- tail -->`;
  const wrongVisibleGitHub = createGitHubMock({
    issueComments: [request],
    reviews: [wrongVisibleReview],
    reactionsByCommentId: requestAcknowledgement,
  });
  const { result: wrongVisible } = await runGate(runtimeEnvironment(context, {
    suffix: "approved-wrong-visible-ref",
  }), wrongVisibleGitHub);
  assert.notEqual(wrongVisible.report.gateOutcome, "success");
  assert.equal(wrongVisibleGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const ambiguousGitHub = createGitHubMock({
    issueComments: [request],
    reviews: [approvedReview(short)],
    reactionsByCommentId: requestAcknowledgement,
    commitResolution: () => ({ status: 422, message: "short SHA is ambiguous" }),
  });
  const ambiguousEnvironment = runtimeEnvironment(context, {
    suffix: "approved-short-ambiguous",
  });
  const { result: ambiguous } = await runGate(ambiguousEnvironment, ambiguousGitHub);
  assert.equal(ambiguous.report.gateOutcome, "pending");
  assert.equal(ambiguous.report.recoveryCode, "request_clean_generation");
  assert.equal(ambiguous.report.counts.indeterminate > 0, true);
});

test("same-head finding remains blocking after clean from the same generation", async (context) => {
  const github = createGitHubMock({
    issueComments: [
      ordinaryRequest(),
      cleanIssueComment(HEAD, {
        created_at: "2026-08-25T08:06:00Z",
        updated_at: "2026-08-25T08:06:00Z",
      }),
    ],
    reviews: [findingReview(HEAD, { submitted_at: "2026-08-25T08:05:00Z" })],
  });
  const environment = runtimeEnvironment(context);
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.deepEqual(result.report.counts, {
    unresolved: 1,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(github.statusWrites, []);
});

test("finding supersession requires a strictly newer authorized generation and request-bound clean", async (context) => {
  const first = ordinaryRequest({ id: 101 });
  const second = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const clean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const github = createGitHubMock({
    issueComments: [first, second, clean],
    reviews: [findingReview(HEAD, { submitted_at: "2026-08-25T08:05:00Z" })],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 550,
      created_at: "2026-08-25T08:15:30Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "superseded" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(result.report.counts, {
    unresolved: 0,
    resolved: 1,
    historical: 0,
    indeterminate: 0,
  });

  const noCleanGitHub = createGitHubMock({
    issueComments: [first, second],
    reviews: [findingReview(HEAD, { submitted_at: "2026-08-25T08:05:00Z" })],
  });
  const noCleanEnvironment = runtimeEnvironment(context, { suffix: "not-superseded" });
  const { result: noClean } = await runGate(noCleanEnvironment, noCleanGitHub);
  assert.equal(noClean.report.gateOutcome, "failure");
  assert.equal(noClean.report.counts.unresolved, 1);
});

test("a strict later generation can supersede an older cross-channel timestamp ambiguity", async (context) => {
  const laterGeneration = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const laterClean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const github = createGitHubMock({
    issueComments: [
      ordinaryRequest(),
      findingIssueComment(HEAD, {
        created_at: "2026-08-25T08:05:00.100Z",
        updated_at: "2026-08-25T08:05:00.100Z",
      }),
      laterGeneration,
      laterClean,
    ],
    reviews: [findingReview(HEAD, { submitted_at: "2026-08-25T08:05:00.900Z" })],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 551,
      created_at: "2026-08-25T08:15:30Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "old-channel-conflict" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(result.report.counts, {
    unresolved: 0,
    resolved: 2,
    historical: 0,
    indeterminate: 1,
  });
});

test("a current cross-channel timestamp ambiguity cannot publish success", async (context) => {
  const issueClean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:05:00.100Z",
    updated_at: "2026-08-25T08:05:00.100Z",
  });
  const reviewClean = approvedReview(HEAD, {
    submitted_at: "2026-08-25T08:05:00.900Z",
  });
  const github = createGitHubMock({
    issueComments: [ordinaryRequest(), issueClean],
    reviews: [reviewClean],
  });
  const environment = runtimeEnvironment(context, { suffix: "current-channel-conflict" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.equal(result.report.counts.indeterminate, 1);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("historical findings are counted without being silently treated as current", async (context) => {
  const request = ordinaryRequest();
  const github = createGitHubMock({
    issueComments: [
      request,
      cleanIssueComment(HEAD, {
        created_at: "2026-08-25T08:10:00Z",
        updated_at: "2026-08-25T08:10:00Z",
      }),
    ],
    reviews: [findingReview(OLD_HEAD, { submitted_at: "2026-08-25T08:05:00Z" })],
    reactionsByCommentId: new Map([[String(request.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context);
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.counts.historical, 1);
  assert.match(
    readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8"),
    /1 historical/u,
  );
});

test("malformed provider terminal evidence is indeterminate and cannot pass", async (context) => {
  const malformed = cleanIssueComment(HEAD, {
    body: "Codex Review: Didn't find any major issues.",
  });
  const github = createGitHubMock({ issueComments: [ordinaryRequest(), malformed] });
  const environment = runtimeEnvironment(context);
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "request_clean_generation");
  assert.equal(result.report.counts.indeterminate > 0, true);
});

test("PR 50 boundary-comment evidence preserves finding gates without Action thread inventory", async (context) => {
  const oldNativeFinding = findingReview(OLD_HEAD, {
    id: 5607082812,
    body: [
      "<!-- codex-code-review-finding:v1 -->",
      "",
      "",
      "### 💡 Codex Review",
      "",
      `https://github.com/${REPOSITORY}/blob/${OLD_HEAD}/src/main.rs#L4582`,
      "A historical finding from the older reviewed head.",
    ].join("\n"),
    submitted_at: "2026-08-25T08:05:00Z",
  });
  const request = workflowRequest({
    id: 6329051019,
    body: canonicalRequestBody(HEAD, {
      baseSha: BASE,
      baseRef: "main",
      runId: "123",
    }),
    user: HUMAN,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const clean = cleanIssueComment(HEAD, {
    id: 6329108860,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const makeGitHub = ({
    review = oldNativeFinding,
    cleanComment = clean,
    threads = [
      reviewThread({ id: "PRRT_pr50_resolved_1", isResolved: true }),
      reviewThread({ id: "PRRT_pr50_resolved_2", isResolved: true }),
    ],
  } = {}) => createGitHubMock({
    issueComments: [request, cleanComment],
    reviews: [review],
    reviewThreads: threads,
    selfVerifierRun: verifierSelfRun({ created_at: "2026-08-25T08:09:00Z" }),
  });
  const environmentFor = (suffix) => runtimeEnvironment(context, {
    suffix: `pr50-boundary-comment-${suffix}`,
  });

  const positiveGitHub = makeGitHub();
  const { result: positive } = await runGate(
    environmentFor("resolved"),
    positiveGitHub,
  );
  assert.equal(positive.report.gateOutcome, "success", positive.report.reason);
  assert.equal(positive.report.counts.indeterminate, 0);
  assert.equal(positive.report.reviewThreads.status, "not_read");
  assert.equal(positive.report.reviewThreads.unresolved, "unknown");
  assert.equal(positive.report.reviewThreads.resolved, "unknown");
  assert.equal(positive.report.counts.historical, 1);

  const unresolvedGitHub = makeGitHub({
    threads: [reviewThread({ id: "PRRT_pr50_unresolved", isResolved: false })],
  });
  const { result: unresolved } = await runGate(
    environmentFor("unresolved-thread"),
    unresolvedGitHub,
  );
  assert.equal(unresolved.report.gateOutcome, "success", unresolved.report.reason);
  assert.equal(unresolved.report.reviewThreads.status, "not_read");
  assert.equal(unresolved.report.reviewThreads.unresolved, "unknown");
  assert.equal(unresolvedGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const liveFinding = findingReview(HEAD, {
    id: 5607082813,
    body: oldNativeFinding.body.replaceAll(OLD_HEAD, HEAD),
    submitted_at: "2026-08-25T08:12:00Z",
  });
  const liveFindingGitHub = makeGitHub({ review: liveFinding });
  const { result: liveFindingResult } = await runGate(
    environmentFor("live-finding"),
    liveFindingGitHub,
  );
  assert.equal(liveFindingResult.report.gateOutcome, "failure");
  assert.equal(liveFindingResult.report.counts.unresolved, 1);

  const wrongShaClean = cleanIssueComment("b".repeat(40), {
    id: 6329108861,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const wrongShaGitHub = makeGitHub({ cleanComment: wrongShaClean });
  const { result: wrongSha } = await runGate(
    environmentFor("wrong-visible-sha"),
    wrongShaGitHub,
  );
  assert.equal(wrongSha.report.gateOutcome, "pending");
  assert.equal(wrongShaGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("older malformed and provider-identity errors become historical after a strict clean generation", async (context) => {
  const malformed = cleanIssueComment(HEAD, {
    id: 201,
    body: "Codex Review: Didn't find any major issues.",
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const invalidProvider = cleanIssueComment(HEAD, {
    id: 202,
    performed_via_github_app: { slug: "wrong-provider" },
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const generation = ordinaryRequest({
    id: 103,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const clean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const github = createGitHubMock({
    issueComments: [malformed, invalidProvider, generation, clean],
    reactionsByCommentId: new Map([[String(generation.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:12:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "historical-malformed" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.counts.indeterminate, 2);
});

test("invalid provider provenance remains activity in the generation quiet window", async (context) => {
  const generationA = workflowRequest();
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const cases = [
    ["official-login-wrong-app-comment", {
      issueComments: [cleanIssueComment(HEAD, {
        id: 201,
        performed_via_github_app: { slug: "wrong-provider" },
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:30Z",
      })],
      reviews: [],
    }],
    ["secondary-official-app-signal-comment", {
      issueComments: [cleanIssueComment(HEAD, {
        id: 201,
        user: { login: "wrong-provider[bot]", type: "Bot" },
        app: { slug: "wrong-provider" },
        performed_via_github_app: CODEX_APP,
        created_at: "2026-08-25T08:01:30Z",
        updated_at: "2026-08-25T08:01:30Z",
      })],
      reviews: [],
    }],
    ["official-app-signal-review", {
      issueComments: [],
      reviews: [findingReview(HEAD, {
        id: 401,
        user: { login: "wrong-provider[bot]", type: "Bot" },
        app: CODEX_APP,
        submitted_at: "2026-08-25T08:01:30Z",
      })],
    }],
  ];
  for (const [suffix, carrier] of cases) {
    const github = createGitHubMock({
      issueComments: [generationA, ...carrier.issueComments, generationB],
      reviews: carrier.reviews,
      reactionsByCommentId: new Map([
        ["101", [reaction({ id: 670, created_at: "2026-08-25T08:01:00Z" })]],
        ["102", [reaction({ id: 671, created_at: "2026-08-25T08:03:00Z" })]],
      ]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `invalid-provider-quiet-window-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.equal(result.report.counts.indeterminate, 2, suffix);
    assert.match(result.report.reason, /earlier request 101.*newer request 102/iu, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("old-head malformed review errors can recover but current-generation provider errors cannot pass", async (context) => {
  const oldHeadMalformed = findingReview(OLD_HEAD, {
    id: 400,
    body: "Unrecognized terminal review body",
    submitted_at: "2026-08-25T08:01:00Z",
  });
  const oldHeadInvalidProvider = findingReview(OLD_HEAD, {
    id: 401,
    performed_via_github_app: { slug: "wrong-provider" },
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const generation = ordinaryRequest({
    id: 103,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const clean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const recoveredGitHub = createGitHubMock({
    issueComments: [generation, clean],
    reviews: [oldHeadMalformed, oldHeadInvalidProvider],
    reactionsByCommentId: new Map([[String(generation.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:12:00Z",
    })]]]),
  });
  const recoveredEnvironment = runtimeEnvironment(context, {
    suffix: "old-head-malformed-recovered",
  });
  const { result: recovered } = await runGate(recoveredEnvironment, recoveredGitHub);
  assert.equal(recovered.report.gateOutcome, "success");
  assert.equal(recovered.report.counts.indeterminate, 2);

  const currentGenerationError = cleanIssueComment(HEAD, {
    id: 204,
    performed_via_github_app: { slug: "wrong-provider" },
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
  });
  const blockedGitHub = createGitHubMock({
    issueComments: [generation, currentGenerationError, clean],
  });
  const blockedEnvironment = runtimeEnvironment(context, {
    suffix: "current-generation-provider-error",
  });
  const { result: blocked } = await runGate(blockedEnvironment, blockedGitHub);
  assert.equal(blocked.report.gateOutcome, "pending");
  assert.equal(blocked.report.recoveryCode, "request_clean_generation");
  assert.equal(blocked.report.counts.indeterminate, 1);
});

test("later eyes or progress prevents a clean from superseding an older finding", async (context) => {
  const generation = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const clean = cleanIssueComment(HEAD, {
    id: 203,
    created_at: "2026-08-25T08:15:00Z",
    updated_at: "2026-08-25T08:15:00Z",
  });
  const finding = findingReview(HEAD, { submitted_at: "2026-08-25T08:05:00Z" });

  const eyesGitHub = createGitHubMock({
    issueComments: [generation, clean],
    reviews: [finding],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 502,
      content: "eyes",
      created_at: "2026-08-25T08:16:00Z",
    })]]]),
  });
  const eyesEnvironment = runtimeEnvironment(context, { suffix: "supersession-eyes" });
  const { result: eyesResult } = await runGate(eyesEnvironment, eyesGitHub);
  assert.equal(eyesResult.report.gateOutcome, "failure");
  assert.equal(eyesResult.report.counts.unresolved, 1);
  assert.equal(eyesResult.report.counts.resolved, 0);

  const ordinaryGeneration = ordinaryRequest({
    id: 103,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const ordinaryEyesGitHub = createGitHubMock({
    issueComments: [ordinaryGeneration, clean],
    reviews: [finding],
    reactionsByCommentId: new Map([[String(ordinaryGeneration.id), [reaction({
      id: 503,
      content: "eyes",
      created_at: "2026-08-25T08:16:00Z",
    })]]]),
  });
  const ordinaryEyesEnvironment = runtimeEnvironment(context, {
    suffix: "ordinary-supersession-eyes",
  });
  const { result: ordinaryEyesResult } = await runGate(
    ordinaryEyesEnvironment,
    ordinaryEyesGitHub,
  );
  assert.equal(ordinaryEyesResult.report.gateOutcome, "failure");
  assert.equal(ordinaryEyesResult.report.recoveryCode, "fix_findings");
  assert.equal(ordinaryEyesResult.report.counts.unresolved, 1);
  assert.equal(ordinaryEyesResult.report.counts.resolved, 0);

  const progressGitHub = createGitHubMock({
    issueComments: [generation, clean, progressIssueComment()],
    reviews: [finding],
  });
  const progressEnvironment = runtimeEnvironment(context, { suffix: "supersession-progress" });
  const { result: progressResult } = await runGate(progressEnvironment, progressGitHub);
  assert.equal(progressResult.report.gateOutcome, "failure");
  assert.equal(progressResult.report.counts.unresolved, 1);
  assert.equal(progressResult.report.counts.resolved, 0);
});

test("exact-refetch drift and continuously changing clean snapshots remain unhealthy pending", async (context) => {
  const request = ordinaryRequest();
  const clean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const refetchGitHub = createGitHubMock({
    issueComments: [request, clean],
    commentRefetchMutator: (comment) => comment.id === clean.id
      ? { ...comment, body: `${comment.body}\nchanged` }
      : comment,
  });
  const refetchEnvironment = runtimeEnvironment(context, { suffix: "refetch-drift" });
  const { result: refetch } = await runGate(refetchEnvironment, refetchGitHub, {
    stabilityWindowMs: 3,
  });
  assert.equal(refetch.exitCode, 1);
  assert.equal(refetch.report.executionHealth, "unhealthy");
  assert.equal(refetch.report.gateOutcome, "pending");
  assert.equal(refetch.report.recoveryCode, "wait_then_reconcile");

  const changing = [1, 2, 3, 4].map((id) => [
    request,
    cleanIssueComment(HEAD, {
      id: 300 + id,
      created_at: `2026-08-25T08:0${id + 1}:00Z`,
      updated_at: `2026-08-25T08:0${id + 1}:00Z`,
    }),
  ]);
  const changingGitHub = createGitHubMock({ issueCommentSnapshots: changing });
  const changingEnvironment = runtimeEnvironment(context, { suffix: "changing-clean" });
  const { result: unstable } = await runGate(changingEnvironment, changingGitHub, {
    stabilityWindowMs: 3,
  });
  assert.equal(unstable.exitCode, 1);
  assert.equal(unstable.report.recoveryCode, "wait_then_reconcile");
  assert.equal(changingGitHub.statusWrites.some(({ state }) => state === "success"), false);
});

test("snapshot closing reread catches late reviews, reactions, and provider edits", async (context) => {
  const request = ordinaryRequest();
  const clean = cleanIssueComment(HEAD, {
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
  });
  const cases = [
    {
      suffix: "closing-late-finding-review",
      github: createGitHubMock({
        issueComments: [request, clean],
        reviewSnapshots: [[], [findingReview(HEAD, {
          submitted_at: "2026-08-25T08:03:00Z",
        })]],
      }),
    },
    {
      suffix: "closing-later-eyes",
      github: createGitHubMock({
        issueComments: [request, clean],
        reactionSnapshotsByCommentId: new Map([[String(request.id), [[], [reaction({
          content: "eyes",
          created_at: "2026-08-25T08:03:00Z",
        })]]]]),
      }),
    },
    {
      suffix: "closing-provider-comment-edit",
      github: createGitHubMock({
        issueCommentSnapshots: [
          [request, clean],
          [request, {
            ...clean,
            body: `${clean.body}\n\nLate provider edit`,
            updated_at: "2026-08-25T08:03:00Z",
          }],
        ],
      }),
    },
  ];

  for (const { suffix, github } of cases) {
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github, { stabilityWindowMs: 1 });
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("official review summary comments are diagnostic-only and threads are not inventoried", async (context) => {
  const summaries = [
    ["completed-current-head", officialReviewSummaryComment({ id: 290 })],
    ["unknown-status-missing-sha", officialReviewSummaryComment({
      id: 291,
      status: "Unknown status",
      reviewedSha: "",
    })],
    ["ambiguous-short-sha", officialReviewSummaryComment({
      id: 292,
      reviewedSha: HEAD.slice(0, 7),
    })],
    ["malformed-table-and-footer", officialReviewSummaryComment({
      id: 293,
      body: [
        CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER,
        "",
        "Status: maybe-complete",
        "| malformed table without a separator",
        "Reviewed commit: `not-a-sha`",
      ].join("\n"),
    })],
  ];

  for (const [suffix, summary] of summaries) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), summary, cleanIssueComment(HEAD)],
      reviewThreads: [reviewThread({
        id: `PRRT_official_summary_${summary.id}`,
        isResolved: true,
      })],
      commitResolution: () => ({ status: 422, message: "short SHA is ambiguous" }),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `official-summary-diagnostic-only-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.report.counts.indeterminate, 0, suffix);
    assert.equal(result.report.reviewThreads.status, "not_read", suffix);
    assert.equal(result.report.reviewThreads.unresolved, "unknown", suffix);
    assert.equal(result.report.reviewThreads.resolved, "unknown", suffix);
    assert.equal(
      github.calls.some(({ method, path }) =>
        method === "GET" && path === `/repos/${REPOSITORY}/issues/comments/${summary.id}`
      ),
      false,
      `${suffix}: summary comment was directly refetched`,
    );
    assert.equal(hasRequestReactionGraphQlCall(github, summary.id), false, suffix);
    assert.equal(
      github.calls.some(({ path }) => path.startsWith(`/repos/${REPOSITORY}/commits/`)),
      false,
      `${suffix}: summary SHA was resolved as a commit`,
    );
  }
});

test("a completed official summary without a terminal clean remains pending", async (context) => {
  const summary = officialReviewSummaryComment({
    id: 294,
    status: "Completed",
    reviewedSha: HEAD,
  });
  const github = createGitHubMock({ issueComments: [workflowRequest(), summary] });
  const environment = runtimeEnvironment(context, {
    suffix: "official-summary-is-not-a-clean",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.notEqual(result.report.recoveryCode, "none");
  assert.equal(result.report.counts.unresolved, 0);
  assert.equal(result.report.counts.indeterminate, 0);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  assert.equal(
    github.calls.some(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/comments/${summary.id}`
    ),
    false,
  );
});

test("native review completion passes without a manual request after repeated exact snapshots", async (context) => {
  // Replay captured identity/types; the scenario owns its body, URL and clock.
  const identity = JSON.parse(readFileSync(new URL(
    "./fixtures/native-completion-identity.json", import.meta.url,
  ), "utf8")).node;
  const summary = nativeReviewCompletionComment({
    id: Number(identity.databaseId), node_id: identity.id,
    user: { ...CODEX_BOT, id: CODEX_BOT_DATABASE_ID, node_id: identity.author.id },
    updated_at: "2026-08-25T08:02:00Z",
  });
  for (const existingRequest of [false, true]) {
    const github = createGitHubMock({ issueComments: [
      ...(existingRequest ? [workflowRequest()] : []), summary,
    ], nativeCompletionResponseMutator: (node) => ({ ...node, ...identity }) });
    const { result } = await runGate(runtimeEnvironment(context), github);
    assert.equal(result.report.gateOutcome, "success", result.report.reason);
    assert.ok(result.report.reason.includes(`native-review-state ${summary.id}`));
    assert.deepEqual(github.requestBodies, []);
    assert.ok(github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/comments/${summary.id}`
    ).length >= 4, "each independently acquired carrier pass rereads the selected state");
  }
});

test("native review completion requires exact typed no-findings state and unique provenance", async (context) => {
  const cases = [
    ["running", { review: { status: "in_progress" } }],
    ["findings", { review: { has_any_findings: true } }],
    ["unresolved", { review: { has_unresolved_findings: true } }],
    ["unknown-findings", { review: { has_any_findings: null } }],
    ["string-boolean", { review: { has_unresolved_findings: "false" } }],
    ["old-head", { review: { commit_sha: OLD_HEAD } }],
    ["short-head", { review: { commit_sha: HEAD.slice(0, 10) } }],
    ["wrong-app", { app: { slug: "other" } }],
    ["human", { user: HUMAN }],
    ["backwards-clock", { updated_at: "2026-08-25T07:00:00Z" }],
    ["malformed-frame", { body: `${CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER}\n<!-- codex-review-state:v1 { -->` }],
    ["unknown-version", { body: nativeReviewCompletionComment().body.replace("state:v1", "state:v2") }],
    ["quoted-frame", { body: nativeReviewCompletionComment().body.replace("\n<!-- codex-review-state", "\n```\n<!-- codex-review-state") + "\n```" }],
    ["duplicate-frame", { body: nativeReviewCompletionComment().body + "\n" + nativeReviewCompletionComment().body.split("\n")[1] }],
  ];
  for (const [suffix, overrides] of cases) {
    const github = createGitHubMock({ issueComments: [nativeReviewCompletionComment(overrides)] });
    const { result } = await runGate(runtimeEnvironment(context, { suffix }), github);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
  const github = createGitHubMock({ issueComments: [
    nativeReviewCompletionComment(), nativeReviewCompletionComment({ id: 291 }),
  ] });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.notEqual(result.report.gateOutcome, "success", "competing native summaries are ambiguous");
});

test("native review completion never clears a real current-head finding or pending review", async (context) => {
  for (const [comments, reviews] of [
    [[findingIssueComment()], []], [[], [findingReview()]],
  ]) {
    const github = createGitHubMock({
      issueComments: [nativeReviewCompletionComment(), ...comments], reviews,
    });
    const { result } = await runGate(runtimeEnvironment(context), github);
    assert.equal(result.report.gateOutcome, "failure", result.report.reason);
    assert.ok(result.report.counts.unresolved > 0);
  }
  const github = createGitHubMock({
    issueComments: [nativeReviewCompletionComment()],
    reviews: [{ ...findingReview(), state: "PENDING", submitted_at: null, body: "" }],
  });
  const { result } = await runGate(runtimeEnvironment(context), github);
  assert.equal(result.report.gateOutcome, "pending");
});
