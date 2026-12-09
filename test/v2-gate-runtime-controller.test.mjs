import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  V2_OUTPUT_KEYS,
  V2_STICKY_MARKER,
  appendV2GateSummary,
  buildV2GateReport,
  buildV2ReactionCleanArtifacts,
  buildV2StickyCommentBody,
  canonicalV2RequestComments,
  emitV2VerifierNavigationAnnotation,
  parseCanonicalV2ReviewRequestBody,
  runV2GateCli,
} from "../packages/action/src/v2/gate-runtime.mjs";
import {
  ACTIONS_BOT,
  BASE,
  HEAD,
  HUMAN,
  NEXT_HEAD,
  PR,
  READER,
  REPOSITORY,
  REPO_ID,
  REVIEW_REQUEST_TOKEN_FIXTURES,
  REVIEW_REQUEST_USER,
  TEST_MERGE,
  V2_RUNTIME_PATH,
  baseRefChangedEvent,
  canonicalRequestBody,
  canonicalStickyComment,
  cleanIssueComment,
  completionRuntimeFixture,
  createGitHubMock,
  deletedCommentEvent,
  findingIssueComment,
  findingReview,
  inlineParentReview,
  jsonResponse,
  nativeStack,
  officialReviewSummaryComment,
  ordinaryRequest,
  progressIssueComment,
  pullRequestEvent,
  reaction,
  readOutputs,
  runGate,
  runtimeEnvironment,
  snapshot,
  verifierCheckRun,
  verifierJob,
  verifierRun,
  workflowDispatchEvent,
  workflowRequest,
  workflowRunEvent,
} from "./support/v2-gate-runtime-fixtures.mjs";

test("begin-review posts one exact same-run marker, adopts it on rerun, and supports request_review=false", async (context) => {
  const github = createGitHubMock();
  const environment = runtimeEnvironment(context, {
    suffix: "begin",
    operation: "begin-review",
  });
  assert.equal(environment.REQUEST_REVIEW_INPUT, "true");
  assert.equal(
    JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH, "utf8")).inputs.request_review,
    true,
  );
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(github.authCalls.some(({ path }) => path === "/user"), false);
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.deepEqual(parseCanonicalV2ReviewRequestBody(github.requestBodies[0]), {
    version: 2,
    repositoryId: String(REPO_ID),
    prNumber: String(PR),
    headSha: HEAD,
    baseSha: BASE,
    baseRef: "main",
    baseRepositoryId: String(REPO_ID),
    runId: "123",
  });

  const rerunEnvironment = runtimeEnvironment(context, {
    suffix: "begin-rerun",
    operation: "begin-review",
  });
  const { result: rerun } = await runGate(rerunEnvironment, github);
  assert.equal(rerun.report.gateOutcome, "pending");
  assert.equal(github.requestBodies.length, 1);

  const disabledGitHub = createGitHubMock();
  const disabledEnvironment = runtimeEnvironment(context, {
    suffix: "begin-disabled",
    operation: "begin-review",
    requestReview: "false",
  });
  assert.equal(
    JSON.parse(readFileSync(disabledEnvironment.GITHUB_EVENT_PATH, "utf8"))
      .inputs.request_review,
    false,
  );
  const { result: disabled } = await runGate(disabledEnvironment, disabledGitHub);
  assert.equal(disabled.report.gateOutcome, "pending");
  assert.equal(disabledGitHub.authCalls.some(({ path }) => path === "/user"), false);
  assert.deepEqual(disabledGitHub.requestBodies, []);
});

test("manual stacked begin-review binds the actual base and reconciles without drift", async (context) => {
  const github = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2 }),
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "manual-stacked-begin",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(parseCanonicalV2ReviewRequestBody(github.requestBodies[0]), {
    version: 2,
    repositoryId: String(REPO_ID),
    prNumber: String(PR),
    headSha: HEAD,
    baseSha: BASE,
    baseRef: "feature-base",
    baseRepositoryId: String(REPO_ID),
    runId: "123",
  });
  const reconcileEvent = pullRequestEvent();
  reconcileEvent.pull_request.base.ref = "feature-base";
  const reconcileEnvironment = runtimeEnvironment(context, {
    suffix: "manual-stacked-reconcile",
    event: reconcileEvent,
  });
  const { result: reconciled } = await runGate(
    reconcileEnvironment,
    github,
    { stabilityWindowMs: 1 },
  );
  assert.equal(reconciled.report.gateOutcome, "pending", reconciled.report.reason);
  assert.equal(reconciled.report.executionHealth, "healthy");
});

test("native stacked PR controllers reject nondefault workflow launches", async (context) => {
  for (const eventName of ["workflow_dispatch", "workflow_run"]) {
    const github = createGitHubMock({
      pullRequestOverrides: {
        base: { ref: "feature-base" },
        stack: nativeStack({ position: 2 }),
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `native-stack-nondefault-controller-${eventName}`,
      eventName,
      operation: "begin-review",
    });
    environment.GITHUB_REF_NAME = "feature";
    environment.GITHUB_REF = "refs/heads/feature";

    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "not_applicable", eventName);
    assert.equal(result.report.recoveryCode, "unsupported_target", eventName);
    assert.deepEqual(github.requestBodies, [], eventName);
  }
});

test("review-request token scopes User identity resolution and request posting to manual and auto controllers", async (context) => {
  for (const eventName of ["workflow_dispatch", "workflow_run"]) {
    const github = createGitHubMock({
      authenticatedUser: REVIEW_REQUEST_USER,
      createdCommentOverrides: { user: REVIEW_REQUEST_USER },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `review-request-token-${eventName}`,
      eventName,
      operation: "begin-review",
    });
    environment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;

    const { result } = await runGate(environment, github);

    assert.equal(result.report.gateOutcome, "pending", eventName);
    assert.deepEqual(github.requestBodies, [canonicalRequestBody()], eventName);
    const overrideAuthorization = `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessA}`;
    assert.deepEqual(
      github.authCalls
        .filter(({ authorization }) => authorization === overrideAuthorization)
        .map(({ method, path }) => [method, path]),
      [
        ["GET", "/user"],
        ["POST", `/repos/${REPOSITORY}/issues/${PR}/comments`],
      ],
      eventName,
    );
    assert.ok(
      github.authCalls
        .filter(({ authorization }) => authorization !== overrideAuthorization)
        .every(({ authorization }) => authorization === "Bearer test-token"),
      eventName,
    );
    assert.ok(
      github.authCalls.some(({ method, path, authorization }) =>
        method === "GET" &&
        path === `/repos/${REPOSITORY}/issues/comments/10000` &&
        authorization === "Bearer test-token"
      ),
      eventName,
    );
  }
});

test("review-request token deduplicates only its exact User marker and recovers an unknown POST without reposting", async (context) => {
  const matching = workflowRequest({ user: REVIEW_REQUEST_USER });
  const adoptedGitHub = createGitHubMock({
    authenticatedUser: REVIEW_REQUEST_USER,
    issueComments: [matching],
  });
  const adoptedEnvironment = runtimeEnvironment(context, {
    suffix: "review-request-user-adopted",
    operation: "begin-review",
  });
  adoptedEnvironment.INPUT_REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessB;
  const { result: adopted } = await runGate(adoptedEnvironment, adoptedGitHub);
  assert.equal(adopted.report.gateOutcome, "pending");
  assert.deepEqual(adoptedGitHub.requestBodies, []);

  const previousIdentity = { ...REVIEW_REQUEST_USER, id: 90_513, login: "previous-review-user" };
  const changedIdentityGitHub = createGitHubMock({
    authenticatedUser: REVIEW_REQUEST_USER,
    issueComments: [workflowRequest({ user: previousIdentity })],
    createdCommentOverrides: { user: REVIEW_REQUEST_USER },
  });
  const changedIdentityEnvironment = runtimeEnvironment(context, {
    suffix: "review-request-user-changed",
    operation: "begin-review",
  });
  changedIdentityEnvironment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessB;
  const { result: changedIdentity } = await runGate(
    changedIdentityEnvironment,
    changedIdentityGitHub,
  );
  assert.equal(changedIdentity.report.gateOutcome, "pending");
  assert.deepEqual(changedIdentityGitHub.requestBodies, [canonicalRequestBody()]);

  const unknownGitHub = createGitHubMock({
    authenticatedUser: REVIEW_REQUEST_USER,
    postUnknownAfterCreate: true,
    createdCommentOverrides: { user: REVIEW_REQUEST_USER },
  });
  const unknownEnvironment = runtimeEnvironment(context, {
    suffix: "review-request-user-post-unknown",
    operation: "begin-review",
  });
  unknownEnvironment.INPUT_REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;
  const { result: unknown } = await runGate(unknownEnvironment, unknownGitHub);
  assert.equal(unknown.report.gateOutcome, "pending");
  assert.equal(unknown.report.recoveryCode, "wait_provider");
  assert.deepEqual(unknownGitHub.requestBodies, [canonicalRequestBody()]);
  assert.equal(
    unknownGitHub.authCalls.filter(({ method, path, authorization }) =>
      method === "POST" &&
      path === `/repos/${REPOSITORY}/issues/${PR}/comments` &&
      authorization === `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessA}`
    ).length,
    1,
  );
});

test("review-request token rejects invalid identities, mismatched refetch authors, and expired credentials without fallback", async (context) => {
  for (const [suffix, authenticatedUser] of [
    ["bot", { ...REVIEW_REQUEST_USER, type: "Bot" }],
    ["missing-id", { ...REVIEW_REQUEST_USER, id: 0 }],
    ["missing-login", { ...REVIEW_REQUEST_USER, login: " " }],
  ]) {
    const github = createGitHubMock({ authenticatedUser });
    const environment = runtimeEnvironment(context, {
      suffix: `review-request-invalid-user-${suffix}`,
      operation: "begin-review",
    });
    environment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.match(result.report.reason, /must authenticate as a GitHub User/u, suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
    assert.equal(
      github.authCalls.some(({ method, path, authorization }) =>
        method === "POST" &&
        path === `/repos/${REPOSITORY}/issues/${PR}/comments` &&
        authorization === `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessA}`
      ),
      false,
      suffix,
    );
  }

  for (const [suffix, user] of [
    ["id", { ...REVIEW_REQUEST_USER, id: 90_514 }],
    ["login", { ...REVIEW_REQUEST_USER, login: "different-review-user" }],
    ["type", { ...REVIEW_REQUEST_USER, type: "Bot" }],
  ]) {
    const github = createGitHubMock({
      authenticatedUser: REVIEW_REQUEST_USER,
      createdCommentOverrides: { user: REVIEW_REQUEST_USER },
      commentRefetchMutator: (comment) =>
        String(comment.id) === "10000" ? { ...comment, user } : comment,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `review-request-refetch-author-${suffix}`,
      operation: "begin-review",
    });
    environment.INPUT_REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessB;
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.recoveryCode, "retry_begin", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.deepEqual(github.requestBodies, [canonicalRequestBody()], suffix);
  }

  const expiredGitHub = createGitHubMock({
    authenticatedUser: REVIEW_REQUEST_USER,
    requestInterceptor: ({ method, path }) =>
      method === "GET" && path === "/user"
        ? jsonResponse({ message: "Bad credentials" }, 401)
        : undefined,
  });
  const expiredEnvironment = runtimeEnvironment(context, {
    suffix: "review-request-expired-token",
    operation: "begin-review",
  });
  expiredEnvironment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessB;
  const { result: expired } = await runGate(expiredEnvironment, expiredGitHub);
  assert.equal(expired.exitCode, 1);
  assert.equal(expiredGitHub.requestBodies.length, 0);
  assert.equal(
    expiredGitHub.authCalls.some(({ method, path, authorization }) =>
      method === "POST" &&
      path === `/repos/${REPOSITORY}/issues/${PR}/comments` &&
      authorization === `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessB}`
    ),
    false,
  );
  assert.ok(
    expiredGitHub.authCalls
      .filter(({ authorization }) => authorization !== `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessB}`)
      .every(({ authorization }) => authorization === "Bearer test-token"),
  );
});

test("unknown review-request POST is not adopted when exact refetch changes the User id", async (context) => {
  const github = createGitHubMock({
    authenticatedUser: REVIEW_REQUEST_USER,
    postUnknownAfterCreate: true,
    createdCommentOverrides: { user: REVIEW_REQUEST_USER },
    commentRefetchMutator: (comment) =>
      String(comment.id) === "10000"
        ? { ...comment, user: { ...comment.user, id: 90_514 } }
        : comment,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "review-request-unknown-id-mismatch",
    operation: "begin-review",
  });
  environment.INPUT_REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.recoveryCode, "retry_begin");
  assert.equal(result.report.retrySafe, false);
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.equal(
    github.authCalls.filter(({ method, path, authorization }) =>
      method === "POST" &&
      path === `/repos/${REPOSITORY}/issues/${PR}/comments` &&
      authorization === `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessA}`
    ).length,
    1,
  );
});

test("stale begin-review head blocks review-request token use and POST", async (context) => {
  const github = createGitHubMock({ pullRequestOverrides: { head: { sha: NEXT_HEAD } } });
  const environment = runtimeEnvironment(context, {
    suffix: "review-request-stale-head",
    operation: "begin-review",
  });
  environment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;

  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.equal(github.authCalls.some(({ path }) => path === "/user"), false);
  assert.deepEqual(github.requestBodies, []);
});

test("request override is unused outside enabled begin-review and User markers stay ordinary requests", async (context) => {
  const completion = completionRuntimeFixture();
  const fixtures = [
    {
      suffix: "request-token-verifier",
      environment: runtimeEnvironment(context, {
        suffix: "request-token-verifier",
        eventName: "pull_request",
        requestReview: "false",
      }),
      github: createGitHubMock(),
    },
    {
      suffix: "request-token-reconcile",
      environment: runtimeEnvironment(context, {
        suffix: "request-token-reconcile",
        eventName: "workflow_dispatch",
        requestReview: "false",
      }),
      github: createGitHubMock(),
    },
    {
      suffix: "request-token-completion",
      environment: runtimeEnvironment(context, {
        suffix: "request-token-completion",
        operation: "report-completion",
        eventName: "workflow_run",
        requestReview: "false",
        prNumber: 0,
        event: completion.event,
      }),
      github: completion.github,
    },
    {
      suffix: "request-token-disabled",
      environment: runtimeEnvironment(context, {
        suffix: "request-token-disabled",
        operation: "begin-review",
        requestReview: "false",
      }),
      github: createGitHubMock(),
    },
  ];
  for (const { suffix, environment, github } of fixtures) {
    environment.REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessA;
    await runGate(environment, github);
    assert.equal(github.authCalls.some(({ path }) => path === "/user"), false, suffix);
    assert.equal(
      github.authCalls.some(({ authorization }) =>
        authorization === `Bearer ${REVIEW_REQUEST_TOKEN_FIXTURES.accessA}`
      ),
      false,
      suffix,
    );
  }

  const userMarker = workflowRequest({ user: REVIEW_REQUEST_USER });
  assert.equal(canonicalV2RequestComments([userMarker]).length, 0);
  assert.deepEqual(
    buildV2ReactionCleanArtifacts(
      canonicalV2RequestComments([userMarker]),
      new Map([[String(userMarker.id), [reaction({ content: "+1" })]]]),
    ).artifacts,
    [],
  );
  const terminal = cleanIssueComment(HEAD, {
    id: 20_201,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const terminalGitHub = createGitHubMock({ issueComments: [userMarker, terminal] });
  const terminalEnvironment = runtimeEnvironment(context, {
    suffix: "request-token-user-terminal-clean",
    eventName: "pull_request",
    requestReview: "false",
  });
  terminalEnvironment.INPUT_REVIEW_REQUEST_TOKEN = REVIEW_REQUEST_TOKEN_FIXTURES.accessB;
  const { result: terminalResult } = await runGate(terminalEnvironment, terminalGitHub);
  assert.equal(terminalResult.exitCode, 0, terminalResult.report.reason);
  assert.equal(terminalResult.report.gateOutcome, "success");
  assert.equal(terminalGitHub.authCalls.some(({ path }) => path === "/user"), false);
});

test("report-completion is an exact diagnostic-only snapshot and upserts one sticky comment", async (context) => {
  for (const [runConclusion, checkConclusion, expectedOutcome] of [
    ["success", "success", "success"],
    ["failure", "failure", "failure"],
    ["cancelled", "cancelled", "failure"],
  ]) {
    const fixture = completionRuntimeFixture({ runConclusion, checkConclusion });
    const environment = runtimeEnvironment(context, {
      suffix: `report-completion-${runConclusion}`,
      operation: "report-completion",
      eventName: "workflow_run",
      requestReview: "false",
      prNumber: 0,
      event: fixture.event,
    });

    const { result, sleeps } = await runGate(environment, fixture.github);

    assert.equal(result.exitCode, 0, runConclusion);
    assert.equal(result.report.executionHealth, "healthy", runConclusion);
    assert.equal(result.report.gateOutcome, expectedOutcome, runConclusion);
    assert.deepEqual(result.report.counts, {
      unresolved: "unknown",
      resolved: "unknown",
      historical: "unknown",
      indeterminate: "unknown",
    });
    assert.equal(result.report.reviewThreads.status, "not_read");
    assert.deepEqual(sleeps, []);
    assert.deepEqual(fixture.github.requestBodies, []);
    assert.deepEqual(fixture.github.rerunRequests, []);
    assert.deepEqual(fixture.github.statusWrites, []);
    assert.equal(fixture.github.stickyCreates.length, 1);
    assert.equal(fixture.github.stickyPatches.length, 0);
    const sticky = fixture.github.stickyCreates[0];
    assert.match(sticky, /Diagnostic-only verifier observation/u);
    assert.match(sticky, /not the current gating result/u);
    assert.match(sticky, /PR Checks and verifier summary are authoritative/u);
    assert.match(sticky, /Exact head: `aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`/u);
    assert.match(sticky, /Verifier run 7001 attempt 2 https:\/\/github\.com\/owner\/repo\/actions\/runs\/7001/u);
    assert.match(sticky, /completed at 2026-10-04T10:15:30Z/u);
    assert.doesNotMatch(sticky, /Findings:|Review threads:|unknown unresolved/u);
    assert.doesNotMatch(sticky, /@codex review/u);
    assert.equal(
      fixture.github.calls.some(({ path }) =>
        path === "/graphql" || path.includes("/reviews") || path.includes("/reactions")
      ),
      false,
      runConclusion,
    );
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, /diagnostic-only snapshot, not the current gating result/u);
    assert.match(summary, /Verifier attempt: \*\*2\*\*/u);
    assert.match(summary, /Observation time: \*\*2026-10-04T10:15:30Z\*\*/u);
    assert.doesNotMatch(summary, /Findings: unknown|Review threads: unknown/u);
  }
});

test("report-completion accepts the canonical verifier path qualified by a ref", async (context) => {
  const path = `.github/workflows/codex-review-gate.yml@refs/pull/${PR}/merge`;
  const fixture = completionRuntimeFixture({
    currentRunOverrides: { path },
    attemptOverrides: { path },
    eventRunOverrides: { path },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "report-completion-qualified-verifier-path",
    operation: "report-completion",
    eventName: "workflow_run",
    requestReview: "false",
    prNumber: 0,
    event: fixture.event,
  });

  const { result } = await runGate(environment, fixture.github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "success");
  assert.equal(fixture.github.stickyCreates.length, 1);
  assert.deepEqual(fixture.github.rerunRequests, []);
  assert.deepEqual(fixture.github.requestBodies, []);
});

test("report-completion does not infer a pass from missing or nonunique required checks", async (context) => {
  for (const [suffix, jobCount] of [["missing", 0], ["nonunique", 2]]) {
    const fixture = completionRuntimeFixture({ jobCount });
    const environment = runtimeEnvironment(context, {
      suffix: `report-completion-${suffix}-check`,
      operation: "report-completion",
      eventName: "workflow_run",
      requestReview: "false",
      prNumber: 0,
      event: fixture.event,
    });

    const { result } = await runGate(environment, fixture.github);

    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.counts.unresolved, "unknown", suffix);
    assert.equal(result.report.reviewThreads.status, "not_read", suffix);
    assert.equal(fixture.github.stickyCreates.length, 1, suffix);
    assert.deepEqual(fixture.github.stickyPatches, [], suffix);
    assert.equal(
      fixture.github.calls.some(({ path }) => path.includes("/check-runs/")),
      false,
      suffix,
    );
    assert.match(fixture.github.stickyCreates[0], /not the current gating result/u);
    assert.doesNotMatch(fixture.github.stickyCreates[0], /Findings:|Review threads:/u);
  }
});

test("report-completion patches one old canonical diagnostic but never trusts a malformed marker", async (context) => {
  const historical = canonicalStickyComment({ id: 301 });
  const fixture = completionRuntimeFixture({
    issueComments: [historical],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "report-completion-patch-old",
    operation: "report-completion",
    eventName: "workflow_run",
    requestReview: "false",
    prNumber: 0,
    event: fixture.event,
  });

  const { result } = await runGate(environment, fixture.github);

  assert.equal(result.report.gateOutcome, "success");
  assert.equal(fixture.github.stickyCreates.length, 0);
  assert.equal(fixture.github.stickyPatches.length, 1);
  assert.equal(fixture.github.stickyPatches[0].id, "301");
  assert.match(fixture.github.stickyPatches[0].body, /Diagnostic-only verifier observation/u);
  assert.doesNotMatch(fixture.github.stickyPatches[0].body, /Findings:|Review threads:/u);

  const malformed = {
    ...historical,
    body: historical.body.replace(
      `\n\n<!-- ${V2_STICKY_MARKER} -->`,
      `\n\nEdited visible presentation\n\n<!-- ${V2_STICKY_MARKER} -->`,
    ),
  };
  const malformedFixture = completionRuntimeFixture({ issueComments: [malformed] });
  const malformedEnvironment = runtimeEnvironment(context, {
    suffix: "report-completion-malformed-marker",
    operation: "report-completion",
    eventName: "workflow_run",
    requestReview: "false",
    prNumber: 0,
    event: malformedFixture.event,
  });
  const { result: malformedResult } = await runGate(
    malformedEnvironment,
    malformedFixture.github,
  );
  assert.equal(malformedResult.report.gateOutcome, "success");
  assert.deepEqual(malformedFixture.github.stickyCreates, []);
  assert.deepEqual(malformedFixture.github.stickyPatches, []);

  const associated = completionRuntimeFixture({
    pullRequests: verifierRun().pull_requests,
  });
  const associatedEnvironment = runtimeEnvironment(context, {
    suffix: "report-completion-associated-repo-ref",
    operation: "report-completion",
    eventName: "workflow_run",
    requestReview: "false",
    event: associated.event,
  });
  const { result: associatedResult } = await runGate(
    associatedEnvironment,
    associated.github,
  );
  assert.equal(associatedResult.report.gateOutcome, "success");
  assert.equal(associated.github.stickyCreates.length, 1);
});

test("report-completion rejects dispatch and does not persist a stale head/base/attempt", async (context) => {
  const dispatchGithub = createGitHubMock();
  const dispatchEnvironment = runtimeEnvironment(context, {
    suffix: "report-completion-dispatch-rejected",
    operation: "report-completion",
    eventName: "workflow_dispatch",
    requestReview: "false",
  });
  const { result: dispatch } = await runGate(dispatchEnvironment, dispatchGithub);
  assert.equal(dispatch.report.gateOutcome, "not_applicable");
  assert.deepEqual(dispatchGithub.calls, []);

  const staleCases = [
    ["head", { pullRequestSequence: [{}, { head: { sha: NEXT_HEAD } }] }],
    ["base", { pullRequestSequence: [{}, { base: { sha: NEXT_HEAD } }] }],
  ];
  for (const [suffix, githubOptions] of staleCases) {
    const fixture = completionRuntimeFixture(githubOptions);
    const environment = runtimeEnvironment(context, {
      suffix: `report-completion-stale-${suffix}`,
      operation: "report-completion",
      eventName: "workflow_run",
      requestReview: "false",
      prNumber: 0,
      event: fixture.event,
    });
    const { result } = await runGate(environment, fixture.github);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.deepEqual(fixture.github.stickyCreates, [], suffix);
    assert.deepEqual(fixture.github.stickyPatches, [], suffix);
    assert.deepEqual(fixture.github.requestBodies, [], suffix);
    assert.deepEqual(fixture.github.rerunRequests, [], suffix);
  }

  const oldSuccess = completionRuntimeFixture({
    currentRunOverrides: {
      run_attempt: 3,
      status: "in_progress",
      conclusion: null,
      updated_at: "2026-10-04T10:20:00Z",
    },
  });
  const oldSuccessEnvironment = runtimeEnvironment(context, {
    suffix: "report-completion-stale-attempt",
    operation: "report-completion",
    eventName: "workflow_run",
    requestReview: "false",
    prNumber: 0,
    event: oldSuccess.event,
  });
  const { result: staleAttempt } = await runGate(oldSuccessEnvironment, oldSuccess.github);
  assert.equal(staleAttempt.report.gateOutcome, "not_applicable");
  assert.deepEqual(oldSuccess.github.stickyCreates, []);
  assert.deepEqual(oldSuccess.github.stickyPatches, []);
});

test("failed first-attempt workflow_run requests Codex once without rerunning the verifier", async (context) => {
  const github = createGitHubMock();
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-first-attempt",
    eventName: "workflow_run",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.deepEqual(github.rerunRequests, []);
  assert.equal(github.stickyCreates.length, 0);
  assert.ok(github.calls.some(({ method, path }) =>
    method === "GET" &&
    path === `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml`
  ));
  assert.ok(github.calls.some(({ method, path }) =>
    method === "GET" && path === `/repos/${REPOSITORY}/actions/runs/7001`
  ));
});

test("auto request accepts the canonical verifier path qualified by a ref", async (context) => {
  const path = `.github/workflows/codex-review-gate.yml@refs/pull/${PR}/merge`;
  const run = verifierRun({ path });
  const github = createGitHubMock({
    verifierRuns: [run],
    verifierRunAttempts: [run],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-qualified-verifier-path",
    eventName: "workflow_run",
    operation: "begin-review",
    event: workflowRunEvent(run),
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.deepEqual(github.rerunRequests, []);
});

test("auto request requires the exact lowercase true repository-variable mapping", async (context) => {
  for (const value of ["true", "TRUE", "True", "false", "", undefined]) {
    const github = createGitHubMock();
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-variable-${value ?? "unset"}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });
    if (value === undefined) {
      delete environment.CODEX_REVIEW_GATE_AUTO_REQUEST;
    } else {
      environment.CODEX_REVIEW_GATE_AUTO_REQUEST = value;
    }

    const { result } = await runGate(environment, github);

    if (value === "true") {
      assert.equal(result.exitCode, 0);
      assert.equal(result.report.executionHealth, "healthy");
      assert.equal(result.report.gateOutcome, "pending");
      assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
    } else {
      assert.equal(result.exitCode, 1, String(value));
      assert.equal(result.report.gateOutcome, "not_applicable", String(value));
      assert.equal(result.report.recoveryCode, "unsupported_target", String(value));
      assert.deepEqual(github.calls, [], String(value));
      assert.deepEqual(github.requestBodies, [], String(value));
    }
    assert.deepEqual(github.rerunRequests, [], String(value));
  }
});

test("auto request adopts an exact-head/base canonical marker from another run", async (context) => {
  const github = createGitHubMock({
    issueComments: [workflowRequest({
      body: canonicalRequestBody(HEAD, { runId: "77" }),
    })],
    verifierRuns: [verifierRun({
      run_attempt: 2,
      status: "in_progress",
      conclusion: null,
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-cross-run-adoption",
    eventName: "workflow_run",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "reconcile");
  assert.match(result.report.reason, /was adopted; no new request was posted.*Reconcile the exact current head/u);
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("auto request deduplication follows the latest base-epoch identity", async (context) => {
  const epoch = baseRefChangedEvent({
    id: "BRE_current_base_epoch",
    createdAt: "2026-08-25T08:05:00Z",
  });
  const oldRequest = workflowRequest({
    body: canonicalRequestBody(HEAD, { runId: "77" }),
    created_at: "2026-08-25T08:00:00Z",
    updated_at: "2026-08-25T08:00:00Z",
  });
  const staleGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [oldRequest],
  });
  const staleEnvironment = runtimeEnvironment(context, {
    suffix: "auto-request-same-tuple-old-epoch",
    eventName: "workflow_run",
    operation: "begin-review",
  });
  const { result: staleResult } = await runGate(staleEnvironment, staleGitHub);
  assert.equal(staleResult.report.gateOutcome, "pending");
  assert.deepEqual(staleGitHub.requestBodies, [canonicalRequestBody()]);
  assert.doesNotMatch(staleResult.report.reason, /request 101 is adopted/u);

  const freshRequest = workflowRequest({
    body: canonicalRequestBody(HEAD, { runId: "88" }),
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const freshGitHub = createGitHubMock({
    baseEpochSequence: [epoch, epoch],
    issueComments: [freshRequest],
  });
  const freshEnvironment = runtimeEnvironment(context, {
    suffix: "auto-request-same-tuple-new-epoch-generation",
    eventName: "workflow_run",
    operation: "begin-review",
  });
  const { result: freshResult } = await runGate(freshEnvironment, freshGitHub);
  assert.equal(freshResult.report.gateOutcome, "pending");
  assert.equal(freshResult.report.recoveryCode, "reconcile");
  assert.match(freshResult.report.reason, /was adopted; no new request was posted/u);
  assert.deepEqual(freshGitHub.requestBodies, []);

  const ambiguousGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [workflowRequest({
      body: canonicalRequestBody(HEAD, { runId: "90" }),
      created_at: epoch.createdAt,
      updated_at: epoch.createdAt,
    })],
  });
  const ambiguousEnvironment = runtimeEnvironment(context, {
    suffix: "auto-request-same-second-epoch-boundary",
    eventName: "workflow_run",
    operation: "begin-review",
  });
  const { result: ambiguousResult } = await runGate(ambiguousEnvironment, ambiguousGitHub);
  assert.equal(ambiguousResult.report.gateOutcome, "pending");
  assert.equal(ambiguousResult.report.recoveryCode, "request_clean_generation");
  assert.match(ambiguousResult.report.reason, /Do not retry this begin-review invocation.*fresh unedited ordinary/iu);
  assert.match(ambiguousResult.nextAction, /after the current verifier run settles.*fresh unedited ordinary.*after the latest base epoch.*exact-head clean/iu);
  assert.deepEqual(ambiguousGitHub.requestBodies, []);

  const laterEpoch = baseRefChangedEvent({
    id: "BRE_returned_to_same_base",
    createdAt: "2026-08-25T08:08:00Z",
  });
  const driftingGitHub = createGitHubMock({
    baseEpochSequence: [epoch, laterEpoch],
    issueComments: [workflowRequest({
      body: canonicalRequestBody(HEAD, { runId: "99" }),
      created_at: "2026-08-25T08:06:00Z",
      updated_at: "2026-08-25T08:06:00Z",
    })],
  });
  const driftingEnvironment = runtimeEnvironment(context, {
    suffix: "auto-request-same-tuple-epoch-drift",
    eventName: "workflow_run",
    operation: "begin-review",
  });
  const { result: driftingResult } = await runGate(driftingEnvironment, driftingGitHub);
  assert.equal(driftingResult.report.gateOutcome, "pending");
  assert.equal(driftingResult.report.recoveryCode, "wait_then_reconcile");
  assert.match(driftingResult.report.reason, /base epoch changed before request adoption/iu);
  assert.deepEqual(driftingGitHub.requestBodies, []);

  const prePostDriftGitHub = createGitHubMock({
    baseEpochSequence: [epoch, laterEpoch],
    issueComments: [oldRequest],
  });
  const prePostDriftEnvironment = runtimeEnvironment(context, {
    suffix: "auto-request-same-tuple-epoch-drift-before-post",
    eventName: "workflow_run",
    operation: "begin-review",
  });
  const { result: prePostDriftResult } = await runGate(prePostDriftEnvironment, prePostDriftGitHub);
  assert.equal(prePostDriftResult.report.gateOutcome, "pending");
  assert.equal(prePostDriftResult.report.recoveryCode, "wait_then_reconcile");
  assert.match(prePostDriftResult.report.reason, /base epoch changed before review-request POST/iu);
  assert.deepEqual(prePostDriftGitHub.requestBodies, []);
});

test("auto request adopts multiple cross-run markers without a third request", async (context) => {
  const github = createGitHubMock({
    issueComments: [
      workflowRequest({ id: 101, body: canonicalRequestBody(HEAD, { runId: "77" }) }),
      workflowRequest({ id: 102, body: canonicalRequestBody(HEAD, { runId: "88" }) }),
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-cross-run-duplicates",
    eventName: "workflow_run",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.match(result.report.reason, /was adopted; no new request was posted/u);
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("auto request rejects stale PR head and same-head base movement", async (context) => {
  for (const [suffix, pullRequestOverrides] of [
    ["head", { head: { sha: NEXT_HEAD } }],
    ["base-sha", { base: { sha: NEXT_HEAD } }],
  ]) {
    const github = createGitHubMock({ pullRequestOverrides });
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-stale-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, suffix === "head" ? 1 : 0, suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.equal(result.report.recoveryCode, "refresh_head", suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
  }
});

test("auto request rechecks branch and default-base scope immediately before POST", async (context) => {
  for (const [suffix, options] of [
    ["head-ref", { pullRequestSequence: [{}, { head: { ref: "replaced" } }] }],
    ["default-branch", { repositorySequence: [{}, { default_branch: "release" }] }],
  ]) {
    const github = createGitHubMock(options);
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-pre-post-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.equal(result.report.recoveryCode, "refresh_head", suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
  }
});

test("auto request accepts the exact stacked base again immediately before POST", async (context) => {
  const verifier = verifierRun();
  verifier.pull_requests[0].base.ref = "feature-base";
  const github = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2 }),
    },
    verifierRuns: [verifier],
    verifierRunAttempts: [verifier],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-stacked-base-pre-post",
    eventName: "workflow_run",
    operation: "begin-review",
    event: workflowRunEvent(verifier),
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(parseCanonicalV2ReviewRequestBody(github.requestBodies[0]), {
    version: 2,
    repositoryId: String(REPO_ID),
    prNumber: String(PR),
    headSha: HEAD,
    baseSha: BASE,
    baseRef: "feature-base",
    baseRepositoryId: String(REPO_ID),
    runId: "123",
  });
});

test("auto request rejects stack or actual-base drift before POST", async (context) => {
  for (const [suffix, sequenceChange] of [
    ["membership", { stack: nativeStack({ position: 3 }) }],
    ["trunk-ref", { stack: nativeStack({ base: { ref: "release", sha: BASE } }) }],
    ["trunk-sha", { stack: nativeStack({ base: { ref: "main", sha: NEXT_HEAD } }) }],
    ["actual-base-ref", { base: { ref: "replacement-base" } }],
    ["actual-base-sha", { base: { sha: NEXT_HEAD } }],
  ]) {
    const verifier = verifierRun();
    verifier.pull_requests[0].base.ref = "feature-base";
    const github = createGitHubMock({
      pullRequestOverrides: {
        base: { ref: "feature-base" },
        stack: nativeStack({ position: 2 }),
      },
      pullRequestSequence: [{}, sequenceChange],
      verifierRuns: [verifier],
      verifierRunAttempts: [verifier],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `auto-stacked-drift-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
      event: workflowRunEvent(verifier),
    });

    const { result } = await runGate(environment, github);

    const actualBaseDrift = suffix.startsWith("actual-base-");
    assert.equal(result.report.gateOutcome, actualBaseDrift ? "not_applicable" : "pending", suffix);
    assert.equal(
      result.report.recoveryCode,
      actualBaseDrift ? "refresh_head" : "wait_then_reconcile",
      `${suffix}: ${result.report.reason}`,
    );
    assert.deepEqual(github.requestBodies, [], suffix);
  }
  const grownVerifier = verifierRun();
  grownVerifier.pull_requests[0].base.ref = "feature-base";
  const grownGithub = createGitHubMock({
    pullRequestOverrides: {
      base: { ref: "feature-base" },
      stack: nativeStack({ position: 2, size: 3 }),
    },
    pullRequestSequence: [{}, { stack: nativeStack({ position: 2, size: 4 }) }],
    verifierRuns: [grownVerifier],
    verifierRunAttempts: [grownVerifier],
  });
  const grownEnvironment = runtimeEnvironment(context, {
    suffix: "auto-stacked-size-growth",
    eventName: "workflow_run",
    operation: "begin-review",
    event: workflowRunEvent(grownVerifier),
  });
  const { result: grownResult } = await runGate(grownEnvironment, grownGithub);
  assert.equal(grownResult.report.gateOutcome, "pending", grownResult.report.reason);
  assert.equal(grownGithub.requestBodies.length, 1);
});

test("auto request requires a protected default-branch controller launch", async (context) => {
  const github = createGitHubMock();
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-unprotected-launch",
    eventName: "workflow_run",
    operation: "begin-review",
  });
  environment.GITHUB_REF = "refs/heads/feature";

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "unsupported_target");
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("auto request rejects wrong event source and non-first verifier attempts", async (context) => {
  for (const [suffix, event] of [
    ["wrong-action", workflowRunEvent(verifierRun(), { action: "requested" })],
    ["wrong-event", workflowRunEvent(verifierRun({ event: "push" }))],
    ["not-failure", workflowRunEvent(verifierRun({ conclusion: "success" }))],
    ["rerun-attempt", workflowRunEvent(verifierRun({ run_attempt: 2 }))],
    ["wrong-workflow", workflowRunEvent(verifierRun({ path: ".github/workflows/other.yml" }))],
    ["wrong-repository", workflowRunEvent(verifierRun({
      repository: { id: 9, full_name: "other/repo" },
    }))],
    ["two-prs", workflowRunEvent(verifierRun({
      pull_requests: [verifierRun().pull_requests[0], {
        ...verifierRun().pull_requests[0],
        number: PR + 1,
      }],
    }))],
    ["wrong-pr", workflowRunEvent(verifierRun({
      pull_requests: [{ ...verifierRun().pull_requests[0], number: PR + 1 }],
    }))],
  ]) {
    const github = createGitHubMock();
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-invalid-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
      event,
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
  }
});

test("auto request refetch rejects changed workflow, run, and PR association", async (context) => {
  for (const [suffix, options] of [
    ["workflow-id", {
      requestInterceptor: ({ method, path }) =>
        method === "GET" &&
        path === `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml`
          ? jsonResponse({
              id: 6002,
              name: "Codex Review Gate Verifier",
              path: ".github/workflows/codex-review-gate.yml",
            })
          : undefined,
    }],
    ["run-workflow-id", { verifierRuns: [verifierRun({ workflow_id: 6002 })] }],
    ["run-source", { verifierRuns: [verifierRun({ event: "push" })] }],
    ["first-attempt-success", {
      verifierRunAttempts: [verifierRun({ conclusion: "success" })],
    }],
    ["current-merge-changed", {
      pullRequestOverrides: { merge_commit_sha: NEXT_HEAD },
    }],
    ["live-association-advanced", { verifierRuns: [verifierRun({
      pull_requests: [{
        ...verifierRun().pull_requests[0],
        head: { ...verifierRun().pull_requests[0].head, sha: NEXT_HEAD },
      }],
    })] }],
    ["run-base-ref", { verifierRuns: [verifierRun({
      pull_requests: [{
        ...verifierRun().pull_requests[0],
        base: { ...verifierRun().pull_requests[0].base, ref: "release" },
      }],
    })] }],
    ["run-base-repository", { verifierRuns: [verifierRun({
      pull_requests: [{
        ...verifierRun().pull_requests[0],
        base: {
          ...verifierRun().pull_requests[0].base,
          repo: { id: 9, full_name: "other/repo" },
        },
      }],
    })] }],
    ["run-base-repository-url", { verifierRuns: [verifierRun({
      pull_requests: [{
        ...verifierRun().pull_requests[0],
        base: {
          ...verifierRun().pull_requests[0].base,
          repo: {
            ...verifierRun().pull_requests[0].base.repo,
            url: "https://api.github.com/repos/other/repo",
          },
        },
      }],
    })] }],
  ]) {
    const github = createGitHubMock(options);
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-refetch-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
  }
});

test("auto request preserves an exact failed attempt 1 across same-run retries", async (context) => {
  for (const [suffix, latestAttempt] of [
    ["running", { run_attempt: 2, status: "in_progress", conclusion: null }],
    ["failed", { run_attempt: 2, status: "completed", conclusion: "failure" }],
  ]) {
    const github = createGitHubMock({
      verifierRuns: [verifierRun(latestAttempt)],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-same-run-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.executionHealth, "healthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.deepEqual(github.requestBodies, [canonicalRequestBody()], suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
    assert.ok(github.calls.some(({ method, path }) =>
      method === "GET" &&
      path === `/repos/${REPOSITORY}/actions/runs/7001/attempts/1`
    ), suffix);
  }
});

test("auto request fails closed when a later same-run attempt succeeds or is inconclusive", async (context) => {
  for (const [suffix, latestAttempt] of [
    ["success", { run_attempt: 2, status: "completed", conclusion: "success" }],
    ["cancelled", { run_attempt: 2, status: "completed", conclusion: "cancelled" }],
    ["timed-out", { run_attempt: 2, status: "completed", conclusion: "timed_out" }],
    ["unknown-status", { run_attempt: 2, status: "unknown", conclusion: null }],
  ]) {
    const github = createGitHubMock({
      verifierRuns: [verifierRun(latestAttempt)],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-same-run-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 0, suffix);
    assert.equal(result.report.gateOutcome, "not_applicable", suffix);
    assert.deepEqual(github.requestBodies, [], suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
  }
});

test("late failed workflow_run cannot request after a newer same-head verifier", async (context) => {
  const github = createGitHubMock({
    verifierRuns: [
      verifierRun(),
      verifierRun({ id: 7002, run_number: 42, conclusion: "success" }),
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-superseded",
    eventName: "workflow_run",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.match(result.report.reason, /no longer the current canonical verifier/iu);
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("newer verifier appearing only in the pre-POST inventory suppresses auto request", async (context) => {
  let inventoryReads = 0;
  const github = createGitHubMock({
    requestInterceptor: ({ method, path }) => {
      if (
        method !== "GET" ||
        path !== `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
      ) {
        return undefined;
      }
      inventoryReads += 1;
      return jsonResponse(inventoryReads === 1
        ? { total_count: 1, workflow_runs: [verifierRun()] }
        : {
            total_count: 2,
            workflow_runs: [
              verifierRun(),
              verifierRun({ id: 7002, run_number: 42, conclusion: "success" }),
            ],
          });
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-pre-post-newer-run",
    eventName: "workflow_run",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(inventoryReads, 2);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "refresh_head");
  assert.match(result.report.reason, /no longer the current canonical verifier/iu);
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.rerunRequests, []);
});

test("auto verifier selection ignores newer noncanonical ignored-edit runs", async (context) => {
  const canonical = verifierRun();
  const ignoredEdit = verifierRun({
    id: 7002,
    run_number: 42,
    display_title: `codex-review-gate-ignored-edit/${PR}/${TEST_MERGE}`,
    conclusion: "skipped",
    html_url: `https://github.com/${REPOSITORY}/actions/runs/7002`,
  });
  const canonicalGitHub = createGitHubMock({
    verifierRuns: [canonical, ignoredEdit],
    verifierRunAttempts: [canonical],
  });
  const canonicalEnvironment = runtimeEnvironment(context, {
    suffix: "auto-ignored-edit-does-not-replace-canonical",
    eventName: "workflow_run",
    operation: "begin-review",
    event: workflowRunEvent(canonical),
  });
  const { result: canonicalResult } = await runGate(canonicalEnvironment, canonicalGitHub);
  assert.equal(canonicalResult.report.gateOutcome, "pending");
  assert.deepEqual(canonicalGitHub.requestBodies, [canonicalRequestBody()]);
  assert.equal(
    canonicalGitHub.calls.some(({ path }) =>
      path === `/repos/${REPOSITORY}/actions/runs/7002/attempts/1/jobs`
    ),
    false,
  );

  const ignoredGitHub = createGitHubMock({
    verifierRuns: [canonical, ignoredEdit],
    verifierRunAttempts: [ignoredEdit],
  });
  const ignoredEnvironment = runtimeEnvironment(context, {
    suffix: "auto-ignored-edit-does-not-trigger-request",
    eventName: "workflow_run",
    operation: "begin-review",
    event: workflowRunEvent(ignoredEdit),
  });
  const { result: ignoredResult } = await runGate(ignoredEnvironment, ignoredGitHub);
  assert.equal(ignoredResult.report.gateOutcome, "not_applicable");
  assert.deepEqual(ignoredGitHub.requestBodies, []);
  assert.equal(
    ignoredGitHub.calls.some(({ path }) =>
      path === `/repos/${REPOSITORY}/actions/runs/7002/attempts/1/jobs`
    ),
    false,
  );
});

test("unknown auto-request POST is adopted only on exact readback and never reruns", async (context) => {
  for (const [suffix, postUnknownReread, expectedExit] of [
    ["visible", "visible", 0],
    ["hidden", "hidden", 1],
  ]) {
    const github = createGitHubMock({ postUnknownAfterCreate: true, postUnknownReread });
    const environment = runtimeEnvironment(context, {
      suffix: `auto-request-post-unknown-${suffix}`,
      eventName: "workflow_run",
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, expectedExit, suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, expectedExit === 0 ? "reconcile" : "retry_begin");
    assert.equal(result.report.retrySafe, false, suffix);
    assert.equal(github.requestBodies.length, 1, suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
    assert.deepEqual(github.stickyCreates, [], suffix);
    if (expectedExit === 0) {
      assert.match(result.report.reason, /was adopted; no new request was posted/u);
    }
  }
});

test("unknown auto POST can adopt another run's visible exact-scope marker without retry", async (context) => {
  const github = createGitHubMock({
    postUnknownAfterCreate: true,
    postUnknownReread: "hidden",
    postUnknownConcurrentComments: [workflowRequest({
      body: canonicalRequestBody(HEAD, { runId: "77" }),
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "auto-request-unknown-other-run-visible",
    eventName: "workflow_run",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.match(result.report.reason, /was adopted; no new request was posted/u);
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.deepEqual(github.rerunRequests, []);
});

test("begin-review does not adopt an existing same-second edited canonical request", async (context) => {
  const edited = workflowRequest({
    last_edited_at: "2026-08-25T08:00:00.500Z",
    graphql_updated_at: "2026-08-25T08:00:00.500Z",
  });
  const github = createGitHubMock({ issueComments: [edited] });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-existing-same-second-edit",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.deepEqual(github.requestBodies, [canonicalRequestBody()]);
  assert.equal(
    github.calls.some(({ path, body }) =>
      path === "/graphql" &&
      body?.query?.includes("CodexReviewGateDeletedComments") &&
      body.query.includes("lastEditedAt")
    ),
    true,
  );
});

for (const [suffix, postUnknownAfterCreate] of [
  ["created-refetch", false],
  ["unknown-post-reread", true],
]) {
  test(`begin-review rejects a same-second edited request on ${suffix}`, async (context) => {
    const github = createGitHubMock({
      postUnknownAfterCreate,
      createdCommentOverrides: {
        last_edited_at: "2026-08-25T09:00:00.500Z",
        graphql_updated_at: "2026-08-25T09:00:00.500Z",
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `begin-same-second-edit-${suffix}`,
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "retry_begin", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.equal(github.requestBodies.length, 1, suffix);
    assert.equal(
      github.calls.some(({ path, body }) =>
        path === "/graphql" &&
        body?.query?.includes("CodexReviewGateDeletedComments") &&
        body.query.includes("lastEditedAt")
      ),
      true,
      suffix,
    );
  });
}

test("begin-review cannot forget an edit observed before post-verification fallback", async (context) => {
  const editedAt = "2026-08-25T09:00:00.500Z";
  const github = createGitHubMock({
    deletedCommentResponseMutator: (response, { snapshotIndex }) => {
      if (snapshotIndex !== 1) return response;
      const mutated = structuredClone(response);
      const created = mutated.data.repository.pullRequest.comments.nodes.find(
        ({ databaseId }) => databaseId === "10000",
      );
      if (created) {
        created.updatedAt = editedAt;
        created.lastEditedAt = editedAt;
      }
      return mutated;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-post-verification-edit-rollback",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "retry_begin");
  assert.equal(result.report.retrySafe, false);
  assert.equal(github.requestBodies.length, 1);
  assert.match(
    result.report.reason,
    /(?:edit metadata.*10000.*moved backwards|(?:graphql )?issue-comment 10000 (?:changed|updatedAt changed))/iu,
  );
});

test("begin-review cannot waive observed provider activity after an unknown POST reread adds the summary marker", async (context) => {
  const providerActivity = findingIssueComment(HEAD, {
    id: 315,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
  });
  const summary = officialReviewSummaryComment({
    id: providerActivity.id,
    created_at: providerActivity.created_at,
    updated_at: "2026-08-25T09:00:00Z",
  });
  const createdRequest = workflowRequest({
    id: 10_000,
    created_at: "2026-08-25T09:00:00Z",
    updated_at: "2026-08-25T09:00:00Z",
  });
  const priorRequest = workflowRequest({
    body: canonicalRequestBody(HEAD, { runId: "77" }),
  });
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [priorRequest, providerActivity],
      [priorRequest, summary, createdRequest],
    ],
    pullRequestOverrides: { comments: 2 },
    postUnknownAfterCreate: true,
  });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-summary-marker-cannot-waive-observed-activity",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "retry_begin");
  assert.equal(result.report.retrySafe, false);
  assert.equal(github.requestBodies.length, 1);
  assert.match(
    result.report.reason,
    /Previously observed rest issue-comment 315 disappeared/iu,
  );
  assert.equal(github.statusWrites.some(({ state }) => state === "success"), false);
});

test("begin-review cannot replace a previously observed deletion identity", async (context) => {
  const first = deletedCommentEvent({ id: "CDE_begin_E" });
  const replacement = deletedCommentEvent({
    id: "CDE_begin_F",
    createdAt: "2026-08-25T08:03:00Z",
  });
  for (const [suffix, options] of [
    ["post-create-history", {}],
    ["known-post-fallback", { failDirectHistory: true }],
    ["unknown-post-fallback", { postUnknownAfterCreate: true }],
  ]) {
    let historyRequests = 0;
    const github = createGitHubMock({
      deletedCommentEventSnapshots: [
        [first],
        [replacement],
        [replacement],
        [replacement],
      ],
      postUnknownAfterCreate: options.postUnknownAfterCreate === true,
      requestInterceptor: options.failDirectHistory
        ? ({ method, path, body }) => {
            if (
              method !== "POST" ||
              path !== "/graphql" ||
              !body?.query?.includes("CodexReviewGateDeletedComments") ||
              (body.variables?.includeDeleted === false &&
                body.variables?.includeComments === false)
            ) {
              return undefined;
            }
            historyRequests += 1;
            if (historyRequests >= 2 && historyRequests <= 4) {
              return jsonResponse({ message: "synthetic history transport failure" }, 502);
            }
            return undefined;
          }
        : null,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `begin-deletion-identity-${suffix}`,
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "retry_begin", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.equal(github.requestBodies.length, 1, suffix);
    assert.match(
      result.report.reason,
      /CDE_begin_E.*disappeared from later inventory/iu,
      suffix,
    );
  }
});

test("begin-review latches identical history duplicates before a top-level GraphQL failure", async (context) => {
  const oldDeletion = deletedCommentEvent({
    id: "CDE_begin_duplicate",
    createdAt: "2026-08-25T07:00:00Z",
  });
  for (const [suffix, options, expectedReason] of [
    ["issue-comment", {}, /issue-comment 10000 appeared more than once/iu],
    ["deleted-comment", {
      deletedCommentEvents: [oldDeletion],
    }, /deleted-comment event CDE_begin_duplicate appeared more than once/iu],
  ]) {
    const github = createGitHubMock({
      ...options,
      deletedCommentResponseMutator: (response, { snapshotIndex }) => {
        if (snapshotIndex !== 1) return response;
        const mutated = structuredClone(response);
        const connection = suffix === "issue-comment"
          ? mutated.data.repository.pullRequest.comments
          : mutated.data.repository.pullRequest.timelineItems;
        connection.nodes.push(structuredClone(connection.nodes[0]));
        mutated.errors = [{ message: "synthetic partial GraphQL failure" }];
        return mutated;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `begin-identical-history-duplicate-${suffix}`,
      operation: "begin-review",
    });

    const { result } = await runGate(environment, github);

    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "retry_begin", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.equal(github.requestBodies.length, 1, suffix);
    assert.match(result.report.reason, expectedReason, suffix);
  }
});

test("begin-review latches created exact-refetch content before history transport failure", async (context) => {
  let historyRequests = 0;
  let createdRefetches = 0;
  const github = createGitHubMock({
    commentRefetchMutator: (comment) => {
      if (String(comment.id) !== "10000") return comment;
      createdRefetches += 1;
      return createdRefetches === 1
        ? { ...comment, body: "synthetic tampered created request" }
        : comment;
    },
    requestInterceptor: ({ method, path, body }) => {
      if (
        method !== "POST" ||
        path !== "/graphql" ||
        !body?.query?.includes("CodexReviewGateDeletedComments") ||
        (body.variables?.includeDeleted === false &&
          body.variables?.includeComments === false)
      ) {
        return undefined;
      }
      historyRequests += 1;
      if (historyRequests >= 2 && historyRequests <= 4) {
        return jsonResponse({ message: "synthetic history transport failure" }, 502);
      }
      return undefined;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-created-refetch-before-history-failure",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "retry_begin");
  assert.equal(result.report.retrySafe, false);
  assert.equal(github.requestBodies.length, 1);
  assert.match(
    result.report.reason,
    /Previously observed rest issue-comment 10000 changed/iu,
  );
});

test("begin-review cannot replace a known created id with another same-run marker", async (context) => {
  const tamperedCreated = workflowRequest({
    id: 10_000,
    body: "synthetic tampered created request",
    created_at: "2026-08-25T09:00:00Z",
    updated_at: "2026-08-25T09:00:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-10000`,
  });
  const alternate = workflowRequest({
    id: 10_001,
    created_at: "2026-08-25T09:00:01Z",
    updated_at: "2026-08-25T09:00:01Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-10001`,
  });
  let historyRequests = 0;
  const github = createGitHubMock({
    issueCommentSnapshots: [
      [],
      [tamperedCreated, alternate],
      [tamperedCreated, alternate],
    ],
    pullRequestOverrides: { comments: 0 },
    commentRefetchMutator: (comment) =>
      String(comment.id) === "10000" ? tamperedCreated : comment,
    requestInterceptor: ({ method, path, body }) => {
      if (
        method !== "POST" ||
        path !== "/graphql" ||
        !body?.query?.includes("CodexReviewGateDeletedComments") ||
        (body.variables?.includeDeleted === false &&
          body.variables?.includeComments === false)
      ) {
        return undefined;
      }
      historyRequests += 1;
      if (historyRequests >= 2 && historyRequests <= 4) {
        return jsonResponse({ message: "synthetic history transport failure" }, 502);
      }
      return undefined;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-created-id-cannot-be-substituted",
    operation: "begin-review",
  });

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "retry_begin");
  assert.equal(result.report.retrySafe, false);
  assert.equal(github.requestBodies.length, 1);
  assert.match(result.report.reason, /POST visibility remains unknown/iu);
});

test("unknown begin-review POST is reconciled by exact same-run reread without duplication", async (context) => {
  const github = createGitHubMock({ postUnknownAfterCreate: true });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-unknown",
    operation: "begin-review",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.equal(result.report.retrySafe, false);
  assert.equal(github.requestBodies.length, 1);
});

for (const postUnknownReread of ["hidden", "failure"]) {
  test(`unknown begin-review POST with ${postUnknownReread} visibility is not immediately retry-safe`, async (context) => {
    const github = createGitHubMock({
      postUnknownAfterCreate: true,
      postUnknownReread,
    });
    const environment = runtimeEnvironment(context, {
      suffix: `begin-unknown-${postUnknownReread}`,
      operation: "begin-review",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.executionHealth, "unhealthy");
    assert.equal(result.report.gateOutcome, "pending");
    assert.equal(result.report.recoveryCode, "retry_begin");
    assert.equal(result.report.retrySafe, false);
    assert.equal(github.requestBodies.length, 1);
    assert.deepEqual(github.statusWrites, []);
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, /Wait for the exact same-run request marker to settle/u);
    assert.match(summary, /rerun the original workflow run/u);
    assert.doesNotMatch(summary, /Retry the identical begin-review invocation/u);
  });
}

test("begin-review pre-POST safe-read exhaustion is a safe retry of begin", async (context) => {
  let commentReads = 0;
  const github = createGitHubMock({
    requestInterceptor: ({ method, path }) => {
      if (
        method === "GET" &&
        path === `/repos/${REPOSITORY}/issues/${PR}/comments`
      ) {
        commentReads += 1;
        if (commentReads <= 3) {
          return jsonResponse({ message: "synthetic pre-POST read failure" }, 502);
        }
      }
      return undefined;
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "begin-pre-post-safe-read-exhausted",
    operation: "begin-review",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "retry_begin");
  assert.equal(result.report.retrySafe, true);
  assert.equal(github.requestBodies.length, 0);
  assert.equal(github.stickyCreates.length, 1);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  for (const diagnostic of [summary, github.stickyCreates[0]]) {
    assert.match(diagnostic, /Retry the identical exact-head begin-review invocation/u);
    assert.doesNotMatch(diagnostic, /Wait for the exact same-run request marker/u);
  }
});

test("begin-review keeps every post-attempt verification failure retry-unsafe", async (context) => {
  const pullRequestPath = `/repos/${REPOSITORY}/pulls/${PR}`;
  const cases = [
    {
      suffix: "begin-unknown-scope-read-failure",
      options: (() => {
        let pullRequestReads = 0;
        return {
          postUnknownAfterCreate: true,
          requestInterceptor: ({ method, path }) => {
            if (method === "GET" && path === pullRequestPath) {
              pullRequestReads += 1;
              if (pullRequestReads >= 3) {
                return jsonResponse({ message: "synthetic final scope failure" }, 502);
              }
            }
            return undefined;
          },
        };
      })(),
    },
    {
      suffix: "begin-created-exact-refetch-failure",
      options: {
        requestInterceptor: ({ method, path }) => {
          if (
            method === "GET" &&
            /^\/repos\/owner\/repo\/issues\/comments\/10000$/u.test(path)
          ) {
            return jsonResponse({ message: "synthetic exact refetch failure" }, 502);
          }
          return undefined;
        },
      },
    },
    {
      suffix: "begin-created-exact-refetch-403",
      options: {
        requestInterceptor: ({ method, path }) => {
          if (
            method === "GET" &&
            /^\/repos\/owner\/repo\/issues\/comments\/10000$/u.test(path)
          ) {
            return jsonResponse({ message: "synthetic exact refetch denial" }, 403);
          }
          return undefined;
        },
      },
    },
    {
      suffix: "begin-created-final-scope-failure",
      options: (() => {
        let pullRequestReads = 0;
        return {
          requestInterceptor: ({ method, path }) => {
            if (method === "GET" && path === pullRequestPath) {
              pullRequestReads += 1;
              if (pullRequestReads >= 3) {
                return jsonResponse({ message: "synthetic final scope failure" }, 502);
              }
            }
            return undefined;
          },
        };
      })(),
    },
    {
      suffix: "begin-created-final-scope-403",
      options: (() => {
        let pullRequestReads = 0;
        return {
          requestInterceptor: ({ method, path }) => {
            if (method === "GET" && path === pullRequestPath) {
              pullRequestReads += 1;
              if (pullRequestReads >= 3) {
                return jsonResponse({ message: "synthetic final scope denial" }, 403);
              }
            }
            return undefined;
          },
        };
      })(),
    },
    {
      suffix: "begin-created-final-scope-closed",
      options: {
        pullRequestSequence: [{}, {}, { state: "closed" }],
      },
    },
    {
      suffix: "begin-created-final-scope-draft",
      options: {
        pullRequestSequence: [{}, {}, { draft: true }],
      },
    },
    {
      suffix: "begin-created-final-scope-test-merge-changed",
      options: {
        pullRequestSequence: [{}, {}, { merge_commit_sha: NEXT_HEAD }],
      },
    },
    {
      suffix: "begin-created-final-scope-base-changed",
      options: {
        pullRequestSequence: [{}, {}, { base: { sha: NEXT_HEAD } }],
      },
    },
  ];

  for (const { suffix, options } of cases) {
    const github = createGitHubMock(options);
    const environment = runtimeEnvironment(context, {
      suffix,
      operation: "begin-review",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.equal(result.report.executionHealth, "unhealthy", suffix);
    assert.equal(result.report.gateOutcome, "pending", suffix);
    assert.equal(result.report.recoveryCode, "retry_begin", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.equal(github.requestBodies.length, 1, suffix);
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.match(summary, /Wait for the exact same-run request marker to settle/u, suffix);
    assert.doesNotMatch(summary, /Retry the identical exact-head begin-review invocation/u, suffix);
  }
});

test("begin-review terminal paths reread exact PR scope and never add stale diagnostics", async (context) => {
  const existingGitHub = createGitHubMock({
    issueComments: [workflowRequest()],
    pullRequestSequence: [{}, { head: { sha: NEXT_HEAD } }],
  });
  const existingEnvironment = runtimeEnvironment(context, {
    suffix: "begin-existing-stale",
    operation: "begin-review",
  });
  const { result: existing } = await runGate(existingEnvironment, existingGitHub);
  assert.equal(existing.report.gateOutcome, "not_applicable");
  assert.deepEqual(existingGitHub.requestBodies, []);
  assert.deepEqual(existingGitHub.stickyCreates, []);
  assert.deepEqual(existingGitHub.stickyPatches, []);

  const disabledGitHub = createGitHubMock({
    pullRequestSequence: [{}, { state: "closed" }],
  });
  const disabledEnvironment = runtimeEnvironment(context, {
    suffix: "begin-disabled-stale",
    operation: "begin-review",
    requestReview: "false",
  });
  const { result: disabled } = await runGate(disabledEnvironment, disabledGitHub);
  assert.equal(disabled.report.gateOutcome, "not_applicable");
  assert.deepEqual(disabledGitHub.requestBodies, []);
  assert.deepEqual(disabledGitHub.stickyCreates, []);

  const unknownGitHub = createGitHubMock({
    postUnknownAfterCreate: true,
    pullRequestSequence: [{}, {}, { head: { sha: NEXT_HEAD } }],
  });
  const unknownEnvironment = runtimeEnvironment(context, {
    suffix: "begin-unknown-stale",
    operation: "begin-review",
  });
  const { result: unknown } = await runGate(unknownEnvironment, unknownGitHub);
  assert.equal(unknown.report.executionHealth, "healthy");
  assert.equal(unknown.report.gateOutcome, "not_applicable");
  assert.equal(unknown.report.recoveryCode, "refresh_head");
  assert.equal(unknown.report.retrySafe, false);
  assert.equal(unknownGitHub.requestBodies.length, 1);
  assert.deepEqual(unknownGitHub.stickyCreates, []);
  assert.deepEqual(unknownGitHub.stickyPatches, []);
});

test("healthy findings block the native verifier without any status projection", async (context) => {
  const github = createGitHubMock({
    issueComments: [ordinaryRequest(), findingIssueComment(HEAD)],
  });
  const environment = runtimeEnvironment(context, { suffix: "native-finding" });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(result.report.recoveryCode, "fix_findings");
  assert.deepEqual(github.statusWrites, []);
  assert.equal(github.calls.some(({ path }) => path.includes("/statuses/")), false);
});

test("default UI reconcile ignores request_review after exact binding and reruns A+1", async (context) => {
  const github = createGitHubMock();
  const environment = runtimeEnvironment(context, {
    suffix: "manual-controller-rerun",
    eventName: "workflow_dispatch",
  });
  const event = JSON.parse(readFileSync(environment.GITHUB_EVENT_PATH, "utf8"));
  assert.equal(environment.OPERATION_INPUT, "reconcile");
  assert.equal(environment.REQUEST_REVIEW_INPUT, "true");
  assert.equal(event.inputs.operation, "reconcile");
  assert.equal(event.inputs.request_review, true);
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(github.rerunRequests, ["7001"]);
  assert.equal(
    github.calls.some(({ path }) =>
      path === `/repos/${REPOSITORY}/actions/runs/7001/attempts/2/jobs`
    ),
    true,
  );
  assert.equal(
    github.calls.some(({ path }) => path === `/repos/${REPOSITORY}/check-runs/9001`),
    true,
  );
  assert.deepEqual(github.statusWrites, []);
});

test("manual reconcile binds request_review before ignoring its business value", async (context) => {
  const environment = runtimeEnvironment(context, {
    suffix: "manual-controller-request-review-tamper",
    eventName: "workflow_dispatch",
    requestReview: "false",
    event: workflowDispatchEvent({ requestReview: true }),
  });
  const result = await runV2GateCli({
    environment,
    fetchImpl: async () => { throw new Error("fetch must not run"); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "unsupported_target");
  assert.match(result.report.reason, /exact controller operation/u);
});

test("controller reports create_verifier_run when the current feature head has no verifier", async (context) => {
  const github = createGitHubMock({ verifierRuns: [] });
  const environment = runtimeEnvironment(context, {
    suffix: "missing-verifier",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "not_applicable");
  assert.equal(result.report.recoveryCode, "create_verifier_run");
  assert.equal(result.report.retrySafe, false);
  assert.deepEqual(github.rerunRequests, []);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /convert a ready PR to draft and mark it ready again/iu);
});

test("an unobservable verifier rerun remains fail-closed and is never posted twice", async (context) => {
  const github = createGitHubMock({ verifierRerunAdvances: false });
  const environment = runtimeEnvironment(context, {
    suffix: "unobservable-rerun",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.deepEqual(github.rerunRequests, ["7001"]);
});

test("post-rerun safe-read exhaustion is retry-unsafe for reconcile and begin-review", async (context) => {
  for (const operation of ["reconcile", "begin-review"]) {
    const github = createGitHubMock({
      requestInterceptor: ({ method, path }) => {
        if (
          method === "GET" &&
          path === `/repos/${REPOSITORY}/actions/runs/7001`
        ) {
          return jsonResponse({ message: "synthetic post-rerun read failure" }, 502);
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `post-rerun-safe-read-${operation}`,
      operation,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, operation);
    assert.equal(result.report.executionHealth, "unhealthy", operation);
    assert.equal(result.report.gateOutcome, "pending", operation);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", operation);
    assert.equal(result.report.retrySafe, false, operation);
    assert.match(result.report.reason, /may have been submitted/iu, operation);
    assert.deepEqual(github.rerunRequests, ["7001"], operation);
    assert.equal(github.requestBodies.length, operation === "begin-review" ? 1 : 0);
  }
});

test("controller requires the exact verifier display-title execution receipt", async (context) => {
  const missingTitle = verifierRun();
  delete missingTitle.display_title;
  for (const [suffix, run] of [
    ["missing", missingTitle],
    ["wrong", verifierRun({
      display_title: `codex-review-gate-verifier/${PR}/${NEXT_HEAD}`,
    })],
  ]) {
    const github = createGitHubMock({ verifierRuns: [run] });
    const environment = runtimeEnvironment(context, {
      suffix: `verifier-display-title-${suffix}`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, suffix);
    assert.notEqual(result.report.gateOutcome, "success", suffix);
    assert.equal(result.report.retrySafe, false, suffix);
    assert.deepEqual(github.rerunRequests, [], suffix);
  }

  const refetchGitHub = createGitHubMock({
    requestInterceptor: ({ method, path }) => {
      if (method === "GET" && path === `/repos/${REPOSITORY}/actions/runs/7001`) {
        return jsonResponse(verifierRun({
          run_attempt: 2,
          status: "queued",
          conclusion: null,
          display_title: `codex-review-gate-verifier/${PR}/${NEXT_HEAD}`,
        }));
      }
      return undefined;
    },
  });
  const refetchEnvironment = runtimeEnvironment(context, {
    suffix: "verifier-display-title-refetch",
    eventName: "workflow_dispatch",
  });
  const { result: refetchResult } = await runGate(refetchEnvironment, refetchGitHub);
  assert.equal(refetchResult.exitCode, 1);
  assert.equal(refetchResult.report.gateOutcome, "pending");
  assert.equal(refetchResult.report.recoveryCode, "wait_then_reconcile");
  assert.equal(refetchResult.report.retrySafe, false);
  assert.deepEqual(refetchGitHub.rerunRequests, ["7001"]);
});

test("controller binds REST run, job, and CheckRun to feature head while verifier launch uses test-merge", async (context) => {
  const verifierEnvironment = runtimeEnvironment(context, {
    suffix: "feature-head-rest-verifier-launch",
  });
  const { result: verifierResult } = await runGate(
    verifierEnvironment,
    createGitHubMock(),
  );
  assert.notEqual(verifierResult.report.gateOutcome, "success");
  assert.equal(verifierEnvironment.GITHUB_SHA, TEST_MERGE);
  assert.equal(verifierEnvironment.GITHUB_REF, `refs/pull/${PR}/merge`);
  assert.equal(verifierRun().head_sha, HEAD);
  assert.equal(verifierJob().head_sha, HEAD);
  assert.equal(verifierCheckRun().head_sha, HEAD);

  const github = createGitHubMock({
    verifierRuns: [verifierRun({
      head_sha: HEAD,
      path: `.github/workflows/codex-review-gate.yml@refs/pull/${PR}/merge`,
    })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "head-associated-verifier-run",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(github.rerunRequests, ["7001"]);
  const inventoryCall = github.calls.find(({ path }) =>
    path === `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
  );
  assert.equal(inventoryCall.search.includes(`head_sha=${HEAD}`), true);
  assert.equal(inventoryCall.search.includes(`head_sha=${TEST_MERGE}`), false);
});

test("Linux self-hosted controller reaches healthy verifier-rerun outcome", async (context) => {
  const github = createGitHubMock();
  const environment = runtimeEnvironment(context, {
    suffix: "self-hosted-controller",
    eventName: "workflow_dispatch",
  });
  environment.RUNNER_ENVIRONMENT = "self-hosted";

  const { result } = await runGate(environment, github);

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_provider");
  assert.deepEqual(github.rerunRequests, ["7001"]);
  assert.deepEqual(github.statusWrites, []);
});

test("controller rejects verifier REST objects attached to the test-merge SHA", async (context) => {
  for (const fixture of ["run", "job", "check"]) {
    const github = createGitHubMock({
      verifierRuns: [verifierRun(fixture === "run" ? { head_sha: TEST_MERGE } : {})],
      requestInterceptor: ({ method, path }) => {
        if (
          fixture === "job" &&
          method === "GET" &&
          path === `/repos/${REPOSITORY}/actions/runs/7001/attempts/2/jobs`
        ) {
          return jsonResponse({
            total_count: 1,
            jobs: [verifierJob({ head_sha: TEST_MERGE })],
          });
        }
        if (
          fixture === "check" &&
          method === "GET" &&
          path === `/repos/${REPOSITORY}/check-runs/9001`
        ) {
          return jsonResponse(verifierCheckRun({ head_sha: TEST_MERGE }));
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `test-merge-rest-${fixture}`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, fixture);
    assert.notEqual(result.report.gateOutcome, "success", fixture);
  }
});

test("controller never reruns an active verifier baseline", async (context) => {
  const github = createGitHubMock({
    verifierRuns: [verifierRun({ status: "in_progress", conclusion: null })],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "active-verifier-baseline",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.deepEqual(github.rerunRequests, []);
});

test("controller fails closed when verifier-run pagination repeats a boundary ID", async (context) => {
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    verifierRun({
      id: 8_000 - index,
      run_number: 200 - index,
    })
  );
  const repeatedBoundary = {
    ...structuredClone(firstPage.at(-1)),
    status: "in_progress",
    conclusion: null,
  };
  const github = createGitHubMock({
    requestInterceptor: ({ method, path, url }) => {
      if (
        method !== "GET" ||
        path !== `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
      ) {
        return undefined;
      }
      if (url.searchParams.get("page") === "1") {
        const next = new URL(url);
        next.searchParams.set("page", "2");
        return jsonResponse(
          { total_count: 101, workflow_runs: firstPage },
          200,
          { link: `<${next.href}>; rel="next"` },
        );
      }
      return jsonResponse({
        total_count: 101,
        workflow_runs: [repeatedBoundary],
      });
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "verifier-run-pagination-churn",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.match(result.report.reason, /duplicate identity 7901 across paginated evidence/iu);
  assert.deepEqual(github.rerunRequests, []);
});

test("controller freezes verifier-run total_count across pages before rerun POST", async (context) => {
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    verifierRun({
      id: 8_000 - index,
      run_number: 200 - index,
    })
  );
  const github = createGitHubMock({
    requestInterceptor: ({ method, path, url }) => {
      if (
        method !== "GET" ||
        path !== `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
      ) {
        return undefined;
      }
      if (url.searchParams.get("page") === "1") {
        const next = new URL(url);
        next.searchParams.set("page", "2");
        return jsonResponse(
          { total_count: 100, workflow_runs: firstPage },
          200,
          { link: `<${next.href}>; rel="next"` },
        );
      }
      return jsonResponse({
        total_count: 101,
        workflow_runs: [verifierRun({ id: 9_001, run_number: 300 })],
      });
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "verifier-run-total-count-drift",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.match(result.report.reason, /total_count changed across pages \(100 != 101\)/u);
  assert.deepEqual(github.rerunRequests, []);
});

test("controller rejects same-count verifier member replacement before rerun POST", async (context) => {
  let inventoryReads = 0;
  const github = createGitHubMock({
    requestInterceptor: ({ method, path }) => {
      if (
        method !== "GET" ||
        path !== `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
      ) {
        return undefined;
      }
      inventoryReads += 1;
      return jsonResponse({
        total_count: 1,
        workflow_runs: [inventoryReads === 1
          ? verifierRun()
          : verifierRun({
              id: 7_002,
              run_number: 42,
              status: "in_progress",
              conclusion: null,
            })],
      });
    },
  });
  const environment = runtimeEnvironment(context, {
    suffix: "verifier-run-same-count-replacement",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.recoveryCode, "wait_then_reconcile");
  assert.equal(result.report.retrySafe, false);
  assert.match(result.report.reason, /inventory changed between pre-rerun snapshots/iu);
  assert.equal(inventoryReads, 2);
  assert.deepEqual(github.rerunRequests, []);
});

test("second pre-rerun inventory snapshot preserves pagination churn checks", async (context) => {
  for (const fixture of ["duplicate", "total-count-drift"]) {
    let snapshot = 0;
    const secondSnapshotFirstPage = Array.from({ length: 100 }, (_, index) =>
      verifierRun({
        id: 8_000 - index,
        run_number: 200 - index,
      })
    );
    const github = createGitHubMock({
      requestInterceptor: ({ method, path, url }) => {
        if (
          method !== "GET" ||
          path !== `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
        ) {
          return undefined;
        }
        if (url.searchParams.get("page") === "1") {
          snapshot += 1;
          if (snapshot === 1) {
            return jsonResponse({ total_count: 1, workflow_runs: [verifierRun()] });
          }
          const next = new URL(url);
          next.searchParams.set("page", "2");
          return jsonResponse(
            {
              total_count: fixture === "duplicate" ? 101 : 100,
              workflow_runs: secondSnapshotFirstPage,
            },
            200,
            { link: `<${next.href}>; rel="next"` },
          );
        }
        return jsonResponse({
          total_count: 101,
          workflow_runs: [fixture === "duplicate"
            ? structuredClone(secondSnapshotFirstPage.at(-1))
            : verifierRun({ id: 9_001, run_number: 300 })],
        });
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `second-verifier-inventory-${fixture}`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, fixture);
    assert.equal(result.report.gateOutcome, "pending", fixture);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", fixture);
    assert.equal(result.report.retrySafe, false, fixture);
    assert.match(
      result.report.reason,
      fixture === "duplicate" ? /duplicate identity/iu : /total_count changed/iu,
      fixture,
    );
    assert.equal(snapshot, 2, fixture);
    assert.deepEqual(github.rerunRequests, [], fixture);
  }
});

test("controller adopts an ambiguous rerun POST only after exact A+1 readback", async (context) => {
  const github = createGitHubMock({ verifierRerunStatus: 500 });
  const environment = runtimeEnvironment(context, {
    suffix: "ambiguous-rerun-observed",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.executionHealth, "healthy");
  assert.deepEqual(github.rerunRequests, ["7001"]);
  const rerunIndex = github.calls.findIndex(({ method, path }) =>
    method === "POST" && path === `/repos/${REPOSITORY}/actions/runs/7001/rerun`
  );
  assert.deepEqual(
    github.calls.slice(rerunIndex - 2, rerunIndex).map(({ method, path }) => [method, path]),
    [
      ["GET", `/repos/${REPOSITORY}/pulls/${PR}`],
      ["GET", `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`],
    ],
    "the final PR scope and complete run inventory are the last reads before rerun POST",
  );
  const checkIndex = github.calls.findIndex(({ method, path }) =>
    method === "GET" && path === `/repos/${REPOSITORY}/check-runs/9001`
  );
  assert.deepEqual(
    github.calls.slice(checkIndex + 1, checkIndex + 3).map(({ method, path }) => [method, path]),
    [
      ["GET", `/repos/${REPOSITORY}/pulls/${PR}`],
      ["GET", `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`],
    ],
    "the controller revalidates PR scope and current run inventory after observing A+1",
  );
});

test("controller rejects exact PR scope drift immediately before rerun POST", async (context) => {
  const driftCases = [
    ["head", { head: { sha: NEXT_HEAD } }],
    ["base", { base: { sha: NEXT_HEAD } }],
    ["test-merge", { merge_commit_sha: NEXT_HEAD }],
  ];
  for (const [label, drift] of driftCases) {
    const github = createGitHubMock({
      pullRequestSequence: [{}, {}, drift],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `pre-rerun-post-${label}-drift`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 0, label);
    assert.equal(result.report.executionHealth, "healthy", label);
    assert.equal(result.report.gateOutcome, "not_applicable", label);
    assert.equal(result.report.recoveryCode, "refresh_head", label);
    assert.deepEqual(github.rerunRequests, [], label);
    assert.equal(
      github.calls.some(({ method, path }) =>
        method === "POST" && path.endsWith("/cancel")
      ),
      false,
      label,
    );
  }
});

test("controller keeps a submitted verifier running when PR scope drifts after A+1", async (context) => {
  const driftCases = [
    ["head", { head: { sha: NEXT_HEAD } }],
    ["base", { base: { sha: NEXT_HEAD } }],
    ["test-merge", { merge_commit_sha: NEXT_HEAD }],
  ];
  for (const [label, drift] of driftCases) {
    const github = createGitHubMock({
      pullRequestSequence: [{}, {}, {}, drift],
    });
    const environment = runtimeEnvironment(context, {
      suffix: `post-a-plus-one-${label}-drift`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, label);
    assert.equal(result.report.executionHealth, "unhealthy", label);
    assert.equal(result.report.gateOutcome, "pending", label);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", label);
    assert.equal(result.report.retrySafe, false, label);
    assert.match(result.report.reason, /may have been submitted/iu, label);
    assert.deepEqual(github.rerunRequests, ["7001"], label);
    assert.equal(
      github.calls.some(({ method, path }) =>
        method === "POST" && path.endsWith("/cancel")
      ),
      false,
      label,
    );
  }
});

test("controller rejects canonical run inventory drift before and after rerun submission", async (context) => {
  for (const phase of ["before-post", "after-a-plus-one"]) {
    let inventoryReads = 0;
    const github = createGitHubMock({
      requestInterceptor: ({ method, path }) => {
        if (
          method !== "GET" ||
          path !== `/repos/${REPOSITORY}/actions/workflows/codex-review-gate.yml/runs`
        ) {
          return undefined;
        }
        inventoryReads += 1;
        const driftRead = phase === "before-post" ? 3 : 4;
        if (inventoryReads !== driftRead) return undefined;
        return jsonResponse({
          total_count: 1,
          workflow_runs: [verifierRun({
            run_attempt: phase === "before-post" ? 1 : 2,
            status: phase === "before-post" ? "completed" : "queued",
            conclusion: phase === "before-post" ? "failure" : null,
            display_title: `codex-review-gate-verifier/${PR}/${NEXT_HEAD}`,
          })],
        });
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `run-inventory-drift-${phase}`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, phase);
    assert.equal(result.report.executionHealth, "unhealthy", phase);
    assert.equal(result.report.gateOutcome, "pending", phase);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", phase);
    assert.equal(result.report.retrySafe, false, phase);
    assert.match(
      result.report.reason,
      phase === "before-post"
        ? /changed immediately before rerun POST/iu
        : /changed after observing the new attempt/iu,
      phase,
    );
    assert.deepEqual(
      github.rerunRequests,
      phase === "before-post" ? [] : ["7001"],
      phase,
    );
    assert.equal(
      github.calls.some(({ method, path }) =>
        method === "POST" && path.endsWith("/cancel")
      ),
      false,
      phase,
    );
  }
});

test("controller cross-checks exact A+1 immutable identity and explicit null conclusion", async (context) => {
  for (const fixture of ["run-number", "html-url", "missing-conclusion"]) {
    const github = createGitHubMock({
      requestInterceptor: ({ method, path, calls }) => {
        if (
          method !== "GET" ||
          path !== `/repos/${REPOSITORY}/actions/runs/7001` ||
          !calls.some(({ method: priorMethod, path: priorPath }) =>
            priorMethod === "POST" && priorPath.endsWith("/actions/runs/7001/rerun")
          )
        ) {
          return undefined;
        }
        const exact = verifierRun({
          run_attempt: 2,
          status: "queued",
          conclusion: null,
          ...(fixture === "run-number" ? { run_number: 42 } : {}),
          ...(fixture === "html-url"
            ? { html_url: `https://github.com/${REPOSITORY}/actions/runs/other` }
            : {}),
        });
        if (fixture === "missing-conclusion") delete exact.conclusion;
        return jsonResponse(exact);
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: `exact-a-plus-one-${fixture}`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, fixture);
    assert.equal(result.report.gateOutcome, "pending", fixture);
    assert.equal(result.report.recoveryCode, "wait_then_reconcile", fixture);
    assert.equal(result.report.retrySafe, false, fixture);
    assert.match(
      result.report.reason,
      fixture === "missing-conclusion" ? /became inconsistent/iu : /immutable run identity/iu,
      fixture,
    );
    assert.deepEqual(github.rerunRequests, ["7001"], fixture);
    assert.equal(
      github.calls.some(({ method, path }) =>
        method === "POST" && path.endsWith("/cancel")
      ),
      false,
      fixture,
    );
  }
});

test("controller preserves definite rerun rejection and completed-at-readback semantics", async (context) => {
  for (const status of [401, 403, 422]) {
    const github = createGitHubMock({ verifierRerunStatus: status });
    const environment = runtimeEnvironment(context, {
      suffix: `definite-rerun-rejection-${status}`,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, String(status));
    assert.equal(result.report.gateOutcome, "pending", String(status));
    assert.equal(
      result.report.recoveryCode,
      status === 401 || status === 403 ? "repair_permissions" : "wait_then_reconcile",
      String(status),
    );
    assert.equal(result.report.retrySafe, false, String(status));
    assert.deepEqual(github.rerunRequests, ["7001"], String(status));
  }

  const completedGitHub = createGitHubMock({ verifierAttemptStatus: "completed" });
  const completedEnvironment = runtimeEnvironment(context, {
    suffix: "rerun-completed-at-readback",
    eventName: "workflow_dispatch",
  });
  const { result: completed } = await runGate(completedEnvironment, completedGitHub);
  assert.equal(completed.exitCode, 1);
  assert.equal(completed.report.gateOutcome, "pending");
  assert.equal(completed.report.recoveryCode, "wait_then_reconcile");
  assert.equal(completed.report.retrySafe, false);
  assert.match(completed.report.reason, /completed before the controller observed/iu);
  assert.deepEqual(completedGitHub.rerunRequests, ["7001"]);
});

test("controller rejects an A+2 jump as a competing rerun", async (context) => {
  const github = createGitHubMock({ verifierRerunAttemptDelta: 2 });
  const environment = runtimeEnvironment(context, {
    suffix: "competing-rerun-jump",
    eventName: "workflow_dispatch",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.gateOutcome, "pending");
  assert.equal(result.report.retrySafe, false);
  assert.match(result.report.reason, /competing rerun/iu);
  assert.deepEqual(github.rerunRequests, ["7001"]);
});

test("controller requires one canonical job and the GitHub Actions CheckRun source", async (context) => {
  for (const fixture of ["duplicate-job", "wrong-check-source"]) {
    const github = createGitHubMock({
      requestInterceptor: ({ method, path }) => {
        if (
          fixture === "duplicate-job" &&
          method === "GET" &&
          path === `/repos/${REPOSITORY}/actions/runs/7001/attempts/2/jobs`
        ) {
          return jsonResponse({
            total_count: 2,
            jobs: [verifierJob(), verifierJob({ id: 8002 })],
          });
        }
        if (
          fixture === "wrong-check-source" &&
          method === "GET" &&
          path === `/repos/${REPOSITORY}/check-runs/9001`
        ) {
          return jsonResponse(verifierCheckRun({ app: { id: 1, slug: "other" } }));
        }
        return undefined;
      },
    });
    const environment = runtimeEnvironment(context, {
      suffix: fixture,
      eventName: "workflow_dispatch",
    });
    const { result } = await runGate(environment, github);
    assert.equal(result.exitCode, 1, fixture);
    assert.equal(result.report.executionHealth, "unhealthy", fixture);
    assert.equal(result.report.gateOutcome, "pending", fixture);
    assert.deepEqual(github.rerunRequests, ["7001"], fixture);
  }
});

test("canonical sticky diagnostics remain immutable and never multiply", async (context) => {
  const lowerIdButNewer = canonicalStickyComment({
    id: 301,
    created_at: "2026-08-25T09:00:00Z",
    updated_at: "2026-08-25T09:00:00Z",
  });
  const higherIdButOlder = canonicalStickyComment({
    id: 302,
    created_at: "2026-08-25T07:00:00Z",
    updated_at: "2026-08-25T07:00:00Z",
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), higherIdButOlder, lowerIdButNewer],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "sticky-controller",
    eventName: "workflow_dispatch",
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...values) => { warnings.push(values.join(" ")); };
  let result;
  try {
    ({ result } = await runGate(environment, github));
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(github.stickyPatches, []);
  assert.equal(github.stickyCreates.length, 0);
  assert.equal(warnings.length, 1);
  assert.equal(
    warnings[0],
    "Found 2 canonical v2 sticky diagnostics; preserving them without mutation",
  );
  assert.equal(warnings[0].length < 160, true);
  assert.equal(github.calls.some(({ method }) => method === "DELETE"), false);
});

test("controller diagnostics cannot edit themselves into later review boundaries", async (context) => {
  const historicalSticky = canonicalStickyComment({
    id: 301,
    stickyHeadSha: BASE,
    created_at: "2026-08-25T07:30:00Z",
    updated_at: "2026-08-25T07:30:00Z",
  });
  const github = createGitHubMock({
    issueComments: [workflowRequest(), historicalSticky],
    reactionsByCommentId: new Map([["101", [reaction()]]]),
  });
  const controllerEnvironment = runtimeEnvironment(context, {
    suffix: "immutable-sticky-controller",
    eventName: "workflow_dispatch",
  });
  const { result: controller } = await runGate(controllerEnvironment, github);
  assert.equal(controller.exitCode, 0);
  assert.equal(controller.report.gateOutcome, "pending");
  assert.deepEqual(github.stickyPatches, []);
  assert.equal(github.stickyCreates.length, 0);

  const verifierEnvironment = runtimeEnvironment(context, {
    suffix: "immutable-sticky-verifier",
  });
  const { result: verifier } = await runGate(verifierEnvironment, github);
  assert.equal(verifier.exitCode, 0);
  assert.equal(verifier.report.executionHealth, "healthy");
  assert.equal(verifier.report.gateOutcome, "success");
  assert.equal(verifier.report.counts.indeterminate, 0);
  assert.equal(verifier.report.requiresReplacementPr, false);
  assert.match(verifier.report.reason, /request-reaction 501/u);
  assert.deepEqual(github.stickyPatches, []);
  assert.equal(github.stickyCreates.length, 0);
});

test("sticky creation fresh-reads after a stale controller comment snapshot", async (context) => {
  const request = workflowRequest();
  const interveningSticky = canonicalStickyComment({
    id: 301,
    created_at: "2026-08-25T08:30:00Z",
    updated_at: "2026-08-25T08:30:00Z",
  });
  const github = createGitHubMock({
    issueComments: [request],
    issueCommentSnapshots: [
      [request],
      [request, interveningSticky],
    ],
  });
  const environment = runtimeEnvironment(context, {
    suffix: "fresh-sticky-create-suppression",
    operation: "begin-review",
  });
  const { result } = await runGate(environment, github);
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.gateOutcome, "pending");
  assert.deepEqual(github.requestBodies, []);
  assert.deepEqual(github.stickyPatches, []);
  assert.equal(github.stickyCreates.length, 0);
  assert.equal(
    github.calls.filter(({ method, path }) =>
      method === "GET" && path === `/repos/${REPOSITORY}/issues/${PR}/comments`
    ).length,
    2,
  );
});

test("summary and sticky diagnostics are bounded Markdown, HTML, and mention safe", (context) => {
  const reason = `<script>@codex review [unsafe](https://example.test) ${"x".repeat(4_000)}`;
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason,
    recoveryCode: "request_clean_generation",
  });
  const sticky = buildV2StickyCommentBody(report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const environment = runtimeEnvironment(context, { suffix: "safe-diagnostics" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  for (const diagnostic of [sticky, summary]) {
    assert.doesNotMatch(diagnostic, /@codex review/iu);
    assert.doesNotMatch(diagnostic, /<script>/iu);
    assert.match(diagnostic, /&lt;script&gt;&#64;codex review/u);
    assert.equal(diagnostic.length < 5_000, true);
  }
});

test("review-thread paths use code-span delimiters beyond embedded backticks", (context) => {
  const paths = [
    "src/internal`tick.mjs",
    "`leading-backtick.mjs",
    "trailing-backtick.mjs`",
    "src/multiple``runs```inside.mjs",
    "src/`[active](https://attacker.example)<script>@codex review</script>`",
  ];
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "Unresolved review threads",
    recoveryCode: "wait_then_reconcile",
    reviewThreads: {
      status: "complete",
      unresolved: paths.length,
      resolved: 0,
      total: paths.length,
      diagnostics: paths.map((path) => ({ path, isOutdated: false, url: null })),
    },
  });
  const sticky = buildV2StickyCommentBody(report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const environment = runtimeEnvironment(context, { suffix: "thread-path-code-spans" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  // Verify source-level CommonMark code-span framing; this fixture does not invoke GitHub's renderer.
  for (const path of paths) {
    const longestRun = Math.max(0, ...[...path.matchAll(/`+/gu)].map(([run]) => run.length));
    const delimiter = "`".repeat(longestRun + 1);
    const framedPath = `${delimiter} ${path} ${delimiter}`;
    for (const output of [summary, sticky]) {
      assert.ok(output.includes(framedPath), `path is enclosed by a longer delimiter: ${path}`);
      assert.ok(
        delimiter.length > longestRun,
        `delimiter cannot close inside the path: ${path}`,
      );
    }
  }
});

test("summary foregrounds known unresolved threads over an unrelated healthy pending reason", (context) => {
  const evaluatorReason = "Codex evidence lineage is incomplete; one finding is indeterminate.";
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: evaluatorReason,
    recoveryCode: "request_clean_generation",
    findingsIndeterminate: 1,
    reviewThreads: {
      status: "complete",
      unresolved: 3,
      resolved: 1,
      total: 4,
      diagnostics: [
        { path: "src/one.mjs", isOutdated: false, url: null },
        { path: "src/two.mjs", isOutdated: true, url: null },
        { path: "src/three.mjs", isOutdated: false, url: null },
      ],
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-unresolved-primary" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(summary, /- Reason: 3 unresolved pull-request review threads remain\./u);
  assert.match(
    summary,
    /- Evaluator reason: Codex evidence lineage is incomplete; one finding is indeterminate\./u,
  );
  assert.match(summary, /### Unresolved review threads/u);
  assert.match(summary, /Verified inventory: \*\*3 unresolved, 4 total\*\*/u);
  assert.match(summary, /Thread details: showing \*\*3 of 3\*\*; \*\*0 omitted\*\*/u);
  assert.match(summary, /- Findings: 0 unresolved, 0 resolved, 0 historical, 1 indeterminate/u);
  assert.equal(report.reason, evaluatorReason, "the presentation must not mutate report.reason");
  assert.equal(summary.trimEnd().split("\n").at(-1).startsWith("Steps to unblock: "), true);
});

test("summary uses singular wording for one unresolved review thread", (context) => {
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "Codex evidence lineage is incomplete.",
    recoveryCode: "request_clean_generation",
    reviewThreads: {
      status: "complete",
      unresolved: 1,
      resolved: 0,
      total: 1,
      diagnostics: [{ path: "src/one.mjs", isOutdated: false, url: null }],
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-single-unresolved-thread" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(summary, /- Reason: 1 unresolved pull-request review thread remains\./u);
});

test("summary foregrounds known findings with unresolved threads and preserves the evaluator reason", (context) => {
  const evaluatorReason = "The evaluator found an unresolved non-inline finding.";
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "failure",
    reason: evaluatorReason,
    recoveryCode: "fix_findings",
    findingsUnresolved: 2,
    reviewThreads: {
      status: "complete",
      unresolved: 3,
      resolved: 0,
      total: 3,
      diagnostics: [
        { path: "src/finding-thread-1.mjs", isOutdated: false, url: null },
        { path: "src/finding-thread-2.mjs", isOutdated: false, url: null },
        { path: "src/finding-thread-3.mjs", isOutdated: false, url: null },
      ],
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-finding-and-thread-counts" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(
    summary,
    /- Reason: 2 unresolved non-inline findings and 3 unresolved pull-request review threads remain\./u,
  );
  assert.match(summary, /- Evaluator reason: The evaluator found an unresolved non-inline finding\./u);
  assert.match(summary, /Thread details: showing \*\*3 of 3\*\*; \*\*0 omitted\*\*/u);
});

test("unhealthy summary keeps an infrastructure reason primary despite complete thread evidence", (context) => {
  const report = buildV2GateReport({
    executionHealth: "unhealthy",
    gateOutcome: "pending",
    reason: "GitHub review evidence did not stabilize across two snapshots.",
    recoveryCode: "wait_then_reconcile",
    reviewThreads: {
      status: "complete",
      unresolved: 3,
      resolved: 0,
      total: 3,
      diagnostics: [],
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-unhealthy-thread-reason" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(
    summary,
    /- Reason: GitHub review evidence did not stabilize across two snapshots\./u,
  );
  assert.doesNotMatch(summary, /- Reason: 3 unresolved|Evaluator reason:/u);
});

test("summary labels the unresolved thread section and reports capped Markdown-safe hints", (context) => {
  const path = "src/`[active](https://attacker.example)<script>.mjs";
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "Review threads remain unresolved.",
    recoveryCode: "wait_then_reconcile",
    reviewThreads: {
      status: "complete",
      unresolved: 7,
      resolved: 2,
      total: 9,
      diagnostics: Array.from({ length: 7 }, (_, index) => ({
        path: index === 0 ? path : `src/thread-${index + 1}.mjs`,
        isOutdated: index === 0,
        url: index === 0
          ? `https://github.com/${REPOSITORY}/pull/${PR}#discussion_first`
          : null,
      })),
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-thread-hint-cap" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(summary, /### Unresolved review threads/u);
  assert.match(summary, /Verified inventory: \*\*7 unresolved, 9 total\*\*/u);
  assert.match(summary, /Thread details: showing \*\*5 of 7\*\*; \*\*2 omitted\*\*/u);
  assert.match(summary, /\(outdated\) \(\[first comment\]\(<https:\/\/github\.com\/owner\/repo\/pull\/17#discussion_first>\)\)/u);
  const longestRun = Math.max(0, ...[...path.matchAll(/`+/gu)].map(([run]) => run.length));
  const delimiter = "`".repeat(longestRun + 1);
  assert.ok(summary.includes(`${delimiter} ${path} ${delimiter}`));
  assert.equal(summary.includes("src/thread-6.mjs"), false, "hints stay capped at five");
  assert.equal(summary.trimEnd().split("\n").at(-1).startsWith("Steps to unblock: "), true);
});

test("summary omits thread blockers and stale details for a complete all-resolved inventory", (context) => {
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "success",
    reason: "No findings or unresolved review threads.",
    recoveryCode: "none",
    reviewThreads: {
      status: "complete",
      unresolved: 0,
      resolved: 2,
      total: 2,
      diagnostics: [{ path: "stale/old.md", isOutdated: true, url: null }],
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-all-threads-resolved" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(summary, /Review threads: 0 unresolved, 2 resolved, 2 total/u);
  assert.doesNotMatch(summary, /### Unresolved review threads|stale\/old\.md/u);
});

test("summary omits stale thread hints whenever the inventory is unknown or incomplete", (context) => {
  for (const status of ["not_read", "incomplete"]) {
    const report = buildV2GateReport({
      executionHealth: "healthy",
      gateOutcome: "pending",
      reason: "Review-thread inventory is unavailable.",
      recoveryCode: "wait_then_reconcile",
      reviewThreads: {
        status,
        unresolved: status === "incomplete" ? 1 : "unknown",
        resolved: status === "incomplete" ? 0 : "unknown",
        total: status === "incomplete" ? 1 : "unknown",
        diagnostics: [{
          path: `stale/${status}.md`,
          isOutdated: false,
          url: `https://github.com/${REPOSITORY}/pull/${PR}#stale_${status}`,
        }],
      },
    });
    const environment = runtimeEnvironment(context, { suffix: `summary-${status}-threads` });
    appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
      prNumber: PR,
      headSha: HEAD,
    });
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

    assert.match(summary, /Review threads: unknown unresolved, unknown resolved, unknown total/u);
    assert.doesNotMatch(summary, /### Unresolved review threads|stale\//u);
  }
});

test("diagnostic-only summary does not promote observed unresolved threads to current blockers", (context) => {
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "Diagnostic observation from an earlier verifier run.",
    recoveryCode: "wait_provider",
    reviewThreads: {
      status: "complete",
      unresolved: 3,
      resolved: 0,
      total: 3,
      diagnostics: [{ path: "stale/current-looking.md", isOutdated: false, url: null }],
    },
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-diagnostic-only-threads" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
    diagnosticObservation: true,
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(summary, /diagnostic-only snapshot, not the current gating result/u);
  assert.doesNotMatch(summary, /Reason: 3 unresolved|Evaluator reason:|Review threads:|### Unresolved review threads|stale\/current-looking\.md/u);
  assert.match(summary, /Steps to unblock: This verifier observation is a diagnostic snapshot/u);
});

test("summary links navigate to the current run and Steps to unblock section", (context) => {
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "A current-head review clean is required.",
    recoveryCode: "request_clean_generation",
  });
  const environment = runtimeEnvironment(context, { suffix: "summary-current-run-navigation" });
  appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
    prNumber: PR,
    headSha: HEAD,
    runUrl: `https://github.com/${REPOSITORY}/actions/runs/123`,
    serverUrl: "https://github.com",
    repository: REPOSITORY,
    runId: "123",
  });
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");

  assert.match(
    summary,
    /^## Codex GitHub Review Gate\n\n- Current run: \[Open Actions Summary\]\(<https:\/\/github\.com\/owner\/repo\/actions\/runs\/123>\)\n- \[Jump to Steps to unblock\]\(#steps-to-unblock\)/u,
  );
  assert.match(summary, /### Steps to unblock\n\nSteps to unblock: /u);
  assert.equal(summary.trimEnd().split("\n").at(-1).startsWith("Steps to unblock: "), true);
});

test("summary navigation refuses URLs with controls, query, fragment, or mismatched run identity", (context) => {
  const report = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "A current-head review clean is required.",
    recoveryCode: "request_clean_generation",
  });
  const invalidUrls = [
    `https://github.com/${REPOSITORY}/actions/runs/123?next=https://attacker.example`,
    `https://github.com/${REPOSITORY}/actions/runs/123#steps-to-unblock\n::error title=Injected`,
    `https://github.com/${REPOSITORY}/actions/runs/124`,
    `https://github.com/other/repo/actions/runs/123`,
  ];

  for (const [index, runUrl] of invalidUrls.entries()) {
    const environment = runtimeEnvironment(context, {
      suffix: `summary-invalid-navigation-${index}`,
    });
    appendV2GateSummary(environment.GITHUB_STEP_SUMMARY, report, {
      prNumber: PR,
      headSha: HEAD,
      runUrl,
      serverUrl: "https://github.com",
      repository: REPOSITORY,
      runId: "123",
    });
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.doesNotMatch(summary, /Open Actions Summary|attacker\.example|Injected/u);
  }
});

test("navigation annotation writer is limited to blocked native verifier results", () => {
  const config = { summaryPath: "/tmp/summary" };
  const blocked = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "pending",
    reason: "An untrusted provider reason must not enter the workflow command.",
    recoveryCode: "request_clean_generation",
  });
  const nativeContext = {
    triggerKind: "verifier",
    githubActions: true,
    diagnosticObservation: false,
    repository: REPOSITORY,
    runId: "123",
    runUrl: `https://github.com/${REPOSITORY}/actions/runs/123`,
    serverUrl: "https://github.com",
  };
  const annotations = [];
  assert.equal(
    emitV2VerifierNavigationAnnotation(config, blocked, nativeContext, (value) => {
      annotations.push(value);
    }),
    true,
  );
  assert.deepEqual(annotations, [
    `::error title=Codex Review Gate%3A Steps to unblock::Open this run's Summary and follow Steps to unblock: https://github.com/${REPOSITORY}/actions/runs/123\n`,
  ]);
  assert.doesNotMatch(annotations[0], /untrusted|provider reason|finding|@codex|\r/u);

  const success = buildV2GateReport({
    executionHealth: "healthy",
    gateOutcome: "success",
    reason: "All required evidence is current.",
    recoveryCode: "none",
  });
  const suppressed = [
    [config, success, nativeContext],
    [config, blocked, { ...nativeContext, triggerKind: "controller" }],
    [config, blocked, { ...nativeContext, diagnosticObservation: true }],
    [config, blocked, { ...nativeContext, githubActions: false }],
    [{ summaryPath: "" }, blocked, nativeContext],
    [config, blocked, { ...nativeContext, runUrl: `${nativeContext.runUrl}?next=x` }],
    [config, blocked, { ...nativeContext, runUrl: `${nativeContext.runUrl}#fragment` }],
    [config, blocked, {
      ...nativeContext,
      runUrl: `${nativeContext.runUrl}\r\n::error title=Injected`,
    }],
    [config, blocked, { ...nativeContext, runId: "124" }],
    [config, blocked, { ...nativeContext, repository: "other/repo" }],
    [config, blocked, { ...nativeContext, repository: `${REPOSITORY}/` }],
    [config, blocked, { ...nativeContext, repository: `${REPOSITORY}/extra` }],
  ];
  for (const [candidateConfig, report, candidateContext] of suppressed) {
    assert.equal(
      emitV2VerifierNavigationAnnotation(candidateConfig, report, candidateContext, (value) => {
        annotations.push(value);
      }),
      false,
    );
  }
  assert.equal(annotations.length, 1, "suppressed cases do not write workflow commands");
});

test("verifier Summary navigation reuses run identity without additional API reads", async (context) => {
  const nativeEnvironment = runtimeEnvironment(context, {
    suffix: "native-blocked-summary-navigation",
  });
  const nativeGitHub = createGitHubMock({ issueComments: [workflowRequest()] });
  const native = await runGate(nativeEnvironment, nativeGitHub);

  assert.equal(native.result.exitCode, 1);
  assert.equal(native.result.report.executionHealth, "healthy");
  assert.equal(native.result.report.gateOutcome, "pending");
  const summary = readFileSync(nativeEnvironment.GITHUB_STEP_SUMMARY, "utf8");
  assert.match(summary, /\[Open Actions Summary\]\(<https:\/\/github\.com\/owner\/repo\/actions\/runs\/123>\)/u);
  assert.match(summary, /\[Jump to Steps to unblock\]\(#steps-to-unblock\)/u);
  assert.match(summary, /### Steps to unblock\n\nSteps to unblock: /u);

  const localEnvironment = runtimeEnvironment(context, {
    suffix: "local-blocked-summary-navigation",
  });
  const localGitHub = createGitHubMock({ issueComments: [workflowRequest()] });
  const local = await runGate(localEnvironment, localGitHub);
  assert.equal(local.result.exitCode, 1);
  assert.deepEqual(
    nativeGitHub.calls.map(({ method, path }) => [method, path]),
    localGitHub.calls.map(({ method, path }) => [method, path]),
    "navigation is rendered from existing run identity and adds no API reads",
  );
});

test("recovery diagnostics route request-clean and finding fixes by proven lineage", async (context) => {
  const generationB = workflowRequest({
    id: 102,
    body: canonicalRequestBody(HEAD, { runId: "124" }),
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const replacementGitHub = createGitHubMock({
    issueComments: [workflowRequest({ id: 101 }), generationB],
    reactionsByCommentId: new Map([["102", [reaction({
      id: 650,
      created_at: "2026-08-25T08:03:00Z",
    })]]]),
  });
  const replacementEnvironment = runtimeEnvironment(context, {
    suffix: "recovery-lineage-replacement-pr",
  });
  const { result: replacement } = await runGate(
    replacementEnvironment,
    replacementGitHub,
  );

  const epoch = baseRefChangedEvent();
  const currentRequest = workflowRequest({
    id: 101,
    created_at: "2026-08-25T08:10:00Z",
    updated_at: "2026-08-25T08:10:00Z",
  });
  const directGitHub = createGitHubMock({
    baseEpoch: epoch,
    issueComments: [currentRequest, cleanIssueComment(HEAD, {
      id: 201,
      created_at: "2026-08-25T08:15:00Z",
      updated_at: "2026-08-25T08:15:00Z",
    })],
  });
  const directEnvironment = runtimeEnvironment(context, {
    suffix: "recovery-lineage-existing-current-request",
  });
  const { result: direct } = await runGate(directEnvironment, directGitHub);
  assert.equal(direct.report.gateOutcome, "success", direct.report.reason);
  assert.equal(direct.report.recoveryCode, "none");
  assert.equal(direct.report.requiresReplacementPr, false);

  const generationGitHub = createGitHubMock({ baseEpoch: epoch });
  const generationEnvironment = runtimeEnvironment(context, {
    suffix: "recovery-lineage-create-one-generation",
  });
  const { result: generation } = await runGate(generationEnvironment, generationGitHub);

  const physicalOnlyRequest = ordinaryRequest({
    id: 102,
    user: ACTIONS_BOT,
    created_at: "2026-08-25T08:01:30Z",
    updated_at: "2026-08-25T08:01:30Z",
  });
  const generationC = workflowRequest({
    id: 103,
    body: canonicalRequestBody(HEAD, { runId: "125" }),
    created_at: "2026-08-25T08:03:00Z",
    updated_at: "2026-08-25T08:03:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-103`,
  });
  const findingGapGitHub = createGitHubMock({
    issueComments: [
      workflowRequest({ id: 101 }),
      physicalOnlyRequest,
      progressIssueComment({
        id: 202,
        created_at: "2026-08-25T08:02:30Z",
        updated_at: "2026-08-25T08:02:30Z",
      }),
      generationC,
    ],
    reviews: [findingReview(HEAD, {
      id: 401,
      submitted_at: "2026-08-25T08:02:00Z",
    })],
    reactionsByCommentId: new Map([["103", [reaction({
      id: 651,
      created_at: "2026-08-25T08:04:00Z",
    })]]]),
  });
  const findingGapEnvironment = runtimeEnvironment(context, {
    suffix: "recovery-finding-with-unclosable-lineage",
  });
  const { result: findingGap } = await runGate(
    findingGapEnvironment,
    findingGapGitHub,
  );
  assert.equal(findingGap.report.gateOutcome, "failure");
  assert.equal(findingGap.report.recoveryCode, "fix_findings");
  assert.equal(findingGap.report.requiresReplacementPr, false);

  const diagnostics = (result, environment, context = {}) => [
    readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8"),
    buildV2StickyCommentBody(result.report, { prNumber: PR, headSha: HEAD, ...context }),
  ];

  const pendingRequestA = ordinaryRequest({ id: 301, user: READER });
  const pendingRequestB = ordinaryRequest({
    id: 302,
    user: HUMAN,
    created_at: "2026-08-25T08:01:00Z",
    updated_at: "2026-08-25T08:01:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-302`,
  });
  const pendingLineageGitHub = createGitHubMock({
    issueComments: [pendingRequestA, pendingRequestB],
    reviews: [inlineParentReview(HEAD, {
      submitted_at: "2026-08-25T08:02:00Z",
    })],
  });
  const pendingLineageEnvironment = runtimeEnvironment(context, {
    suffix: "recovery-wait-provider-with-unclosable-lineage",
  });
  const { result: pendingLineage } = await runGate(
    pendingLineageEnvironment,
    pendingLineageGitHub,
  );
  assert.equal(pendingLineage.exitCode, 1);
  assert.equal(pendingLineage.report.executionHealth, "healthy");
  assert.equal(pendingLineage.report.gateOutcome, "pending");
  assert.equal(pendingLineage.report.recoveryCode, "wait_provider");
  assert.equal(pendingLineage.report.requiresReplacementPr, false);
  assert.equal(
    pendingLineageGitHub.statusWrites.some(({ state }) => state === "success"),
    false,
  );
  for (const diagnostic of diagnostics(pendingLineage, pendingLineageEnvironment, {
    headCleanRecoveryAction: "current-head",
  })) {
    assert.match(
      diagnostic,
      /Wait for or obtain a trusted, unedited top-level Codex terminal clean bound uniquely to the exact current PR head/iu,
    );
    assert.match(diagnostic, /Older request or reaction lineage alone does not require another generation or a replacement PR/iu);
    assert.doesNotMatch(diagnostic, /post exactly one fresh eligible, unedited/iu);
    assert.doesNotMatch(diagnostic, /open a replacement PR/iu);
  }

  assert.equal(replacement.report.requiresReplacementPr, false);
  for (const diagnostic of diagnostics(replacement, replacementEnvironment, {
    headCleanRecoveryAction: "current-head",
  })) {
    assert.match(diagnostic, /Wait for or obtain a trusted, unedited top-level Codex terminal clean/iu);
    assert.match(diagnostic, /clean.*exact current PR head/iu);
    assert.doesNotMatch(diagnostic, /\b(?:open|create) (?:a )?replacement PR/iu);
  }
  for (const [result, environment] of [
    [generation, generationEnvironment],
  ]) {
    assert.equal(result.report.requiresReplacementPr, false);
    for (const diagnostic of diagnostics(result, environment, {
      headCleanRecoveryAction: "current-head",
    })) {
      assert.match(diagnostic, /trusted, unedited top-level Codex terminal clean/iu);
      assert.match(diagnostic, /strictly newer than that retarget/iu);
      assert.doesNotMatch(diagnostic, /create exactly one canonical generation/iu);
      assert.doesNotMatch(diagnostic, /\b(?:open|create) (?:a )?replacement PR/iu);
    }
  }
  for (const diagnostic of diagnostics(direct, directEnvironment)) {
    assert.match(diagnostic, /No recovery action is required/iu);
    assert.doesNotMatch(diagnostic, /create exactly one canonical generation/iu);
  }
  for (const diagnostic of diagnostics(findingGap, findingGapEnvironment, {
    headCleanRecoveryAction: "current-head",
  })) {
    assert.match(diagnostic, /fix the unresolved Codex findings/iu);
    assert.match(diagnostic, /fix the unresolved Codex findings first/iu);
    assert.match(diagnostic, /exact current PR head/iu);
    assert.doesNotMatch(diagnostic, /\b(?:open|create) (?:a )?replacement PR/iu);
  }
});

test("finding recovery distinguishes authorized ordinary and latest physical-only boundaries", async (context) => {
  const authorizedGitHub = createGitHubMock({
    issueComments: [ordinaryRequest(), findingIssueComment(HEAD)],
  });
  const authorizedEnvironment = runtimeEnvironment(context, {
    suffix: "finding-authorized-ordinary-boundary",
  });
  const { result: authorized } = await runGate(
    authorizedEnvironment,
    authorizedGitHub,
  );

  assert.equal(authorized.report.gateOutcome, "failure");
  assert.equal(authorized.report.recoveryCode, "fix_findings");
  assert.equal(authorized.report.requiresReplacementPr, false, authorized.report.reason);
  const authorizedSummary = readFileSync(
    authorizedEnvironment.GITHUB_STEP_SUMMARY,
    "utf8",
  );
  assert.match(authorizedSummary, /Fix the unresolved Codex findings first/iu);
  assert.match(authorizedSummary, /exact current PR head/iu);
  assert.doesNotMatch(authorizedSummary, /open a replacement PR/iu);

  const physicalOnly = ordinaryRequest({
    id: 102,
    user: ACTIONS_BOT,
    created_at: "2026-08-25T08:02:00Z",
    updated_at: "2026-08-25T08:02:00Z",
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-102`,
  });
  const physicalGitHub = createGitHubMock({
    issueComments: [
      workflowRequest(),
      findingIssueComment(HEAD, {
        id: 201,
        created_at: "2026-08-25T08:01:00Z",
        updated_at: "2026-08-25T08:01:00Z",
      }),
      physicalOnly,
    ],
  });
  const physicalEnvironment = runtimeEnvironment(context, {
    suffix: "finding-latest-physical-only-boundary",
  });
  physicalEnvironment.CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION = "write";
  const { result: physical } = await runGate(
    physicalEnvironment,
    physicalGitHub,
  );

  assert.equal(physical.report.gateOutcome, "failure");
  assert.equal(physical.report.recoveryCode, "fix_findings");
  assert.equal(physical.report.requiresReplacementPr, false);
  const physicalSummary = readFileSync(
    physicalEnvironment.GITHUB_STEP_SUMMARY,
    "utf8",
  );
  assert.match(physicalSummary, /fix the unresolved Codex findings/iu);
  assert.match(physicalSummary, /Fix the unresolved Codex findings first/iu);
  assert.match(physicalSummary, /exact current PR head/iu);
  assert.doesNotMatch(physicalSummary, /open a replacement PR/iu);
  assert.doesNotMatch(physicalSummary, /request a new review generation/iu);
});

test("untrusted finding excerpts cannot inject review requests, Markdown, or HTML into verifier summary", async (context) => {
  const injectedPath = encodeURIComponent(
    "<script>@codex review</script><!-- codex-review-gate:v2:diagnostic -->[link](x)",
  ).replace(/[!'()*]/gu, (character) =>
    `%${character.codePointAt(0).toString(16).toUpperCase()}`
  );
  const finding = findingIssueComment(HEAD, {
    body: [
      "### 💡 Codex Review",
      "",
      `https://github.com/${REPOSITORY}/blob/${HEAD}/${injectedPath}#L1`,
    ].join("\n"),
  });
  const github = createGitHubMock({ issueComments: [ordinaryRequest(), finding] });
  const environment = runtimeEnvironment(context, { suffix: "finding-injection" });
  const { result } = await runGate(environment, github);
  assert.equal(result.report.gateOutcome, "failure");
  assert.equal(github.stickyCreates.length, 0);
  const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
  assert.doesNotMatch(summary, /@codex review/iu);
  assert.doesNotMatch(summary, /<script>|<\/script>|\[link\]\(x\)/iu);
  assert.match(summary, /&lt;script&gt;&#64;codex review&lt;\/script&gt;/u);
  assert.equal(summary.length < 5_000, true);
});

test("invalid configuration still emits exactly the public unhealthy output schema", async (context) => {
  const environment = runtimeEnvironment(context, { operation: "invalid" });
  const result = await runV2GateCli({
    environment,
    fetchImpl: async () => { throw new Error("fetch must not run"); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report.executionHealth, "unhealthy");
  assert.equal(result.report.gateOutcome, "unknown");
  assert.equal(result.report.recoveryCode, "unsupported_target");
  assert.equal(result.report.retrySafe, false);
  assert.deepEqual(Object.keys(readOutputs(environment.GITHUB_OUTPUT)), V2_OUTPUT_KEYS);
});

test("direct Action CLI redacts configured token and Bearer values from its report", (context) => {
  for (const [tokenName, token] of [
    ["GITHUB_TOKEN", "cli-github-token-secret"],
    ["INPUT_GITHUB_TOKEN", "cli-input-token-secret"],
    ["INPUT_REVIEW_REQUEST_TOKEN", REVIEW_REQUEST_TOKEN_FIXTURES.accessA],
    ["REVIEW_REQUEST_TOKEN", REVIEW_REQUEST_TOKEN_FIXTURES.accessB],
  ]) {
    const environment = runtimeEnvironment(context, { suffix: tokenName });
    delete environment.GITHUB_TOKEN;
    delete environment.INPUT_GITHUB_TOKEN;
    if (tokenName !== "GITHUB_TOKEN" && tokenName !== "INPUT_GITHUB_TOKEN") {
      environment.GITHUB_TOKEN = "cli-default-github-token";
    }
    environment[tokenName] = token;
    environment.GITHUB_EVENT_NAME = `invalid-token=${token} Bearer ${token}`;
    const childEnvironment = { ...process.env, ...environment };
    delete childEnvironment.GITHUB_TOKEN;
    delete childEnvironment.INPUT_GITHUB_TOKEN;
    delete childEnvironment.REVIEW_REQUEST_TOKEN;
    delete childEnvironment.INPUT_REVIEW_REQUEST_TOKEN;
    if (tokenName !== "GITHUB_TOKEN" && tokenName !== "INPUT_GITHUB_TOKEN") {
      childEnvironment.GITHUB_TOKEN = "cli-default-github-token";
    }
    childEnvironment[tokenName] = token;
    const child = spawnSync(process.execPath, [V2_RUNTIME_PATH], {
      encoding: "utf8",
      env: childEnvironment,
    });

    assert.equal(child.status, 1, child.stderr);
    const reports = child.stderr
      .split("\n")
      .filter((line) => line.startsWith("[codex-review-gate] {"));
    assert.equal(reports.length, 1, child.stderr);
    const steps = child.stderr
      .split("\n")
      .find((line) => line.startsWith("[codex-review-gate] Steps to unblock: "));
    assert.equal(steps, "[codex-review-gate] Steps to unblock: Move the PR to a supported v2 target shape before retrying.");
    const report = JSON.parse(reports[0].slice("[codex-review-gate] ".length));
    assert.deepEqual(report, {
      execution_health: "unhealthy",
      gate_outcome: "not_applicable",
      recovery_code: "unsupported_target",
      retry_safe: false,
      findings: {
        unresolved: "unknown",
        resolved: "unknown",
        historical: "unknown",
        indeterminate: "unknown",
      },
      review_threads: {
        unresolved: "unknown",
        resolved: "unknown",
        total: "unknown",
        status: "not_read",
        diagnostics: [],
      },
      reason: "Unsupported v2 runtime event: invalid-token=[REDACTED] Bearer [REDACTED]",
      carrier_diagnostics: [],
    });
    assert.equal(child.stderr.includes(token), false, child.stderr);
    assert.match(child.stderr, /\[REDACTED\]/u);
    const summary = readFileSync(environment.GITHUB_STEP_SUMMARY, "utf8");
    assert.equal(summary.includes(token), false, summary);
    assert.ok(
      summary.includes("invalid-token=\\[REDACTED\\] Bearer \\[REDACTED\\]"),
      summary,
    );
  }
});
