import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  V2_HARD_LIMITS,
  V2_LIMITS_PROFILES,
  V2_OUTPUT_KEYS,
  V2_REACTION_FETCH_CONCURRENCY,
  V2_RECOVERY_CODES,
  V2_STABILITY_INTERVAL_MS,
  V2_STABILITY_WINDOW_MS,
  appendV2GateSummary,
  buildV2GateReport,
  buildV2ReactionCleanArtifacts,
  buildV2StickyCommentBody,
  canonicalV2RequestComments,
  normalizeV2LimitsProfile,
  normalizeV2Operation,
  normalizeV2RequestReview,
  parseCanonicalV2ReviewRequestBody,
  runV2GateCli,
  waitForStableV2Snapshot,
} from "../packages/action/src/v2/gate-runtime.mjs";
import {
  ACTIONS_BOT,
  BASE,
  CODEX_APP,
  CODEX_BOT,
  CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER,
  CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
  DEPENDABOT,
  HEAD,
  HUMAN,
  NEXT_HEAD,
  OLD_HEAD,
  OWNER,
  PR,
  READER,
  REPO,
  REPOSITORY,
  REPO_ID,
  TEST_MERGE,
  approvedReview,
  baseRefChangedEvent,
  baseRefForcePushedEvent,
  canonicalRequestBody,
  cleanIssueComment,
  completionRuntimeFixture,
  createGitHubMock,
  deletedCommentEvent,
  findingIssueComment,
  findingReview,
  hasRequestReactionGraphQlCall,
  issueCommentEvent,
  jsonResponse,
  nativeStack,
  officialCodexAboutFooter,
  officialReviewSummaryComment,
  ordinaryRequest,
  pendingReviewFrom,
  pullRequestEvent,
  reaction,
  readOutputs,
  reviewThread,
  runGate,
  runtimeEnvironment,
  snapshot,
  verifierRun,
  verifierSelfRun,
  workflowRequest,
  workflowRunEvent,
} from "./support/v2-gate-runtime-fixtures.mjs";

test("normalizers, profiles, result vocabulary, and production constants are closed", (context) => {
  assert.equal(normalizeV2Operation(undefined), "reconcile");
  assert.equal(normalizeV2Operation("begin-review"), "begin-review");
  assert.equal(normalizeV2Operation("report-completion"), "report-completion");
  assert.throws(() => normalizeV2Operation("scan"), /reconcile, begin-review, or report-completion/u);
  assert.equal(normalizeV2RequestReview(undefined), true);
  assert.equal(normalizeV2RequestReview("TRUE"), true);
  assert.equal(normalizeV2RequestReview("false"), false);
  assert.throws(() => normalizeV2RequestReview("1"), /true or false/u);
  assert.equal(normalizeV2LimitsProfile(""), "default");
  assert.equal(normalizeV2LimitsProfile("expanded"), "expanded");
  assert.throws(() => normalizeV2LimitsProfile("custom"), /default or expanded/u);
  assert.deepEqual(V2_LIMITS_PROFILES.default, {
    maxPages: 100,
    maxObjects: 2_000,
    maxAttempts: 128,
    maxSnapshotBytes: 32 * 1024 * 1024,
    requestTimeoutMs: 10_000,
    reconcileBudgetMs: 60_000,
  });
  assert.deepEqual(V2_LIMITS_PROFILES.expanded, {
    maxPages: 500,
    maxObjects: 10_000,
    maxAttempts: 512,
    maxSnapshotBytes: 64 * 1024 * 1024,
    requestTimeoutMs: 20_000,
    reconcileBudgetMs: 300_000,
  });
  assert.deepEqual(V2_HARD_LIMITS, {
    maxPages: 1_000,
    maxObjects: 20_000,
    maxAttempts: 2_048,
    maxSnapshotBytes: 64 * 1024 * 1024,
    requestTimeoutMs: 30_000,
    reconcileBudgetMs: 720_000,
  });
  assert.equal(V2_STABILITY_INTERVAL_MS, 5_000);
  assert.equal(V2_STABILITY_WINDOW_MS, 60_000);
  assert.equal(V2_REACTION_FETCH_CONCURRENCY, 4);
  assert.deepEqual(V2_OUTPUT_KEYS, [
    "execution_health",
    "gate_outcome",
    "recovery_code",
    "retry_safe",
  ]);
  assert.deepEqual([...V2_RECOVERY_CODES].sort(), [
    "create_verifier_run",
    "fix_findings",
    "none",
    "raise_protected_limit",
    "reconcile",
    "refresh_head",
    "repair_permissions",
    "request_clean_generation",
    "retry_begin",
    "retry_reconcile",
    "unsupported_target",
    "use_expanded_limits",
    "wait_provider",
    "wait_then_reconcile",
  ]);
  assert.throws(() => buildV2GateReport({
    executionHealth: "unhealthy",
    gateOutcome: "success",
    recoveryCode: "none",
  }), /unhealthy\/success/u);
  assert.throws(() => buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    recoveryCode: "invented",
  }), /closed v2 set/u);
  assert.equal(buildV2GateReport({
    executionHealth: "unhealthy",
    gateOutcome: "pending",
    recoveryCode: "retry_begin",
  }).retrySafe, false);
  assert.equal(buildV2GateReport({
    executionHealth: "unhealthy",
    gateOutcome: "pending",
    recoveryCode: "retry_reconcile",
  }).retrySafe, true);
  const incompleteReport = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    recoveryCode: "wait_provider",
    reviewThreads: {
      status: "incomplete",
      unresolved: 1,
      resolved: 2,
      total: 3,
    },
  });
  assert.deepEqual(incompleteReport.reviewThreads, {
    status: "incomplete",
    unresolved: "unknown",
    resolved: "unknown",
    total: "unknown",
    diagnostics: [],
  });
  const incompleteEnvironment = runtimeEnvironment(context, {
    suffix: "incomplete-thread-count-normalization",
  });
  appendV2GateSummary(incompleteEnvironment.GITHUB_STEP_SUMMARY, incompleteReport, {
    prNumber: PR,
    headSha: HEAD,
  });
  const incompleteSummary = readFileSync(
    incompleteEnvironment.GITHUB_STEP_SUMMARY,
    "utf8",
  );
  assert.match(
    incompleteSummary,
    /Review threads: unknown unresolved, unknown resolved, unknown total/u,
  );
  const incompleteSticky = buildV2StickyCommentBody(incompleteReport, {
    prNumber: PR,
    headSha: HEAD,
  });
  assert.match(
    incompleteSticky,
    /Review threads: unknown unresolved, unknown resolved, unknown total\./u,
  );
  const incompleteHidden = /^<!-- (\{.*\}) -->$/mu.exec(incompleteSticky);
  assert.ok(incompleteHidden, "sticky report includes its machine-readable payload");
  assert.deepEqual(JSON.parse(incompleteHidden[1]).reviewThreads, {
    unresolved: "unknown",
    resolved: "unknown",
    total: "unknown",
    status: "incomplete",
    diagnostics: [],
  });
});

test("inline review threads are not inventoried even when the fixture exceeds page limits", async (context) => {
  const threads = Array.from({ length: 201 }, (_, index) => reviewThread({
    id: `PRRT_node_${index + 1}`,
  }));
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: threads,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-pages",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(
    [
      result.report.reviewThreads.status,
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
  const pages = github.calls.filter(({ method, path, body }) =>
    method === "POST" && path === "/graphql" &&
    body?.query?.includes("CodexReviewGateReviewThreads")
  );
  assert.equal(pages.length, 0);
});

test("unresolved outdated and human-authored review threads are delegated to GitHub rules", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: [
      reviewThread({ id: "PRRT_old", isResolved: false, isOutdated: true }),
      reviewThread({
        id: "PRRT_human",
        isResolved: false,
        path: "docs/design.md",
        url: `https://github.com/${REPOSITORY}/pull/${PR}#discussion_human`,
      }),
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-blockers",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.deepEqual(
    [
      result.report.reviewThreads.status,
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
  const reviewThreadReads = github.calls.filter(({ method, path, body }) =>
    method === "POST" && path === "/graphql" &&
    body?.query?.includes("CodexReviewGateReviewThreads")
  );
  assert.equal(reviewThreadReads.length, 0);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Inline conversations are not inventoried by this Action; GitHub's required conversation-resolution rule enforces them separately\. Gate success is not merge readiness\./u);
});

test("resolved review threads are also reported as not read, not as a verified zero", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: [
      reviewThread({ id: "PRRT_resolved", isResolved: true }),
      reviewThread({ id: "PRRT_outdated-resolved", isResolved: true, isOutdated: true }),
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-resolved-count",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.deepEqual(
    [
      result.report.reviewThreads.status,
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
});

test("trusted current-head clean with the official About footer remains gate authority", async (context) => {
  for (const [suffix, bodyLines] of [
    ["with-cta", [
      "Codex Review: Didn't find any major issues.",
      "",
      `**Reviewed commit:** \`${HEAD}\``,
      "",
      ...officialCodexAboutFooter(),
    ]],
    ["without-cta", [
      CODEX_REVIEW_RECEIPT_ENVELOPE_V1,
      "",
      "Codex Review: Didn't find any major issues. You're on a roll.",
      "",
      `**Reviewed commit:** \`${HEAD.slice(0, 10)}\``,
      "",
      ...officialCodexAboutFooter({ includeCallToAction: false }),
    ]],
  ]) {
    const clean = cleanIssueComment(HEAD, {
      body: bodyLines.join("\n"),
    });
    const github = createGitHubMock({
      issueComments: [workflowRequest(), officialReviewSummaryComment(), clean],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `clean-with-official-about-footer-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "success", `${suffix}: ${result.report.reason}`);
    assert.deepEqual(result.report.carrierDiagnostics, [], suffix);
  }
});

test("v2 opts into one exact receipt envelope across stable current-head snapshots", async (context) => {
  const cleanBody = [
    "Codex Review: Didn't find any major issues.",
    "",
    `**Reviewed commit:** \`${HEAD}\``,
  ].join("\n");
  const wrappedCleanBody = `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${cleanBody}`;
  const clean = cleanIssueComment(HEAD, { body: wrappedCleanBody });
  const summary = officialReviewSummaryComment({
    body: `${CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER}\n${JSON.stringify({
      state: "completed",
      outcome: "success",
      reviewed_head_sha: HEAD,
    })}`,
  });
  const comments = [workflowRequest(), summary, clean];
  const github = createGitHubMock({
    issueCommentSnapshots: [comments, comments, comments, comments],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "receipt-envelope-current-head-clean",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.deepEqual(result.report.carrierDiagnostics, []);
  assert.equal(clean.body, wrappedCleanBody, "the raw issue-comment body remains unchanged");
  const commentInventoryReads = github.calls.filter(({ method, path }) =>
    method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`
  );
  assert.ok(commentInventoryReads.length >= 2, "the result follows repeated complete snapshots");
});

test("receipt-envelope summary state JSON remains diagnostic-only", async (context) => {
  const summary = officialReviewSummaryComment({
    body: `${CODEX_PULL_REQUEST_REVIEW_SUMMARY_MARKER}\n${JSON.stringify({
      state: "completed",
      outcome: "success",
      reviewed_head_sha: HEAD,
    })}`,
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), summary],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "receipt-envelope-summary-not-authority",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.notEqual(result.report.gateOutcome, "success");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("receipt envelope does not bypass exact provider identity or edit guards", async (context) => {
  const cleanBody = cleanIssueComment(HEAD).body;
  const wrappedBody = `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${cleanBody}`;
  const cases = [
    ["wrong-app", {
      performed_via_github_app: { slug: "other-app" },
    }],
    ["wrong-author", {
      user: { login: "lookalike-reviewer[bot]", type: "Bot" },
    }],
    ["edited", {
      updated_at: "2026-08-25T08:02:00Z",
    }],
  ];

  for (const [suffix, overrides] of cases) {
    const wrappedClean = cleanIssueComment(HEAD, {
      body: wrappedBody,
      ...overrides,
    });
    const github = createGitHubMock({
      issueComments: [workflowRequest(), wrappedClean],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `receipt-envelope-${suffix}-guard`,
    });
    const { result } = await runGate(environment, github);

    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("receipt-wrapped clean keeps inline threads outside the Action inventory", async (context) => {
  const clean = cleanIssueComment(HEAD, {
    body: `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${cleanIssueComment(HEAD).body}`,
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), clean],
    reviewThreads: [reviewThread({ id: "PRRT_receipt_unresolved", isResolved: false })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "receipt-envelope-unresolved-inline-thread",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.equal(result.report.reviewThreads.unresolved, "unknown");
  assert.equal(github.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("official About footer keeps inline threads outside the Action inventory", async (context) => {
  const clean = cleanIssueComment(HEAD, {
    body: [
      "Codex Review: Didn't find any major issues.",
      "",
      `**Reviewed commit:** \`${HEAD}\``,
      "",
      ...officialCodexAboutFooter(),
    ].join("\n"),
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), clean],
    reviewThreads: [reviewThread({ id: "PRRT_footer_still_blocked", isResolved: false })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "about-footer-unresolved-thread",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.equal(result.report.reviewThreads.unresolved, "unknown");
});

test("an unknown footer stays pending and publishes bounded parser diagnostics", async (context) => {
  const clean = cleanIssueComment(HEAD, {
    body: [
      "Codex Review: Didn't find any major issues.",
      "",
      `**Reviewed commit:** \`${HEAD}\``,
      "",
      "<details> <summary>About Codex in GitHub</summary>",
      "Untrusted footer text <script>@codex review</script>",
      "</details>",
    ].join("\n"),
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), clean],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "unknown-footer-diagnostics",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.carrierDiagnostics.length, 1);
  assert.equal(result.report.carrierDiagnostics[0].id, String(clean.id));
  assert.equal(result.report.carrierDiagnostics[0].reasonCode, "disclosure_invalid");
  assert.equal(result.report.carrierDiagnostics[0].stage, "disclosure");
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /\[issue comment #201\]\(https:\/\/github\.com\/owner\/repo\/pull\/17#issuecomment-201\)/u);
  assert.match(summary, /disclosure_invalid \(official disclosure footer is malformed or unsupported, commit-ref length 40\)/u);
  assert.match(summary, /current SHA `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`, exact-head match not_evaluated/u);
  assert.match(summary, /current request generation: 1, selected request #101 \(selected\)/u);
  assert.match(summary, /pagination complete, snapshot self-consistent, complete snapshots evaluated 1/u);
  assert.doesNotMatch(summary, /Untrusted footer text|<script>|@codex review/u);
});

test("an empty review-thread fixture does not become a verified zero inventory", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-empty-inventory",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.deepEqual(
    [
      result.report.reviewThreads.status,
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["not_read", "unknown", "unknown", "unknown"],
  );
});

test("review-thread snapshot transitions stay outside Action evidence acquisition", async (context) => {
  for (const [suffix, before, after] of [
    ["resolved-then-reopened", true, false],
    ["unresolved-then-resolved", false, true],
  ]) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
      reviewThreads: [reviewThread({ id: `PRRT_stability_${suffix}` })],
      reviewThreadResponseMutator: (response, { snapshotIndex }) => {
        response.body.data.repository.pullRequest.reviewThreads.nodes[0].isResolved =
          snapshotIndex % 2 === 0 ? before : after;
        return response;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `review-thread-stability-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.reviewThreads.status, "not_read", suffix);
    assert.equal(result.report.reviewThreads.unresolved, "unknown", suffix);
    assert.equal(github.calls.some(({ body }) =>
      body?.query?.includes("CodexReviewGateReviewThreads")
    ), false, suffix);
  }
});

test("unstable thread fixtures remain not-read with unknown counts", async (context) => {
  const resolvedThread = reviewThread({
    id: "PRRT_unstable_pending_counts",
    isResolved: true,
  });
  const github = createGitHubMock({
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
    reviewThreads: [resolvedThread],
    reviewThreadResponseMutator: (response, { snapshotIndex }) => {
      response.body.data.repository.pullRequest.reviewThreads.nodes[0].id =
        `PRRT_unstable_pending_${snapshotIndex}`;
      return response;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "unstable-pending-thread-counts",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 5,
  });

  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.deepEqual(
    [
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["unknown", "unknown", "unknown"],
  );
  assert.equal(result.report.reviewThreads.status, "not_read");

  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Review threads: unknown unresolved, unknown resolved, unknown total/u);
  assert.match(summary, /Review-thread inventory: not read/u);
  assert.equal(github.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("review-thread transitions do not affect a stable current-head clean", async (context) => {
  const unresolved = reviewThread({ id: "PRRT_converges", isResolved: false });
  const resolved = { ...unresolved, isResolved: true };
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreadSnapshots: [[unresolved], [resolved], [resolved], [resolved]],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-stable-convergence",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(github.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("thread identity changes are outside Action evidence acquisition", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: [reviewThread({ id: "PRRT_identity_seed", isResolved: true })],
    reviewThreadResponseMutator: (response, { snapshotIndex }) => {
      response.body.data.repository.pullRequest.reviewThreads.nodes[0].id =
        `PRRT_identity_${snapshotIndex}`;
      return response;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-id-fingerprint-instability",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.equal(github.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("malformed or unavailable thread fixtures cannot block or imply a verified count", async (context) => {
  const malformed = (response) => {
    response.body.data.repository.pullRequest.reviewThreads.nodes[0].id = "";
    return response;
  };
  const nullConnection = (response) => {
    response.body.data.repository.pullRequest.reviewThreads = null;
    return response;
  };
  const partialErrors = (response) => {
    response.body.errors = [{ message: "synthetic partial thread inventory" }];
    return response;
  };
  const repeatedCursor = (response, { cursor }) => {
    const connection = response.body.data.repository.pullRequest.reviewThreads;
    connection.pageInfo.hasNextPage = true;
    connection.pageInfo.endCursor = cursor;
    return response;
  };
  const underCount = (response) => {
    const connection = response.body.data.repository.pullRequest.reviewThreads;
    connection.totalCount = connection.nodes.length + 1;
    return response;
  };
  const emptyNextPage = (response) => {
    const connection = response.body.data.repository.pullRequest.reviewThreads;
    connection.nodes = [];
    connection.pageInfo.hasNextPage = true;
    connection.pageInfo.endCursor = "review-thread:empty";
    return response;
  };
  const repositoryMismatch = (response) => {
    response.body.data.repository.nameWithOwner = "someone-else/repo";
    return response;
  };
  const pullRequestMismatch = (response) => {
    response.body.data.repository.pullRequest.number = PR + 1;
    return response;
  };
  const cases = [
    ["malformed node identity", malformed],
    ["null connection", nullConnection],
    ["partial GraphQL errors", partialErrors],
    ["repeated cursor", repeatedCursor],
    ["totalCount under-count", underCount],
    ["empty next page", emptyNextPage],
    ["repository mismatch", repositoryMismatch],
    ["pull request number mismatch", pullRequestMismatch],
  ];

  for (const [label, mutator] of cases) {
    const github = createGitHubMock({
      issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
      reviewThreads: [reviewThread()],
      reviewThreadResponseMutator: (response, contextValue) =>
        mutator(structuredClone(response), contextValue),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `review-thread-incomplete-${label.replaceAll(" ", "-")}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.gateOutcome, "success", label);
    assert.deepEqual(
      [
        result.report.reviewThreads.unresolved,
        result.report.reviewThreads.resolved,
        result.report.reviewThreads.total,
      ],
      ["unknown", "unknown", "unknown"],
      label,
    );
    assert.equal(result.report.reviewThreads.status, "not_read", label);
    assert.equal(github.calls.some(({ body }) =>
      body?.query?.includes("CodexReviewGateReviewThreads")
    ), false, label);
  }
});

test("thread pagination drift is irrelevant because the Action does not query threads", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: Array.from({ length: 101 }, (_, index) => reviewThread({
      id: `PRRT_total_${index + 1}`,
    })),
    reviewThreadResponseMutator: (response, { cursor }) => {
      if (cursor === null) return response;
      response.body.data.repository.pullRequest.reviewThreads.totalCount += 1;
      return response;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-totalcount-drift",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.equal(github.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("duplicate thread IDs and huge thread lists do not trigger Action inventory reads", async (context) => {
  const duplicateGithub = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: Array.from({ length: 101 }, (_, index) => reviewThread({
      id: index === 0 || index === 100
        ? "PRRT_duplicate_across_pages"
        : `PRRT_unique_${index}`,
    })),
  });
  const duplicateEnvironment = runtimeEnvironment(context, {
    suffix: "review-thread-duplicate-id",
  });
  const duplicate = await runGate(duplicateEnvironment, duplicateGithub);
  assert.equal(duplicate.result.report.gateOutcome, "success", duplicate.result.report.reason);
  assert.equal(duplicate.result.report.reviewThreads.status, "not_read");

  const budgetGithub = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: Array.from({ length: 2_001 }, (_, index) => reviewThread({
      id: `PRRT_budget_${index + 1}`,
    })),
  });
  const budgetEnvironment = runtimeEnvironment(context, {
    suffix: "review-thread-budget-exhaustion",
  });
  const budget = await runGate(budgetEnvironment, budgetGithub);
  assert.equal(budget.result.report.gateOutcome, "success", budget.result.report.reason);
  assert.equal(budget.result.report.reviewThreads.status, "not_read");
  assert.equal(budgetGithub.calls.some(({ body }) =>
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("thread permission failures are not part of Action permission evidence", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    requestInterceptor: ({ method, path, body }) =>
      method === "POST" && path === "/graphql" &&
        body?.query?.includes("CodexReviewGateReviewThreads")
        ? jsonResponse({ message: "synthetic review-thread permission failure" }, 403)
        : undefined,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-permission-primary-action",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.deepEqual(
    [
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["unknown", "unknown", "unknown"],
  );
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(github.calls.some(({ method, path, body }) =>
    method === "POST" && path === "/graphql" &&
    body?.query?.includes("CodexReviewGateReviewThreads")
  ), false);
});

test("thread-list size does not consume the Action evidence budget", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: Array.from({ length: 2_001 }, (_, index) => reviewThread({
      id: `PRRT_primary_budget_${index + 1}`,
    })),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-thread-budget-primary-action",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "success", result.report.reason);
  assert.equal(result.report.reviewThreads.status, "not_read");
  assert.deepEqual(
    [
      result.report.reviewThreads.unresolved,
      result.report.reviewThreads.resolved,
      result.report.reviewThreads.total,
    ],
    ["unknown", "unknown", "unknown"],
  );
  assert.equal(result.report.recoveryCode, "none");

  const protectedBudgetGithub = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewThreads: Array.from({ length: 10_001 }, (_, index) => reviewThread({
      id: `PRRT_protected_budget_${index + 1}`,
    })),
  });
  const protectedBudgetEnvironment = runtimeEnvironment(context, {
    suffix: "review-thread-protected-budget-primary-action",
    limitsProfile: "expanded",
  });
  const protectedBudget = await runGate(protectedBudgetEnvironment, protectedBudgetGithub);

  assert.equal(protectedBudget.result.report.gateOutcome, "success", protectedBudget.result.report.reason);
  assert.equal(protectedBudget.result.report.reviewThreads.status, "not_read");
  assert.equal(protectedBudget.result.report.recoveryCode, "none");
});

test("canonical workflow request binds repository, PR, head, base epoch, and run exactly", () => {
  const body = canonicalRequestBody();
  assert.equal(
    body,
    `@codex review\n\n<!-- codex-review-gate-request-v2\n` +
      `{"baseRef":"main","baseRepositoryId":"${REPO_ID}","baseSha":"${BASE}",` +
      `"headSha":"${HEAD}","prNumber":"${PR}","repositoryId":"${REPO_ID}",` +
      `"runId":"123","version":2}\n-->`,
  );
  assert.deepEqual(parseCanonicalV2ReviewRequestBody(body), {
    version: 2,
    repositoryId: String(REPO_ID),
    prNumber: String(PR),
    headSha: HEAD,
    baseSha: BASE,
    baseRef: "main",
    baseRepositoryId: String(REPO_ID),
    runId: "123",
  });
  for (const invalid of [
    `${body}\n`,
    body.replace(HEAD, HEAD.slice(0, 10)),
    body.replace('"runId":"123"', '"runId":"0123"'),
    body.replace("@codex review", "Please @codex review"),
  ]) {
    assert.equal(parseCanonicalV2ReviewRequestBody(invalid), null);
  }
  assert.throws(() => canonicalRequestBody(HEAD.toUpperCase()), /full lowercase SHA/u);
  assert.throws(() => canonicalRequestBody(HEAD.slice(0, 10)), /full lowercase SHA/u);
  assert.throws(
    () => canonicalRequestBody(HEAD, { baseSha: BASE.slice(0, 10) }),
    /base must be one full lowercase SHA/u,
  );
  assert.equal(canonicalV2RequestComments([workflowRequest({ user: HUMAN })]).length, 0);
  assert.equal(canonicalV2RequestComments([workflowRequest({
    updated_at: "2026-08-25T08:00:01Z",
  })]).length, 0);
  assert.equal(canonicalV2RequestComments([workflowRequest()]).length, 1);
});

test("REST PENDING reviews with omitted submitted_at block pass without reducing draft findings", async (context) => {
  const pendingReview = {
    id: 403,
    state: "PENDING",
    body: "",
    commit_id: HEAD,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-403`,
    user: HUMAN,
    app: null,
    performed_via_github_app: null,
  };
  const providerPendingReview = {
    id: 405,
    state: "PENDING",
    body: [
      "### 💡 Codex Review",
      "",
      `https://github.com/${REPOSITORY}/blob/${HEAD}/src/pending-finding.mjs#L1`,
    ].join("\n"),
    commit_id: HEAD,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-405`,
    user: CODEX_BOT,
    app: null,
    performed_via_github_app: CODEX_APP,
  };
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviews: [pendingReview, providerPendingReview],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-omitted-submitted-at",
  });
  const { result } = await runGate(environment, github);

  assert.equal(Object.hasOwn(providerPendingReview, "submitted_at"), false);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.match(result.report.reason, /official Codex pull-request review remains pending/iu);
  assert.deepEqual(result.report.counts, {
    unresolved: 0,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.ok(github.calls.some((call) =>
    call.method === "GET" &&
    call.path === `/repos/${REPOSITORY}/pulls/${PR}/reviews/${providerPendingReview.id}`
  ));
  assert.equal(hasRequestReactionGraphQlCall(github, workflowRequest().id), false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a provider PENDING submission restarts stability before a terminal clean can pass", async (context) => {
  const request = ordinaryRequest();
  const terminal = approvedReview(HEAD, {
    id: 405,
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const pending = pendingReviewFrom(terminal);
  const github = createGitHubMock({
    issueComments: [request],
    reviewSnapshots: [[pending], [terminal], [terminal], [terminal]],
    reactionsByCommentId: new Map([[String(request.id), [reaction({
      content: "eyes",
      created_at: "2026-08-25T08:01:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-submission-stability",
  });
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(sleeps.length, 2);
});

test("a provider PENDING submission during exact refetch retries before evaluating a terminal finding", async (context) => {
  const terminal = findingReview(HEAD, {
    id: 406,
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const pending = pendingReviewFrom(terminal);
  let exactReads = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reviewSnapshots: [[pending], [terminal], [terminal]],
    reviewRefetchMutator: (review) => {
      exactReads += 1;
      return exactReads === 1 ? terminal : review;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-submission-exact-refetch",
  });
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.deepEqual(result.report.counts, {
    unresolved: 1,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.equal(sleeps.length, 1);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an exact pending-to-terminal transition does not poison a lagging review list", async (context) => {
  const terminal = findingReview(HEAD, {
    id: 409,
    submitted_at: "2026-08-25T08:02:00Z",
  });
  const pending = pendingReviewFrom(terminal);
  let exactReads = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reviewSnapshots: [[pending], [pending], [terminal], [terminal]],
    reviewRefetchMutator: (review) => {
      exactReads += 1;
      return exactReads === 1 ? terminal : review;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-lagging-list-after-exact-submission",
  });
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.deepEqual(result.report.counts, {
    unresolved: 1,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.equal(sleeps.length, 2);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a provider PENDING draft update restarts stability before a terminal finding is evaluated", async (context) => {
  const terminal = findingReview(HEAD, {
    id: 410,
    submitted_at: "2026-08-25T08:03:00Z",
  });
  const pending = pendingReviewFrom(terminal, {
    body: "Initial Codex draft body.",
  });
  const editedPending = {
    ...pending,
    body: "Updated Codex draft body.",
  };
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewSnapshots: [[pending], [editedPending], [terminal], [terminal]],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-draft-update",
  });
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.deepEqual(result.report.counts, {
    unresolved: 1,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.equal(sleeps.length, 1);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("an exact provider PENDING draft update retries until the review list converges", async (context) => {
  const terminal = findingReview(HEAD, {
    id: 414,
    submitted_at: "2026-08-25T08:03:00Z",
  });
  const pending = pendingReviewFrom(terminal, {
    body: "Initial Codex draft body.",
  });
  const editedPending = {
    ...pending,
    body: "Updated Codex draft body.",
  };
  let exactReads = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviewSnapshots: [[pending], [editedPending], [terminal], [terminal]],
    reviewRefetchMutator: (review) => {
      exactReads += 1;
      return exactReads === 1 ? editedPending : review;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-draft-update-exact-refetch",
  });
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.deepEqual(result.report.counts, {
    unresolved: 1,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  assert.equal(sleeps.length, 2);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a disappearing provider PENDING review remains blocking until exact deletion is confirmed twice", async (context) => {
  const pending = pendingReviewFrom(approvedReview(HEAD, {
    id: 411,
    submitted_at: "2026-08-25T08:03:00Z",
  }));
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviews: [],
    reviewSnapshots: [[pending], [], [], [], [], []],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-exact-deletion-confirmation",
  });
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(sleeps.length, 3);
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" &&
      path === `/repos/${REPOSITORY}/pulls/${PR}/reviews/${pending.id}`
    ).length,
    3,
  );
});

test("a temporarily omitted provider PENDING review cannot release an earlier clean", async (context) => {
  const pending = pendingReviewFrom(approvedReview(HEAD, {
    id: 412,
    submitted_at: "2026-08-25T08:03:00Z",
  }));
  let exactReads = 0;
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviews: [],
    reviewSnapshots: [[pending], [], [], []],
    requestInterceptor: ({ method, path }) => {
      if (
        method === "GET" &&
        path === `/repos/${REPOSITORY}/pulls/${PR}/reviews/${pending.id}` &&
        exactReads++ > 0
      ) {
        return jsonResponse(pending);
      }
      return undefined;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-list-omission",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("a provider PENDING review that reappears after confirmed deletion becomes live again", async (context) => {
  const pending = pendingReviewFrom(approvedReview(HEAD, {
    id: 413,
    submitted_at: "2026-08-25T08:03:00Z",
  }));
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviews: [],
    reviewSnapshots: [[pending], [], [], [pending], [pending]],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-review-reappearance-after-deletion",
  });
  const { result } = await runGate(environment, github, {
    stabilityWindowMs: 4,
  });

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.match(result.report.reason, /official Codex pull-request review remains pending/iu);
  assert.equal(hasRequestReactionGraphQlCall(github, workflowRequest().id), false);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("only an untimestamped PENDING review can move to a submitted terminal state", async (context) => {
  for (const {
    suffix,
    terminalState,
    pendingFrom,
  } of [
    {
      suffix: "pending-with-submitted-at",
      terminalState: "APPROVED",
      pendingFrom: (terminal) => ({
        ...terminal,
        state: "PENDING",
        submitted_at: "2026-08-25T08:01:00Z",
      }),
    },
    {
      suffix: "pending-to-dismissed",
      terminalState: "DISMISSED",
      pendingFrom: pendingReviewFrom,
    },
    {
      suffix: "pending-commit-drift",
      terminalState: "APPROVED",
      pendingFrom: (terminal) => pendingReviewFrom(terminal, { commit_id: BASE }),
    },
  ]) {
    const request = ordinaryRequest();
    const terminal = approvedReview(HEAD, {
      id: suffix === "pending-with-submitted-at" ? 407 : 408,
      state: terminalState,
      submitted_at: "2026-08-25T08:02:00Z",
    });
    const pending = pendingFrom(terminal);
    const github = createGitHubMock({
      issueComments: [request],
      reviewSnapshots: [[pending], [terminal], [terminal]],
      reactionsByCommentId: new Map([[String(request.id), [reaction({
        content: "eyes",
        created_at: "2026-08-25T08:01:00Z",
      })]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `pending-review-invalid-transition-${suffix}`,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1);
    assert.equal(result.report.executionHealth, "unhealthy");
    assert.equal(result.report.gateOutcome, "pending");
    assert.equal(result.report.recoveryCode, "wait_then_reconcile");
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
  }
});

test("a terminal review with omitted submitted_at remains fail-closed", async (context) => {
  const malformedTerminalReview = {
    id: 404,
    state: "APPROVED",
    body: "",
    commit_id: HEAD,
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#pullrequestreview-404`,
    user: HUMAN,
    app: null,
    performed_via_github_app: null,
  };
  const github = createGitHubMock({
    issueComments: [workflowRequest(), cleanIssueComment(HEAD)],
    reviews: [malformedTerminalReview],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "terminal-review-omitted-submitted-at",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
});

test("qualifying +1 is strict, head-bound, and vetoed by same-or-later eyes", () => {
  const request = workflowRequest();
  const requests = canonicalV2RequestComments([request]);
  const valid = buildV2ReactionCleanArtifacts(requests, new Map([["101", [
    reaction({ id: 201, created_at: "2026-08-25T08:01:00Z" }),
  ]]]));
  assert.equal(valid.errors.length, 0);
  assert.equal(valid.artifacts.length, 1);
  assert.equal(valid.artifacts[0].headSha, HEAD);

  const equal = buildV2ReactionCleanArtifacts(requests, new Map([["101", [
    reaction({ id: 202, created_at: "2026-08-25T08:00:00Z" }),
  ]]]));
  assert.equal(equal.artifacts.length, 0);
  assert.match(equal.errors[0], /not strictly after/u);

  const vetoed = buildV2ReactionCleanArtifacts(requests, new Map([["101", [
    reaction({ id: 203, created_at: "2026-08-25T08:01:00Z" }),
    reaction({ id: 204, content: "eyes", created_at: "2026-08-25T08:01:00Z" }),
  ]]]));
  assert.equal(vetoed.artifacts.length, 0);
  assert.equal(vetoed.livenessVetoed, true);

  const globallyDuplicated = buildV2ReactionCleanArtifacts(requests, new Map([
    ["101", [reaction({ id: 205, created_at: "2026-08-25T08:01:00Z" })]],
    ["102", [reaction({ id: 205, created_at: "2026-08-25T08:02:00Z" })]],
  ]));
  assert.equal(globallyDuplicated.artifacts.length, 0);
  assert.match(globallyDuplicated.errors[0], /identity 205 appears more than once/u);
  assert.equal(canonicalV2RequestComments([ordinaryRequest()]).length, 0);
});

test("snapshot stability requires two adjacent complete fingerprints within one deadline", async () => {
  const sequence = [snapshot("one"), snapshot("two"), snapshot("two")];
  let clock = 0;
  const sleeps = [];
  const stable = await waitForStableV2Snapshot({
    loadSnapshot: async () => sequence.shift(),
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clock += milliseconds;
    },
    now: () => clock,
    intervalMs: 5,
    windowMs: 20,
  });
  assert.equal(stable.kind, "stable");
  assert.equal(stable.loads, 3);
  assert.deepEqual(sleeps, [5, 5]);

  let load = 0;
  clock = 0;
  const unstable = await waitForStableV2Snapshot({
    loadSnapshot: async () => snapshot(String(load++)),
    sleep: async (milliseconds) => { clock += milliseconds; },
    now: () => clock,
    intervalMs: 5,
    windowMs: 15,
  });
  assert.equal(unstable.kind, "unstable");
  assert.equal(unstable.loads, 3);
});

test("pull_request verifier publishes exact outputs and succeeds only for stable clean evidence", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context);
  const { result, sleeps } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.equal(result.report.retrySafe, false);
  assert.deepEqual(github.statusWrites, []);
  assert.deepEqual(sleeps, [1]);
  assert.deepEqual(readOutputs(environment.GITHUB_OUTPUT), {
    execution_health: "healthy",
    gate_outcome: "success",
    recovery_code: "none",
    retry_safe: "false",
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /0 unresolved, 0 resolved, 0 historical, 0 indeterminate/u);
  assert.match(summary, new RegExp(TEST_MERGE, "u"));
  assert.equal(github.stickyCreates.length, 0);
  const deletedCommentCalls = github.calls.filter(({ path, body }) =>
    path === "/graphql" && body?.query?.includes("CodexReviewGateDeletedComments")
  );
  assert.equal(deletedCommentCalls.length, 4);
  const baseEpochCalls = deletedCommentCalls.filter(({ body }) =>
    body.variables.includeBaseEpoch === true
  );
  assert.equal(baseEpochCalls.length, 4);
  for (const { body } of baseEpochCalls) {
    assert.match(body.query, /BASE_REF_CHANGED_EVENT/u);
    assert.match(body.query, /BASE_REF_FORCE_PUSHED_EVENT/u);
    assert.match(body.query, /timelineItems\(\s*last: 1/su);
  }
  for (const { body } of deletedCommentCalls) {
    assert.deepEqual(body.variables, {
      owner: OWNER,
      repo: REPO,
      number: PR,
      cursor: null,
      commentCursor: null,
      includeDeleted: true,
      includeComments: true,
      includeBaseEpoch: true,
    });
    assert.match(body.query, /totalCount/u);
    assert.match(body.query, /databaseId:\s*fullDatabaseId/u);
    assert.match(body.query, /\bbody\b/u);
    assert.match(body.query, /lastEditedAt/u);
  }
});

test("Dependabot verifier still requires clean evidence for the exact current head", async (context) => {
  for (const [label, headRef, issueComments, outcome, recoveryCode] of [
    ["current", "dependabot/cargo/cargo-1234567890", [cleanIssueComment(HEAD)], "success", "none"],
    ["custom-branch", "deps-cargo-cargo-1234567890", [cleanIssueComment(HEAD)], "success", "none"],
    ["old-head", "dependabot/cargo/cargo-1234567890", [cleanIssueComment(OLD_HEAD)], "pending", "wait_provider"],
    ["finding", "dependabot/cargo/cargo-1234567890", [findingIssueComment(HEAD)], "failure", "fix_findings"],
  ]) {
    const event = pullRequestEvent();
    event.sender = DEPENDABOT;
    event.pull_request.user = DEPENDABOT;
    event.pull_request.head.ref = headRef;
    const github = createGitHubMock({
      issueComments,
      pullRequestOverrides: {
        user: DEPENDABOT,
        head: { ref: headRef, user: { login: "owner", type: "Organization" } },
      },
      selfVerifierRun: verifierSelfRun({ head_branch: headRef }),
    });
    const environment = runtimeEnvironment(context, { suffix: `dependabot-${label}`, event });
    const { result } = await runGate(environment, github);

    assert.equal(result.report.executionHealth, "healthy", `${label}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, outcome, label);
    assert.equal(result.report.recoveryCode, recoveryCode, label);
    assert.equal(result.exitCode, outcome === "success" ? 0 : 1, label);
    assert.deepEqual(github.requestBodies, []);
    assert.deepEqual(github.rerunRequests, []);
    assert.deepEqual(github.statusWrites, []);
  }
});

test("Dependabot controller can request review through the existing workflow_run path", async (context) => {
  const headRef = "dependabot/cargo/cargo-1234567890";
  const run = verifierRun({ head_branch: headRef });
  run.pull_requests[0].head.ref = headRef;
  const github = createGitHubMock({
    pullRequestOverrides: { user: DEPENDABOT, head: { ref: headRef } },
    verifierRuns: [run],
    verifierRunAttempts: [run],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "dependabot-controller",
    eventName: "workflow_run",
    operation: "begin-review",
    event: workflowRunEvent(run),
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.report.executionHealth, "healthy", result.report.reason);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.deepEqual(github.rerunRequests, []);
  assert.deepEqual(github.statusWrites, []);
});

test("Dependabot eligibility does not admit other bots or widen PR scope", async (context) => {
  for (const [label, overrides, reason] of [
    ["other-bot", { user: ACTIONS_BOT }, /bot-authored/u],
    ["wrong-account-id", { user: { ...DEPENDABOT, id: 1 } }, /bot-authored/u],
    ["wrong-login", { user: { ...DEPENDABOT, login: "other-app[bot]" } }, /bot-authored/u],
    ["bot-head-owner", { head: { user: ACTIONS_BOT } }, /bot-owned/u],
    ["external-head", { head: { repo: { id: 99, full_name: "someone/fork" } } }, /fork pull requests/u],
    ["queue", { head: { ref: "gh-readonly-queue/main/pr-17" } }, /merge queue/u],
    ["draft", { draft: true }, /draft pull requests/u],
    ["non-default-base", { base: { ref: "release" } }, /repository default branch/u],
  ]) {
    const github = createGitHubMock({
      pullRequestOverrides: {
        user: DEPENDABOT,
        ...overrides,
        head: { ref: "dependabot/cargo/cargo-1234567890", ...overrides.head },
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `dependabot-reject-${label}`,
      operation: "begin-review",
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, label);
    assert.equal(result.report.gateOutcome, "not_applicable", label);
    assert.equal(result.report.recoveryCode, "unsupported_target", label);
    assert.match(result.report.reason, reason, label);
    assert.deepEqual(github.requestBodies, [], label);
    assert.deepEqual(github.rerunRequests, [], label);
    assert.deepEqual(github.statusWrites, [], label);
  }
});

test("fork installations admit exact internal ordinary and stacked PR verifiers", async (context) => {
  for (const stacked of [false, true]) {
    const event = pullRequestEvent(stacked ? "stacked" : "synchronize");
    event.repository.fork = true;
    event.pull_request.head.repo.fork = true;
    event.pull_request.base.repo.fork = true;
    if (stacked) event.pull_request.base.ref = "feature-base";
    const github = createGitHubMock({
      repositoryOverrides: {
        fork: true,
        parent: { id: 99, full_name: "upstream/project", default_branch: "upstream-main" },
      },
      pullRequestOverrides: {
        head: { repo: { fork: true } },
        base: { ref: stacked ? "feature-base" : "main", repo: { fork: true } },
        ...(stacked ? { stack: nativeStack({ position: 2 }) } : {}),
      },
      issueComments: [cleanIssueComment(HEAD)],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `fork-internal-verifier-${stacked ? "stacked" : "ordinary"}`,
      event,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, result.report.reason);
    assert.equal(result.report.executionHealth, "healthy");
    assert.equal(result.report.gateOutcome, "success");
    assert.deepEqual(github.statusWrites, []);
    assert.deepEqual(github.requestBodies, []);
    assert.deepEqual(github.rerunRequests, []);
    assert.equal(github.calls.some(({ path }) => path.includes("/upstream/")), false);
  }
});

test("fork installations retain internal manual and automatic controller paths", async (context) => {
  for (const [label, options] of [
    ["manual-reconcile", { eventName: "workflow_dispatch" }],
    ["provider-reconcile", {
      eventName: "issue_comment",
      expectedHeadSha: "",
      requestCommentId: "201",
      event: issueCommentEvent("created", cleanIssueComment(HEAD)),
    }],
    ["manual-begin", { eventName: "workflow_dispatch", operation: "begin-review" }],
    ["auto-begin", { eventName: "workflow_run", operation: "begin-review" }],
  ]) {
    const requestsReview = options.operation === "begin-review";
    const github = createGitHubMock({
      repositoryOverrides: {
        fork: true,
        parent: { id: 99, full_name: "upstream/project", default_branch: "upstream-main" },
      },
      pullRequestOverrides: {
        head: { repo: { fork: true } },
        base: { repo: { fork: true } },
      },
      issueComments: requestsReview ? [] : [cleanIssueComment(HEAD)],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `fork-internal-${label}`,
      ...options,
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, `${label}: ${result.report.reason}`);
    assert.equal(result.report.executionHealth, "healthy", label);
    assert.equal(result.report.gateOutcome, "pending", label);
    assert.deepEqual(github.statusWrites, []);
    assert.deepEqual(github.requestBodies, requestsReview ? [canonicalRequestBody()] : [], label);
    if (requestsReview) {
      const marker = parseCanonicalV2ReviewRequestBody(github.requestBodies[0]);
      assert.equal(marker.repositoryId, String(REPO_ID));
      assert.equal(marker.baseRepositoryId, String(REPO_ID));
      assert.equal(marker.baseRef, "main");
      assert.equal(marker.headSha, HEAD);
    }
    if (label === "auto-begin") assert.deepEqual(github.rerunRequests, []);
    else assert.deepEqual(github.rerunRequests, ["7001"], label);
    assert.equal(github.calls.some(({ path }) => path.includes("/upstream/")), false);
  }
});

test("fork installations retain exact diagnostic completion reporting", async (context) => {
  const fixture = completionRuntimeFixture({ repositoryOverrides: { fork: true } });
  const environment = runtimeEnvironment(context, {
    suffix: "fork-internal-completion",
    operation: "report-completion",
    eventName: "workflow_run",
    requestReview: "false",
    prNumber: 0,
    event: fixture.event,
  });
  const { result } = await runGate(environment, fixture.github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(fixture.github.stickyCreates.length, 1);
  assert.match(fixture.github.stickyCreates[0], /Diagnostic-only verifier observation/u);
  assert.deepEqual(fixture.github.requestBodies, []);
  assert.deepEqual(fixture.github.rerunRequests, []);
  assert.deepEqual(fixture.github.statusWrites, []);
});

test("fork installations still reject external PR head and base identities", async (context) => {
  for (const [label, overrides] of [
    ["foreign-head-id", { head: { repo: { id: 99 } } }],
    ["foreign-head-name", { head: { repo: { full_name: "someone/fork" } } }],
    ["upstream-head", { head: { repo: { id: 99, full_name: "upstream/project" } } }],
    ["foreign-base-id", { base: { repo: { id: 99 } } }],
    ["foreign-base-name", { base: { repo: { full_name: "upstream/project" } } }],
  ]) {
    for (const eventName of ["pull_request", "workflow_dispatch", "workflow_run"]) {
      const github = createGitHubMock({
        repositoryOverrides: { fork: true },
        pullRequestOverrides: overrides,
      });
      const environment = runtimeEnvironment(context, {
        suffix: `fork-internal-reject-${label}-${eventName}`,
        eventName,
        ...(eventName === "workflow_run" ? { operation: "begin-review" } : {}),
      });
      const { result } = await runGate(environment, github);

      assert.equal(result.exitCode, 1, `${label}/${eventName}: ${result.report.reason}`);
      assert.equal(result.report.executionHealth, "unhealthy", `${label}/${eventName}`);
      if (label === "foreign-base-name") {
        assert.equal(result.report.gateOutcome, "unknown");
        assert.match(result.report.reason, /pull-request response was incomplete or inconsistent/u);
      } else {
        assert.equal(result.report.gateOutcome, "not_applicable", `${label}/${eventName}: ${result.report.reason}`);
        assert.equal(result.report.recoveryCode, "unsupported_target");
        assert.match(result.report.reason, label.includes("head")
          ? /does not support fork pull requests/u
          : /requires a same-repository pull-request base/u);
      }
      assert.deepEqual(github.requestBodies, []);
      assert.deepEqual(github.rerunRequests, []);
      assert.deepEqual(github.statusWrites, []);
      assert.deepEqual(github.stickyCreates, []);
    }
  }
});

test("fork installations still require boolean fork metadata", async (context) => {
  for (const fork of [undefined, null, "true"]) {
    const github = createGitHubMock({ repositoryOverrides: { fork } });
    const environment = runtimeEnvironment(context, {
      suffix: `fork-internal-invalid-metadata-${String(fork)}`,
      operation: "begin-review",
    });
    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1);
    assert.equal(result.report.executionHealth, "unhealthy");
    assert.match(result.report.reason, /repository response was incomplete or inconsistent/u);
    assert.deepEqual(github.requestBodies, []);
    assert.deepEqual(github.rerunRequests, []);
    assert.deepEqual(github.statusWrites, []);
  }
});

test("pull_request verifier accepts an exact same-repository stacked base", async (context) => {
  const event = pullRequestEvent();
  event.pull_request.base.ref = "feature-base";
  const github = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2 }),
    },
    issueComments: [workflowRequest({
      body: canonicalRequestBody(HEAD, { baseRef: "feature-base" }),
    })],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "stacked-verifier", event });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(github.statusWrites, []);
});

test("native stack bottom and middle PRs use their API-confirmed actual bases", async (context) => {
  for (const [position, baseRef] of [[1, "main"], [2, "feature-base"], [2, "main"]]) {
    const event = pullRequestEvent();
    event.pull_request.base.ref = baseRef;
    const github = createGitHubMock({
      pullRequestOverrides: {
        base: { ref: baseRef },
        stack: nativeStack({ position, futureField: "ignored-additive-metadata" }),
      },
      issueComments: [workflowRequest({
        body: canonicalRequestBody(HEAD, { baseRef }),
      })],
      reactionsByCommentId: new Map([["101", [reaction()]]]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `native-stack-verifier-${position}`,
      event,
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, `${position}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "success", `position ${position}`);
  }
});

test("Linux self-hosted verifier reaches healthy success for stable clean evidence", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "self-hosted-verifier" });
  environment.RUNNER_ENVIRONMENT = "self-hosted";

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(result.report.recoveryCode, "none");
  assert.deepEqual(github.statusWrites, []);
});

test("output persistence failure leaves one authoritative unhealthy summary", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const environment = runtimeEnvironment(context, { suffix: "output-persistence-failure" });
  mkdirSync(environment.GITHUB_OUTPUT);

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "unknown");
  assert.equal(result.report.recoveryCode, "repair_permissions");
  assert.equal(result.report.retrySafe, false);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.equal(summary.match(/^## Codex GitHub Review Gate$/gmu)?.length, 1);
  assert.equal(summary.match(/Execution health: \*\*unhealthy\*\*/gu)?.length, 1);
  assert.doesNotMatch(summary, /Execution health: \*\*healthy\*\*/u);
  assert.doesNotMatch(summary, /Gate outcome: \*\*success\*\*/u);
  assert.match(summary, /Failed to persist the v2 gate report/iu);
});

test("output failure preserves a proven finding verdict and recovery", async (context) => {
  const github = createGitHubMock({
    issueComments: [ordinaryRequest({ user: READER }), findingIssueComment(HEAD)],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "finding-output-persistence-failure",
  });
  environment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  mkdirSync(environment.GITHUB_OUTPUT);

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.equal(result.report.retrySafe, false);
  assert.equal(result.report.requiresReplacementPr, false);
  assert.deepEqual(result.report.counts, {
    unresolved: 1,
    resolved: 0,
    historical: 0,
    indeterminate: 0,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.equal(summary.match(/^## Codex GitHub Review Gate$/gmu)?.length, 1);
  assert.equal(summary.match(/Execution health: \*\*unhealthy\*\*/gu)?.length, 1);
  assert.doesNotMatch(summary, /Execution health: \*\*healthy\*\*/u);
  assert.match(summary, /Gate outcome: \*\*failure\*\*/u);
  assert.match(summary, /Recovery code: `fix_findings`/u);
  assert.match(summary, /1 unresolved, 0 resolved, 0 historical, 0 indeterminate/u);
  assert.match(summary, /Fix the unresolved Codex findings/iu);
  assert.match(summary, /Fix the unresolved Codex findings first/iu);
  assert.match(summary, /exact current PR head/iu);
  assert.doesNotMatch(summary, /\b(?:open|create) (?:a )?replacement PR/iu);
  assert.match(summary, /Failed to persist the v2 gate report/iu);
});

test("output failure preserves replacement-required pending lineage", async (context) => {
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), generationB],
    deletedCommentEvents: [deletedCommentEvent({
      id: "CDE_output_failure_unknown_history",
      createdAt: "2026-08-25T08:01:00Z",
    })],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 652,
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "pending-replacement-output-persistence-failure",
  });
  mkdirSync(environment.GITHUB_OUTPUT);

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "unknown");
  assert.equal(result.report.recoveryCode, "repair_permissions");
  assert.equal(result.report.retrySafe, false);
  assert.equal(result.report.requiresReplacementPr, true);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /Failed to persist the v2 gate report/iu);
  assert.match(summary, /do not add another review boundary on the original PR/iu);
  assert.match(summary, /requires a replacement PR/iu);
  assert.match(summary, /exactly one canonical review generation/iu);
});

test("the JavaScript Action reads INPUT_* values without composite env bridging", async (context) => {
  const github = createGitHubMock({ issueComments: [workflowRequest()] });
  const environment = runtimeEnvironment(context);
  for (const [internal, actionInput] of [
    ["GITHUB_TOKEN", "INPUT_GITHUB_TOKEN"],
    ["PR_NUMBER", "INPUT_PR_NUMBER"],
    ["EXPECTED_HEAD_SHA", "INPUT_EXPECTED_HEAD_SHA"],
    ["OPERATION_INPUT", "INPUT_OPERATION"],
    ["REQUEST_COMMENT_ID", "INPUT_REQUEST_COMMENT_ID"],
    ["REQUEST_REVIEW_INPUT", "INPUT_REQUEST_REVIEW"],
    ["LIMITS_PROFILE", "INPUT_LIMITS_PROFILE"],
  ]) {
    environment[actionInput] = environment[internal];
    delete environment[internal];
  }
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
});

test("issue_comment created and edited require exact sender and author before verifier rerun", async (context) => {
  for (const action of ["created", "edited"]) {
    const terminal = cleanIssueComment(HEAD, { id: action === "created" ? 201 : 202 });
    const github = createGitHubMock({
      issueComments: [ordinaryRequest(), terminal],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `provider-${action}`,
      eventName: "issue_comment",
      expectedHeadSha: "",
      requestReview: "false",
      requestCommentId: String(terminal.id),
      event: issueCommentEvent(action, terminal),
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, action);
    assert.equal(result.report.executionHealth, "healthy", action);
    assert.equal(result.report.gateOutcome, "pending", action);
    assert.deepEqual(github.rerunRequests, ["7001"], action);
    assert.equal(github.stickyCreates.length, 1, action);
    const sticky = github.stickyCreates[0];
    assert.match(
      sticky,
      /Verifier run 7001 attempt 2 https:\/\/github\.com\/owner\/repo\/actions\/runs\/7001 was observed at /u,
      action,
    );
    const observedAt = /was observed at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z);/u.exec(sticky)?.[1];
    assert.ok(observedAt, action);
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, /Verifier attempt: \*\*2\*\*/u, action);
    assert.ok(summary.includes(`Observation time: **${observedAt}**`), action);
  }

  const terminal = cleanIssueComment(HEAD);
  const environment = runtimeEnvironment(context, {
    suffix: "provider-wrong-sender",
    eventName: "issue_comment",
    expectedHeadSha: "",
    requestReview: "false",
    requestCommentId: String(terminal.id),
    event: issueCommentEvent("created", terminal, { sender: HUMAN }),
  });
  const result = await runV2GateCli({
    environment,
    fetchImpl: async () => { throw new Error("fetch must not run"); },
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.report.reason, /sender\/author contract/u);
  assert.equal(result.report.recoveryCode, "unsupported_target");
  assert.equal(result.report.retrySafe, false);
});

test("recognized summary issue_comment events are no-ops before targeted refetch", async (context) => {
  for (const action of ["created", "edited"]) {
    for (const readback of ["missing", "changed"]) {
      const summary = officialReviewSummaryComment({
        id: action === "created" ? 304 : 305,
        created_at: "2026-08-25T08:02:00Z",
        updated_at: action === "edited"
          ? "2026-08-25T08:03:00Z"
          : "2026-08-25T08:02:00Z",
      });
      const github = createGitHubMock({
        requestInterceptor: ({ method, path }) => {
          if (
            method !== "GET" ||
            path !== `/repos/${REPOSITORY}/issues/comments/${summary.id}`
          ) {
            return undefined;
          }
          if (readback === "missing") {
            return jsonResponse({ message: "comment was removed" }, 404);
          }
          return jsonResponse({
            ...summary,
            body: `${summary.body}\nchanged after the event payload`,
          });
        },
      });
      const environment = runtimeEnvironment(context, {
        suffix: `summary-event-${action}-${readback}`,
        eventName: "issue_comment",
        expectedHeadSha: "",
        requestReview: "false",
        requestCommentId: String(summary.id),
        event: issueCommentEvent(action, summary),
      });
      const { result } = await runGate(environment, github);

      assert.equal(result.exitCode, 0, `${action}/${readback}: ${result.report.reason}`);
      assert.equal(result.report.executionHealth, "healthy", `${action}/${readback}`);
      assert.equal(result.report.gateOutcome, "not_applicable", `${action}/${readback}`);
      assert.deepEqual(github.rerunRequests, [], `${action}/${readback}`);
      assert.equal(
        github.calls.some(({ method, path }) =>
          method === "GET" && path === `/repos/${REPOSITORY}/issues/comments/${summary.id}`
        ),
        false,
        `${action}/${readback}: recognized summary was directly refetched`,
      );
      assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
    }
  }
});

test("repository_dispatch is rejected before any GitHub API request", async (context) => {
  const environment = runtimeEnvironment(context, {
    eventName: "repository_dispatch",
    event: { action: "codex-review-gate", client_payload: { pull_request: PR } },
  });
  const result = await runV2GateCli({
    environment,
    fetchImpl: async () => { throw new Error("fetch must not run"); },
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.report.reason, /Unsupported v2 runtime event: repository_dispatch/u);
  assert.equal(result.report.recoveryCode, "unsupported_target");
  assert.equal(result.report.retrySafe, false);
});

test("invalid manual expected head is unhealthy/not_applicable and writes no status", async (context) => {
  const github = createGitHubMock({ pullRequestOverrides: { head: { sha: NEXT_HEAD } } });
  const environment = runtimeEnvironment(context, { eventName: "workflow_dispatch" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
});

test("stale provider event is healthy/not_applicable and writes no status", async (context) => {
  const terminal = cleanIssueComment(HEAD);
  const github = createGitHubMock({
    issueComments: [terminal],
    pullRequestOverrides: { head: { sha: NEXT_HEAD } },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "stale-provider",
    eventName: "issue_comment",
    expectedHeadSha: "",
    requestReview: "false",
    requestCommentId: String(terminal.id),
    event: issueCommentEvent("created", terminal),
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
});

test("stale receipt-wrapped provider event remains bound to its original head", async (context) => {
  const terminal = cleanIssueComment(HEAD);
  terminal.body = `${CODEX_REVIEW_RECEIPT_ENVELOPE_V1}\n\n${terminal.body}`;
  const github = createGitHubMock({
    issueComments: [terminal],
    pullRequestOverrides: { head: { sha: NEXT_HEAD } },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "stale-receipt-wrapped-provider",
    eventName: "issue_comment",
    expectedHeadSha: "",
    requestReview: "false",
    requestCommentId: String(terminal.id),
    event: issueCommentEvent("created", terminal),
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
});

test("stale provider finding is rejected before any current-head status write", async (context) => {
  const terminal = findingIssueComment(HEAD);
  const github = createGitHubMock({
    issueComments: [terminal],
    pullRequestOverrides: { head: { sha: NEXT_HEAD } },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "stale-provider-finding",
    eventName: "issue_comment",
    expectedHeadSha: "",
    requestReview: "false",
    requestCommentId: String(terminal.id),
    event: issueCommentEvent("created", terminal),
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
  assert.deepEqual(github.stickyCreates, []);
  assert.deepEqual(github.stickyPatches, []);
  assert.equal(
    github.calls.some(({ path }) => path.endsWith(`/issues/${PR}/comments`)),
    false,
  );
  assert.equal(
    github.calls.some(({ path }) => path.endsWith(`/pulls/${PR}/reviews`)),
    false,
  );
});

test("a head change after pending never retargets status or evidence", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest()],
    pullRequestSequence: [
      {},
      { head: { sha: NEXT_HEAD } },
    ],
  });
  const environment = runtimeEnvironment(context);
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.deepEqual(github.statusWrites, []);
  assert.equal(github.calls.some((call) => call.path.includes(NEXT_HEAD)), false);
  assert.deepEqual(github.stickyCreates, []);
  assert.deepEqual(github.stickyPatches, []);
});

test("reconcile pins the initial default branch and base ref across every snapshot", async (context) => {
  const evidence = [
    ordinaryRequest(),
    cleanIssueComment(HEAD, {
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    }),
  ];
  const retargeted = createGitHubMock({
    issueComments: evidence,
    pullRequestSequence: [
      {},
      {},
      { base: { sha: BASE, ref: "release" } },
    ],
  });
  const retargetedEnvironment = runtimeEnvironment(context, {
    suffix: "base-ref-retarget",
  });
  const { result: retargetedResult } = await runGate(
    retargetedEnvironment,
    retargeted,
    { stabilityWindowMs: 3 },
  );
  assert.equal(retargetedResult.report.executionHealth, "unhealthy");
  assert.equal(retargetedResult.report.gateOutcome, "pending");
  assert.equal(retargetedResult.report.recoveryCode, "wait_then_reconcile");
  assert.equal(retargeted.statusWrites.some(({ state }) => state === "success"), false);

  const renamedTogether = createGitHubMock({
    issueComments: evidence,
    repositorySequence: [
      {},
      {},
      { default_branch: "release" },
    ],
    pullRequestSequence: [
      {},
      {},
      { base: { sha: BASE, ref: "release" } },
    ],
  });
  const renamedEnvironment = runtimeEnvironment(context, {
    suffix: "default-and-base-ref-rename",
  });
  const { result: renamedResult } = await runGate(
    renamedEnvironment,
    renamedTogether,
    { stabilityWindowMs: 3 },
  );
  assert.equal(renamedResult.report.executionHealth, "unhealthy");
  assert.equal(renamedResult.report.gateOutcome, "pending");
  assert.equal(renamedResult.report.recoveryCode, "wait_then_reconcile");
  assert.equal(renamedTogether.statusWrites.some(({ state }) => state === "success"), false);
});

test("reconcile accepts a stable same-repository stacked base", async (context) => {
  const github = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2 }),
    },
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
  });
  const event = pullRequestEvent();
  event.pull_request.base.ref = "feature-base";
  const environment = runtimeEnvironment(context, { suffix: "stacked-reconcile", event });

  const { result } = await runGate(environment, github, { stabilityWindowMs: 4 });

  assert.equal(result.exitCode, 0, result.report.reason);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "success");
  assert.deepEqual(github.statusWrites, []);
});

test("nondefault base requires valid API stack metadata and default-branch trunk", async (context) => {
  for (const [suffix, overrides] of [
    ["missing", { base: { ref: "feature-base" } }],
    ["null", { base: { ref: "feature-base" }, stack: null }],
    ["malformed", {
      base: { ref: "feature-base" },
      stack: { number: 1, size: 2, position: 3, base: { ref: "main", sha: BASE } },
    }],
    ["wrong-trunk", {
      base: { ref: "feature-base" },
      stack: nativeStack({ base: { ref: "release", sha: BASE } }),
    }],
    ["wrong-base-repository", {
      base: { ref: "feature-base", repo: { id: REPO_ID + 1 } },
      stack: nativeStack(),
    }],
  ]) {
    const github = createGitHubMock({ pullRequestOverrides: overrides });
    const environment = runtimeEnvironment(context, { suffix: `stack-reject-${suffix}` });

    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.equal(result.report.recoveryCode, "unsupported_target", suffix);
    assert.deepEqual(github.statusWrites, [], suffix);
  }
  for (const [suffix, stack] of [
    ["malformed-bottom", { number: 1, size: 2, position: 3, base: { ref: "main", sha: BASE } }],
    ["wrong-trunk-bottom", nativeStack({ base: { ref: "release", sha: BASE } })],
  ]) {
    const github = createGitHubMock({ pullRequestOverrides: { stack } });
    const environment = runtimeEnvironment(context, { suffix: `stack-bottom-reject-${suffix}` });

    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.equal(result.report.recoveryCode, "unsupported_target", suffix);
  }
});

test("manual begin-review rejects a nondefault base without native stack metadata", async (context) => {
  for (const [suffix, stack] of [["missing", undefined], ["null", null]]) {
    const github = createGitHubMock({
      pullRequestOverrides: {
        base: { ref: "feature-base" },
        ...(stack === undefined ? {} : { stack }),
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `manual-nondefault-base-${suffix}`,
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.equal(result.report.recoveryCode, "unsupported_target", suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
  }
});

test("stack membership and trunk changes invalidate a reconcile snapshot", async (context) => {
  for (const [suffix, changedStack] of [
    ["membership", nativeStack({ position: 3 })],
    ["membership-disappeared", null],
    ["trunk-ref", nativeStack({ base: { ref: "release", sha: BASE } })],
    ["trunk-sha", nativeStack({ base: { ref: "main", sha: NEXT_HEAD } })],
  ]) {
    const github = createGitHubMock({
      pullRequestOverrides: {
        base: { ref: "feature-base" },
        stack: nativeStack({ position: 2 }),
      },
      pullRequestSequence: [{}, {}, { stack: changedStack }],
      issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
    });
    const event = pullRequestEvent();
    event.pull_request.base.ref = "feature-base";
    const environment = runtimeEnvironment(context, {
      suffix: `stack-snapshot-${suffix}`,
      event,
    });

    const { result } = await runGate(environment, github, { stabilityWindowMs: 4 });

    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", `${suffix}: ${result.report.reason}`);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
  for (const [suffix, changedBase] of [
    ["actual-base-ref", { ref: "replacement-base" }],
    ["actual-base-sha", { sha: NEXT_HEAD }],
  ]) {
    const github = createGitHubMock({
      pullRequestOverrides: {
        base: { ref: "feature-base" },
        stack: nativeStack({ position: 2 }),
      },
      pullRequestSequence: [{}, {}, { base: changedBase }],
      issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
    });
    const event = pullRequestEvent();
    event.pull_request.base.ref = "feature-base";
    const environment = runtimeEnvironment(context, {
      suffix: `stack-actual-base-${suffix}`,
      event,
    });

    const { result } = await runGate(environment, github, { stabilityWindowMs: 4 });

    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
  const grewGithub = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2, size: 3 }),
    },
    pullRequestSequence: [{}, {}, { stack: nativeStack({ position: 2, size: 4 }) }],
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
  });
  const grewEvent = pullRequestEvent();
  grewEvent.pull_request.base.ref = "feature-base";
  const grewEnvironment = runtimeEnvironment(context, {
    suffix: "stack-snapshot-size-growth",
    event: grewEvent,
  });
  const { result: grewResult } = await runGate(grewEnvironment, grewGithub);
  assert.equal(grewResult.report.gateOutcome, "success", grewResult.report.reason);
  const renamedDefaultGithub = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2 }),
    },
    repositorySequence: [{}, { default_branch: "release" }],
    issueComments: [ordinaryRequest(), cleanIssueComment(HEAD)],
  });
  const renamedDefaultEvent = pullRequestEvent();
  renamedDefaultEvent.pull_request.base.ref = "feature-base";
  const renamedDefaultEnvironment = runtimeEnvironment(context, {
    suffix: "stack-default-branch-renamed",
    event: renamedDefaultEvent,
  });
  const { result: renamedDefaultResult } = await runGate(
    renamedDefaultEnvironment,
    renamedDefaultGithub,
  );
  assert.notEqual(renamedDefaultResult.report.gateOutcome, "success");
  assert.equal(renamedDefaultResult.report.recoveryCode, "wait_then_reconcile");
  assert.deepEqual(renamedDefaultGithub.statusWrites, []);
});

test("reconcile pins head ref, head repository, and base SHA throughout a snapshot", async (context) => {
  const evidence = [ordinaryRequest(), cleanIssueComment(HEAD)];
  for (const [suffix, closingMutation] of [
    ["head-ref-drift", { head: { ref: "renamed-feature" } }],
    ["head-repository-drift", {
      head: { repo: { id: 99, full_name: "owner/replacement" } },
    }],
    ["base-sha-drift", { base: { sha: "e".repeat(40) } }],
  ]) {
    const github = createGitHubMock({
      issueComments: evidence,
      pullRequestSequence: [{}, {}, closingMutation],
    });
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github, { stabilityWindowMs: 1 });
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("latest base-ref timeline epoch invalidates older positive evidence on the same head", async (context) => {
  for (const [suffix, epoch] of [
    ["retarget-epoch", baseRefChangedEvent()],
    ["force-push-epoch", baseRefForcePushedEvent()],
  ]) {
    const ordinary = ordinaryRequest();
    const github = createGitHubMock({
      baseEpoch: epoch,
      issueComments: [
        ordinary,
        cleanIssueComment(HEAD, {
          created_at: "2026-08-25T08:02:00Z",
          updated_at: "2026-08-25T08:02:00Z",
        }),
      ],
    });
    const environment = runtimeEnvironment(context, { suffix });
    const { result } = await runGate(environment, github);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "request_clean_generation", suffix);
    assert.match(result.report.reason, /strictly newer than base epoch/u, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
    assert.equal(
      hasRequestReactionGraphQlCall(github, ordinary.id),
      true,
      `${suffix}: pre-epoch ordinary request reactions remain negative liveness evidence`,
    );
  }
});

test("post-run retarget recovery requires a post-epoch clean but not request or thread lineage", async (context) => {
  const epoch = baseRefChangedEvent();
  const retargetEvent = pullRequestEvent("edited", {
    changes: { base: { ref: { from: "release" } } },
  });
  const oldEvidence = [
    workflowRequest({
      created_at: "2026-08-25T08:00:00Z",
      updated_at: "2026-08-25T08:00:00Z",
    }),
    cleanIssueComment(HEAD.slice(0, 10), {
      created_at: "2026-08-25T08:02:00Z",
      updated_at: "2026-08-25T08:02:00Z",
    }),
  ];
  const oldGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: oldEvidence,
    commitResolution: () => ({ data: { sha: HEAD } }),
  });
  const oldEnvironment = runtimeEnvironment(context, {
    suffix: "retarget-old-clean",
    event: retargetEvent,
  });
  const { result: oldResult } = await runGate(oldEnvironment, oldGitHub);
  assert.equal(oldResult.report.gateOutcome, "pending");
  assert.equal(oldResult.report.recoveryCode, "request_clean_generation");
  assert.equal(oldResult.report.requiresReplacementPr, false);
  assert.match(oldResult.nextAction, /trusted, unedited top-level Codex terminal clean.*exact current PR head.*strictly newer than that retarget/u);
  assert.match(oldResult.nextAction, /does not require another generation or a replacement PR/u);
  assert.equal(oldGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const freshRequest = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const freshClean = cleanIssueComment(HEAD.slice(0, 10), {
    id: 202,
    created_at: "2026-08-25T08:12:00Z",
    updated_at: "2026-08-25T08:12:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-202`,
  });
  for (const [suffix, isResolved] of [
    ["resolved-old-thread", true],
    ["unresolved-old-thread", false],
  ]) {
    const github = createGitHubMock({
      baseEpoch: epoch,
      issueComments: [freshRequest, freshClean],
      commitResolution: () => ({ data: { sha: HEAD } }),
      reviewThreads: [reviewThread({ isResolved })],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `retarget-${suffix}`,
      event: retargetEvent,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.gateOutcome, "success", `${suffix}: ${result.report.reason}`);
    assert.equal(result.report.recoveryCode, "none", suffix);
    assert.equal(result.report.counts.unresolved, 0, suffix);
    assert.equal(result.report.reviewThreads.status, "not_read", suffix);
    assert.equal(result.report.reviewThreads.unresolved, "unknown", suffix);
    assert.equal(result.report.reviewThreads.resolved, "unknown", suffix);
    assert.equal(github.calls.some(({ body }) =>
      body?.query?.includes("CodexReviewGateReviewThreads")
    ), false, suffix);
    assert.equal(github.statusWrites.some(({ state }) => state === "success"), false, suffix);
  }
});

test("same-second base-epoch requests remain physical without gaining positive authority", async (context) => {
  const epoch = baseRefChangedEvent();
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const physicalOnlyAtEpoch = ordinaryRequest({
    id: 101,
    user: ACTIONS_BOT,
    created_at: epoch.createdAt,
    updated_at: epoch.createdAt,
  });
  const ambiguousGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [physicalOnlyAtEpoch, generationB],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 500,
      created_at: "2026-08-25T08:11:00Z",
    })]]]),
  });
  const ambiguousEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-same-second-physical-only",
  });
  const { result: ambiguous } = await runGate(ambiguousEnvironment, ambiguousGitHub);
  assert.equal(ambiguous.exitCode, 1);
  assert.equal(ambiguous.report.gateOutcome, "pending");
  assert.equal(ambiguous.report.recoveryCode, "request_clean_generation");
  assert.match(ambiguous.report.reason, /earlier request 101.*newer request 102/iu);
  assert.equal(ambiguousGitHub.statusWrites.some(({ state }) => state === "success"), false);

  const canonicalAtEpoch = workflowRequest({
    id: 101,
    created_at: epoch.createdAt,
    updated_at: epoch.createdAt,
  });
  const historicallyClosedGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [canonicalAtEpoch, generationB],
    reactionsByCommentId: new Map([
      ["101", [reaction({ id: 501, created_at: "2026-08-25T08:06:00Z" })]],
      ["102", [reaction({ id: 502, created_at: "2026-08-25T08:11:00Z" })]],
    ]),
  });
  const historicallyClosedEnvironment = runtimeEnvironment(context, {
    suffix: "base-epoch-same-second-historical-direct-closure",
  });
  const { result: historicallyClosed } = await runGate(
    historicallyClosedEnvironment,
    historicallyClosedGitHub,
  );
  assert.equal(historicallyClosed.exitCode, 0);
  assert.equal(historicallyClosed.report.gateOutcome, "success");
  assert.match(historicallyClosed.report.reason, /request-reaction 502/u);
  assert.equal(
    hasRequestReactionGraphQlCall(historicallyClosedGitHub, 101),
    true,
  );
});

test("a pre-epoch same-head request can veto a later direct clean with post-epoch eyes", async (context) => {
  const epoch = baseRefChangedEvent();
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const scenarios = [
    ["canonical-before-clean", workflowRequest({
      id: 101,
      created_at: "2026-08-25T08:04:00Z",
      updated_at: "2026-08-25T08:04:00Z",
    }), "2026-08-25T08:10:30Z", 510],
    ["canonical-after-clean", workflowRequest({
      id: 101,
      created_at: "2026-08-25T08:04:00Z",
      updated_at: "2026-08-25T08:04:00Z",
    }), "2026-08-25T08:12:00Z", 512],
    ["ordinary-before-clean", ordinaryRequest({
      id: 101,
      created_at: "2026-08-25T08:04:00Z",
      updated_at: "2026-08-25T08:04:00Z",
    }), "2026-08-25T08:10:30Z", 514],
  ];
  for (const [suffix, generationA, eyesAt, eyesId] of scenarios) {
    const github = createGitHubMock({
      baseEpoch: epoch,
      issueComments: [generationA, generationB],
      reactionsByCommentId: new Map([
        ["101", [reaction({
          id: eyesId,
          content: "eyes",
          created_at: eyesAt,
        })]],
        ["102", [reaction({
          id: eyesId + 1,
          created_at: "2026-08-25T08:11:00Z",
        })]],
      ]),
    });
    const environment = runtimeEnvironment(context, {
      suffix: `pre-epoch-request-post-epoch-eyes-veto-${suffix}`,
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "wait_provider", suffix);
    assert.match(result.report.reason, /review is still in progress/iu, suffix);
    assert.equal(
      hasRequestReactionGraphQlCall(github, 101),
      true,
      `${suffix}: pre-epoch requests retain a complete post-epoch liveness inventory`,
    );
    assert.equal(
      github.statusWrites.some(({ state }) => state === "success"),
      false,
      suffix,
    );
  }
});

test("duplicate reaction identities across pre-epoch and current inventories block", async (context) => {
  const epoch = baseRefChangedEvent();
  const preEpoch = ordinaryRequest({
    created_at: "2026-08-25T08:04:00Z",
    updated_at: "2026-08-25T08:04:00Z",
  });
  const current = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const github = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [preEpoch, current],
    reactionsByCommentId: new Map([
      ["101", [reaction({
        id: 520,
        content: "eyes",
        created_at: "2026-08-25T08:09:00Z",
      })]],
      ["102", [reaction({ id: 520, created_at: "2026-08-25T08:11:00Z" })]],
    ]),
  });
  const environment = runtimeEnvironment(context, {
    suffix: "global-reaction-identity-duplicate",
  });
  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.match(result.report.reason, /repeated official Codex identity 520/iu);
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});
